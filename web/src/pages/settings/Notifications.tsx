/** Settings > Notifications & proactivity: server-backed proactivity controls, human-readable rules, notification center, and folded wake logs. */
import { useEffect, useState } from 'react'
import { BellRing, Cloud } from 'lucide-react'
import { Check, RefreshCw, Smartphone, Trash2 } from '../../ui/icons'
import type { PageProps } from '../../App'
import { Button, Card, Pill, SectionHeader, Switch, cx } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { notifyNow } from '../../lib/native'
import { getHub, HubClient, useLiveMode } from '../../lib/api'
import { setNotificationUnread } from '../../lib/notificationsPush'
import { relTime } from '../../lib/format'
import { Advanced } from './shared'

type WakeStatus = 'pending' | 'delivered' | 'acked' | 'failed' | 'dropped'
interface WakeCounts { pending: number; delivered: number; acked: number; failed: number; dropped: number; total: number }
interface WakeObsRow { id: number; kind: string; status: WakeStatus; attempts: number; lastError: string | null; createdAt: number }
interface WakeObs { total: number; byStatus: WakeCounts; byKind: Record<string, WakeCounts>; recent: WakeObsRow[] }
interface ProactiveRule {
  id: string
  name: string
  enabled: boolean
  triggerKind: string
  condition: Record<string, unknown>
  action?: { kind?: string; text?: string }
}

const EVENT_KINDS = ['task_candidate', 'task_review', 'task_failed', 'approval_waiting', 'agent_stuck', 'doc_written'] as const

const wakeTone = (s: WakeStatus): 'ok' | 'warn' | 'danger' | undefined => (s === 'failed' ? 'danger' : s === 'acked' ? 'ok' : s === 'pending' ? 'warn' : undefined)

const isIosSafariBrowser = () => {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') return false
  if (window.aaNative || (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.()) return false
  const ua = navigator.userAgent
  const ios = /iPhone|iPad|iPod/i.test(ua)
  const standalone = (window.navigator as unknown as { standalone?: boolean }).standalone === true || window.matchMedia?.('(display-mode: standalone)').matches
  return ios && !standalone
}

export function Notifications({ go }: { go?: PageProps['go'] }) {
  const t = useT(), lang = useLang()
  const { toast } = useStore()
  const live = useLiveMode()

  const [notices, setNotices] = useState<{ id: number; kind: string; title: string; body: string; readAt: number | null; createdAt?: number }[]>([])
  const [unread, setUnread] = useState(0)
  const [showAllNotices, setShowAllNotices] = useState(false)
  const [markingAll, setMarkingAll] = useState(false)
  const [rules, setRules] = useState<ProactiveRule[]>([])
  const [ruleName, setRuleName] = useState('')
  const [ruleTime, setRuleTime] = useState('09:00')
  const [ruleKind, setRuleKind] = useState<'schedule' | 'event'>('schedule')
  const [ruleEvent, setRuleEvent] = useState<string>('approval_waiting')
  const [ruleText, setRuleText] = useState('')
  const [ruleAction, setRuleAction] = useState<'wake' | 'ignore'>('wake')
  const [pro, setPro] = useState<{ enabled: boolean; quietStart: string; quietEnd: string; maxWakesPerDay: number; kinds: Record<string, { leadMin?: number; enabled?: boolean }>; briefs?: Record<string, { enabled?: boolean; time?: string; weekday?: number; dayOfMonth?: 'last' | number }> } | null>(null)
  const [proError, setProError] = useState(false)
  const [maxDraft, setMaxDraft] = useState('')
  const [leadDraft, setLeadDraft] = useState('')
  const [wakes, setWakes] = useState<WakeObs | null>(null)

  const wakeKindLabel = (kind: string) => {
    const key = `settings.notif.wake.kind.${kind}`
    const translated = t(key)
    return translated === key ? kind : translated
  }

  const eventLabel = (kind: string) => {
    const key = `settings.notif.rules.event.${kind}`
    const translated = t(key)
    return translated === key ? kind : translated
  }

  const formatRuleSummary = (r: ProactiveRule) => {
    const parts: string[] = []
    if (r.triggerKind === 'schedule') {
      const time = typeof r.condition?.time === 'string' ? r.condition.time : ''
      parts.push(time ? t('settings.notif.rules.sum.daily', { time }) : t('settings.notif.rules.kind.schedule'))
    } else if (r.triggerKind === 'doc_change') {
      const glob = typeof r.condition?.pathGlob === 'string' ? r.condition.pathGlob : ''
      parts.push(glob ? `${t('settings.notif.rules.kind.doc')} · ${glob}` : t('settings.notif.rules.kind.doc'))
    } else {
      const kinds = Array.isArray(r.condition?.kinds) ? r.condition.kinds.map((k) => eventLabel(String(k))) : []
      parts.push(kinds.length ? `${t('settings.notif.rules.kind.event')} · ${kinds.join(' / ')}` : t('settings.notif.rules.kind.event'))
    }
    if (r.action?.kind) parts.push(t(`settings.notif.rules.action.${r.action.kind === 'ignore' ? 'ignore' : 'wake'}`))
    return parts.join(' · ')
  }

  const loadPro = () => {
    if (!live || !getHub()) return
    setProError(false)
    void new HubClient({ hub: () => getHub() ?? null }).request<{ settings: typeof pro }>('GET', '/api/v1/proactivity')
      .then((r) => { setPro(r.settings); setProError(false) })
      .catch(() => setProError(true))
  }
  const loadRules = () => {
    if (!live || !getHub()) return
    void new HubClient({ hub: () => getHub() ?? null }).request<{ rules: ProactiveRule[] }>('GET', '/api/v1/proactive/rules').then((r) => setRules(r.rules)).catch(() => undefined)
  }
  const loadNotices = () => {
    if (!live || !getHub()) return
    void new HubClient({ hub: () => getHub() ?? null }).request<{ notifications: typeof notices; unread: number }>('GET', '/api/v1/notifications', { query: { status: 'all', limit: 50 } })
      .then((r) => { setNotices(r.notifications); setUnread(r.unread); setNotificationUnread(r.unread) }).catch(() => undefined)
  }
  const loadWakes = () => {
    if (!live || !getHub()) return
    void new HubClient({ hub: () => getHub() ?? null }).request<WakeObs>('GET', '/api/v1/chief/wakes/observability').then(setWakes).catch(() => undefined)
  }

  useEffect(loadPro, [live])
  useEffect(loadRules, [live])
  useEffect(loadNotices, [live])
  useEffect(loadWakes, [live])

  useEffect(() => {
    if (!pro) return
    setMaxDraft(String(pro.maxWakesPerDay))
    setLeadDraft(String(pro.kinds['calendar_soon']?.leadMin ?? 15))
  }, [pro])

  const patchPro = async (patch: Record<string, unknown>) => {
    if (!pro) return
    try {
      const r = await new HubClient({ hub: () => getHub() ?? null }).request<{ settings: typeof pro }>('PATCH', '/api/v1/proactivity', { body: patch })
      setPro(r.settings)
    } catch { toast(t('settings.notif.pro.failed'), { tone: 'danger' }) }
  }

  const commitMaxWakes = () => {
    if (!pro) return
    const trimmed = maxDraft.trim()
    if (!trimmed) { setMaxDraft(String(pro.maxWakesPerDay)); return }
    const n = Math.min(500, Math.max(0, Math.round(Number(trimmed))))
    if (!Number.isFinite(n)) { setMaxDraft(String(pro.maxWakesPerDay)); return }
    setMaxDraft(String(n))
    if (n !== pro.maxWakesPerDay) void patchPro({ maxWakesPerDay: n })
  }

  const commitLeadMin = () => {
    if (!pro) return
    const cur = pro.kinds['calendar_soon']?.leadMin ?? 15
    const trimmed = leadDraft.trim()
    if (!trimmed) { setLeadDraft(String(cur)); return }
    const n = Math.min(10080, Math.max(1, Math.round(Number(trimmed))))
    if (!Number.isFinite(n)) { setLeadDraft(String(cur)); return }
    setLeadDraft(String(n))
    if (n !== cur) void patchPro({ kinds: { ...pro.kinds, calendar_soon: { ...pro.kinds['calendar_soon'], leadMin: n } } })
  }

  const addRule = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!ruleName.trim()) return
    try {
      const condition = ruleKind === 'schedule' ? { time: ruleTime || '09:00', repeat: 'daily' } : { kinds: [ruleEvent] }
      await new HubClient({ hub: () => getHub() ?? null }).request('POST', '/api/v1/proactive/rules', {
        body: { name: ruleName.trim(), triggerKind: ruleKind, condition, action: { kind: ruleAction, ...(ruleText.trim() ? { text: ruleText.trim() } : {}) } },
      })
      setRuleName(''); setRuleText(''); loadRules(); toast(t('settings.notif.rules.added'), { tone: 'ok' })
    } catch { toast(t('settings.notif.rules.failed'), { tone: 'danger' }) }
  }

  const toggleRule = async (r: ProactiveRule) => {
    try { await new HubClient({ hub: () => getHub() ?? null }).request('PATCH', `/api/v1/proactive/rules/${r.id}`, { body: { enabled: !r.enabled } }); loadRules() }
    catch { toast(t('settings.notif.rules.failed'), { tone: 'danger' }) }
  }

  const removeRule = async (r: ProactiveRule) => {
    try { await new HubClient({ hub: () => getHub() ?? null }).request('DELETE', `/api/v1/proactive/rules/${r.id}`); loadRules() }
    catch { toast(t('settings.notif.rules.failed'), { tone: 'danger' }) }
  }

  const markRead = async (id: number) => {
    try {
      await new HubClient({ hub: () => getHub() ?? null }).request('POST', `/api/v1/notifications/${id}/read`)
      loadNotices()
    } catch { toast(t('settings.notif.server.failed'), { tone: 'danger' }) }
  }

  const markAllRead = async () => {
    if (markingAll || unread <= 0) return
    setMarkingAll(true)
    try {
      await new HubClient({ hub: () => getHub() ?? null }).request('POST', '/api/v1/notifications/read-all')
      setNotificationUnread(0)
      setUnread(0)
      setNotices((prev) => prev.map((n) => ({ ...n, readAt: n.readAt ?? Date.now() })))
      toast(t('settings.notif.server.readAllDone'), { tone: 'ok' })
    } catch { toast(t('settings.notif.server.failed'), { tone: 'danger' }) }
    finally { setMarkingAll(false) }
  }

  const retryWake = async (id: number) => {
    try { await new HubClient({ hub: () => getHub() ?? null }).request('POST', `/api/v1/chief/wakes/${id}/retry`); toast(t('settings.notif.wake.retried'), { tone: 'ok' }); loadWakes() }
    catch { toast(t('settings.notif.wake.retryFailed'), { tone: 'danger' }) }
  }

  const kindStats = wakes === null ? '' : Object.entries(wakes.byKind).sort((a, b) => b[1].total - a[1].total).slice(0, 6).map(([k, c]) => `${wakeKindLabel(k)} ${c.total}`).join(' · ')
  const showIosGuide = isIosSafariBrowser()
  const visibleNotices = showAllNotices ? notices : notices.slice(0, 8)

  return (
    <div className="settings-stack">
      {!live && (
        <div className="settings-banner">
          <div className="grow stack gap-1">
            <strong>{t('settings.notif.offline.title')}</strong>
            <p className="settings-hint">{t('settings.notif.offline.body')}</p>
          </div>
          {go && <Button size="sm" icon={Cloud} onClick={() => go('settings', 'server')}>{t('settings.notif.offline.action')}</Button>}
        </div>
      )}

      {live && proError && !pro && (
        <div className="settings-banner">
          <div className="grow stack gap-1">
            <strong>{t('settings.notif.pro.title')}</strong>
            <p className="settings-hint">{t('settings.daily.loadFailed')}</p>
          </div>
          <Button size="sm" icon={RefreshCw} onClick={loadPro}>{t('live.server.browser.refresh')}</Button>
        </div>
      )}

      {live && pro && (
        <Card className="settings-card">
          <SectionHeader title={t('settings.notif.pro.title')} sub={t('settings.notif.pro.sub')} />
          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-row-label">{t('settings.notif.pro.enable')}</span>
              <span className="settings-hint">{t('settings.notif.pro.enableHint')}</span>
            </div>
            <div className="settings-row-ctl">
              <Switch checked={pro.enabled} onChange={(v) => void patchPro({ enabled: v })} label={t('settings.notif.pro.enable')} />
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-row-label">{t('settings.notif.quiet.title')}</span>
              <span className="settings-hint">{t('settings.notif.quiet.hint')}</span>
            </div>
            <div className="settings-row-ctl">
              <div className="settings-time-range">
                <input id="pro-q-from" className="input" type="time" aria-label={t('settings.notif.pro.quietFrom')} value={pro.quietStart} onChange={(e) => e.target.value && void patchPro({ quietStart: e.target.value })} />
                <span className="muted" aria-hidden>–</span>
                <input id="pro-q-to" className="input" type="time" aria-label={t('settings.notif.pro.quietTo')} value={pro.quietEnd} onChange={(e) => e.target.value && void patchPro({ quietEnd: e.target.value })} />
              </div>
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-row-label">{t('settings.notif.pro.max')}</span>
              <span className="settings-hint">{t('settings.notif.pro.maxHint')}</span>
            </div>
            <div className="settings-row-ctl">
              <input
                id="pro-max"
                className="input num settings-num-input"
                type="number"
                min={0}
                max={500}
                aria-label={t('settings.notif.pro.max')}
                value={maxDraft}
                onChange={(e) => setMaxDraft(e.target.value)}
                onBlur={commitMaxWakes}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commitMaxWakes(); (e.target as HTMLInputElement).blur() } }}
              />
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-row-label">{t('settings.notif.pro.lead')}</span>
              <span className="settings-hint">{t('settings.notif.pro.leadHint')}</span>
            </div>
            <div className="settings-row-ctl">
              <input
                id="pro-lead"
                className="input num settings-num-input"
                type="number"
                min={1}
                max={10080}
                aria-label={t('settings.notif.pro.lead')}
                value={leadDraft}
                onChange={(e) => setLeadDraft(e.target.value)}
                onBlur={commitLeadMin}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commitLeadMin(); (e.target as HTMLInputElement).blur() } }}
              />
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-row-label">{t('settings.notif.pro.morning')}</span>
              <span className="settings-hint">{t('settings.notif.pro.morningHint')}</span>
            </div>
            <div className="settings-row-ctl">
              <div className="settings-brief-ctl">
                <Switch
                  checked={pro.briefs?.morning?.enabled !== false}
                  onChange={(v) => void patchPro({ briefs: { ...(pro.briefs ?? {}), morning: { ...(pro.briefs?.morning ?? {}), enabled: v, time: pro.briefs?.morning?.time ?? '08:30' } } })}
                  label={t('settings.notif.pro.morning')}
                />
                <input
                  id="pro-morning"
                  className="input"
                  type="time"
                  disabled={pro.briefs?.morning?.enabled === false}
                  value={pro.briefs?.morning?.time ?? '08:30'}
                  aria-label={t('settings.notif.pro.morning')}
                  onChange={(e) => e.target.value && void patchPro({ briefs: { ...(pro.briefs ?? {}), morning: { ...(pro.briefs?.morning ?? {}), enabled: true, time: e.target.value } } })}
                />
              </div>
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-row-label">{t('settings.notif.pro.evening')}</span>
              <span className="settings-hint">{t('settings.notif.pro.eveningHint')}</span>
            </div>
            <div className="settings-row-ctl">
              <div className="settings-brief-ctl">
                <Switch
                  checked={pro.briefs?.evening?.enabled === true}
                  onChange={(v) => void patchPro({ briefs: { ...(pro.briefs ?? {}), evening: { ...(pro.briefs?.evening ?? {}), enabled: v, time: pro.briefs?.evening?.time ?? '21:30' } } })}
                  label={t('settings.notif.pro.evening')}
                />
                <input
                  id="pro-evening"
                  className="input"
                  type="time"
                  disabled={pro.briefs?.evening?.enabled !== true}
                  value={pro.briefs?.evening?.time ?? '21:30'}
                  aria-label={t('settings.notif.pro.evening')}
                  onChange={(e) => e.target.value && void patchPro({ briefs: { ...(pro.briefs ?? {}), evening: { ...(pro.briefs?.evening ?? {}), enabled: true, time: e.target.value } } })}
                />
              </div>
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-row-label">{t('settings.notif.pro.weekly')}</span>
              <span className="settings-hint">{t('settings.notif.pro.weeklyHint')}</span>
            </div>
            <div className="settings-row-ctl">
              <div className="settings-brief-ctl">
                <Switch
                  checked={pro.briefs?.weekly?.enabled !== false}
                  onChange={(v) => void patchPro({ briefs: { ...(pro.briefs ?? {}), weekly: { ...(pro.briefs?.weekly ?? {}), enabled: v, weekday: pro.briefs?.weekly?.weekday ?? 0, time: pro.briefs?.weekly?.time ?? '20:00' } } })}
                  label={t('settings.notif.pro.weekly')}
                />
                <select
                  className="select settings-weekday-select"
                  disabled={pro.briefs?.weekly?.enabled === false}
                  value={pro.briefs?.weekly?.weekday ?? 0}
                  onChange={(e) => void patchPro({ briefs: { ...(pro.briefs ?? {}), weekly: { ...(pro.briefs?.weekly ?? {}), enabled: true, weekday: Number(e.target.value) } } })}
                  aria-label={t('settings.notif.pro.weekday')}
                >
                  {[0, 1, 2, 3, 4, 5, 6].map((d) => <option key={d} value={d}>{t(`settings.notif.pro.weekday.${d}`)}</option>)}
                </select>
                <input
                  id="pro-weekly"
                  className="input"
                  type="time"
                  disabled={pro.briefs?.weekly?.enabled === false}
                  value={pro.briefs?.weekly?.time ?? '20:00'}
                  aria-label={t('settings.notif.pro.weekly')}
                  onChange={(e) => e.target.value && void patchPro({ briefs: { ...(pro.briefs ?? {}), weekly: { ...(pro.briefs?.weekly ?? {}), enabled: true, time: e.target.value } } })}
                />
              </div>
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-row-label">{t('settings.notif.pro.monthly')}</span>
              <span className="settings-hint">{t('settings.notif.pro.monthlyHint')}</span>
            </div>
            <div className="settings-row-ctl">
              <div className="settings-brief-ctl">
                <Switch
                  checked={pro.briefs?.monthly?.enabled !== false}
                  onChange={(v) => void patchPro({ briefs: { ...(pro.briefs ?? {}), monthly: { ...(pro.briefs?.monthly ?? {}), enabled: v, dayOfMonth: pro.briefs?.monthly?.dayOfMonth ?? 'last', time: pro.briefs?.monthly?.time ?? '20:30' } } })}
                  label={t('settings.notif.pro.monthly')}
                />
                <select
                  className="select settings-weekday-select"
                  disabled={pro.briefs?.monthly?.enabled === false}
                  value={String(pro.briefs?.monthly?.dayOfMonth ?? 'last')}
                  onChange={(e) => {
                    const val = e.target.value === 'last' ? 'last' : Number(e.target.value)
                    void patchPro({ briefs: { ...(pro.briefs ?? {}), monthly: { ...(pro.briefs?.monthly ?? {}), enabled: true, dayOfMonth: val } } })
                  }}
                  aria-label={t('settings.notif.pro.monthDay')}
                >
                  <option value="last">{t('settings.notif.pro.monthLast')}</option>
                  {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => (
                    <option key={d} value={String(d)}>{t('settings.notif.pro.monthDayNum', { d })}</option>
                  ))}
                </select>
                <input
                  id="pro-monthly"
                  className="input"
                  type="time"
                  disabled={pro.briefs?.monthly?.enabled === false}
                  value={pro.briefs?.monthly?.time ?? '20:30'}
                  aria-label={t('settings.notif.pro.monthly')}
                  onChange={(e) => e.target.value && void patchPro({ briefs: { ...(pro.briefs ?? {}), monthly: { ...(pro.briefs?.monthly ?? {}), enabled: true, time: e.target.value } } })}
                />
              </div>
            </div>
          </div>

          {wakes !== null && (
            <Advanced title={t('settings.notif.wake.title')}>
              <div className="stack gap-3">
                <p className="settings-hint">{t('settings.notif.wake.statusLine', { p: wakes.byStatus.pending, d: wakes.byStatus.delivered, a: wakes.byStatus.acked, f: wakes.byStatus.failed })}</p>
                {kindStats !== '' && <p className="settings-hint">{t('settings.notif.wake.byKind', { list: kindStats })}</p>}
                {wakes.recent.length === 0 ? <p className="settings-hint">{t('settings.notif.wake.empty')}</p> : (
                  <ul className="settings-home-blocks">
                    {wakes.recent.slice(0, 8).map((w) => (
                      <li key={w.id} className="settings-home-block">
                        <div className="grow stack gap-1">
                          <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                            <Pill tone={wakeTone(w.status)}>{t(`settings.notif.wake.status.${w.status}`)}</Pill>
                            <strong>{wakeKindLabel(w.kind)}</strong>
                            {w.attempts > 1 && <span className="muted">{t('settings.notif.wake.attempts', { n: w.attempts })}</span>}
                            <span className="muted">{relTime(new Date(w.createdAt).toISOString(), lang)}</span>
                          </span>
                          {w.lastError !== null && <span className="settings-hint clamp-1" title={w.lastError}>{w.lastError}</span>}
                        </div>
                        {w.status === 'failed' && <Button size="sm" variant="ghost" onClick={() => void retryWake(w.id)}>{t('settings.notif.wake.retry')}</Button>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </Advanced>
          )}
        </Card>
      )}

      {live && (
        <Card className="settings-card">
          <SectionHeader title={t('settings.notif.rules.title')} sub={t('settings.notif.rules.sub')} />
          {rules.length === 0 ? <p className="settings-hint">{t('settings.notif.rules.empty')}</p> : (
            <ul className="settings-rule-list">
              {rules.map((r) => (
                <li key={r.id} className="settings-rule-row">
                  <div className="grow stack gap-1">
                    <strong>{r.name}</strong>
                    <span className="settings-hint">{formatRuleSummary(r)}</span>
                  </div>
                  <Switch checked={r.enabled} onChange={() => void toggleRule(r)} label={r.name} />
                  <Button size="sm" variant="ghost" icon={Trash2} aria-label={t('common.delete')} onClick={() => void removeRule(r)} />
                </li>
              ))}
            </ul>
          )}
          <form className="settings-panel stack gap-2" onSubmit={(e) => void addRule(e)}>
            <input className="input" placeholder={t('settings.notif.rules.name')} value={ruleName} onChange={(e) => setRuleName(e.target.value)} />
            <div className="settings-rule-controls">
              <select className="select" value={ruleKind} onChange={(e) => setRuleKind(e.target.value as typeof ruleKind)} aria-label={t('settings.notif.rules.kind')}>
                <option value="schedule">{t('settings.notif.rules.kind.schedule')}</option>
                <option value="event">{t('settings.notif.rules.kind.event')}</option>
              </select>
              {ruleKind === 'schedule' && <input className="input" type="time" value={ruleTime} onChange={(e) => e.target.value && setRuleTime(e.target.value)} aria-label={t('settings.daily.time')} />}
              {ruleKind === 'event' && (
                <select className="select" value={ruleEvent} onChange={(e) => setRuleEvent(e.target.value)}>
                  {EVENT_KINDS.map((k) => <option key={k} value={k}>{eventLabel(k)}</option>)}
                </select>
              )}
              <select className="select" value={ruleAction} onChange={(e) => setRuleAction(e.target.value as typeof ruleAction)} aria-label={t('settings.notif.rules.action')}>
                <option value="wake">{t('settings.notif.rules.action.wake')}</option>
                <option value="ignore">{t('settings.notif.rules.action.ignore')}</option>
              </select>
            </div>
            <div className="row gap-2 wrap">
              <input className="input grow" placeholder={t('settings.notif.rules.text')} value={ruleText} onChange={(e) => setRuleText(e.target.value)} />
              <Button type="submit" size="sm" disabled={!ruleName.trim()}>{t('settings.notif.rules.add')}</Button>
            </div>
          </form>
        </Card>
      )}

      {live && (
        <Card className="settings-card">
          <SectionHeader
            title={t('settings.notif.server.title')}
            sub={t('settings.notif.server.sub', { n: unread })}
            action={unread > 0 ? (
              <Button size="sm" variant="ghost" icon={Check} disabled={markingAll} onClick={() => void markAllRead()}>
                {t('settings.notif.server.readAll')}
              </Button>
            ) : undefined}
          />
          {notices.length === 0 ? <p className="settings-hint">{t('settings.notif.server.empty')}</p> : (
            <>
              <ul className="settings-rule-list">
                {visibleNotices.map((n) => (
                  <li key={n.id} className={cx('settings-rule-row', n.readAt !== null && 'is-read')}>
                    <span className={cx('settings-notice-dot', n.readAt === null && 'is-unread')} aria-hidden />
                    <div className="grow stack gap-1">
                      <strong>{n.title}</strong>
                      <span className="settings-hint clamp-2">{n.body}</span>
                    </div>
                    {n.readAt === null && <Button size="sm" variant="ghost" onClick={() => void markRead(n.id)}>{t('settings.notif.server.read')}</Button>}
                  </li>
                ))}
              </ul>
              {notices.length > 8 && (
                <div>
                  <Button size="sm" variant="ghost" onClick={() => setShowAllNotices((v) => !v)}>
                    {showAllNotices ? t('settings.notif.server.collapse') : t('settings.notif.server.showAll', { n: notices.length })}
                  </Button>
                </div>
              )}
            </>
          )}
        </Card>
      )}

      <Card className="settings-card">
        <SectionHeader title={t('settings.notif.levels.title')} sub={t('settings.notif.levels.sub')} />
        <ul className="settings-levels">
          {(['blocking', 'pending', 'fyi'] as const).map((k) => (
            <li key={k}>
              <div className="settings-level-head">
                <Pill tone={k === 'blocking' ? 'danger' : k === 'pending' ? 'warn' : undefined}>{t(`settings.notif.lv.${k}`)}</Pill>
                <span className="settings-level-when">{t(`settings.notif.lv.${k}.when`)}</span>
              </div>
              <p className="muted">{t(`settings.notif.lv.${k}.how`)}</p>
            </li>
          ))}
        </ul>
      </Card>

      <Card className="settings-card">
        <div className="settings-action-row">
          <div className="stack gap-1">
            <span className="settings-row-label">{t('settings.notif.test')}</span>
            <span className="settings-hint">{t('settings.notif.test.hint')}</span>
          </div>
          <Button icon={BellRing} onClick={async () => { const ok = await notifyNow('AnywhereAI', t('settings.notif.test.body')); toast(t(ok ? 'settings.notif.test.toast' : 'settings.notif.test.denied'), ok ? { tone: 'ok' } : {}) }}>{t('settings.notif.test')}</Button>
        </div>
        {showIosGuide && (
          <div className="settings-panel stack gap-2">
            <div className="row gap-3" style={{ alignItems: 'flex-start' }}>
              <span className="tile tile-info" aria-hidden><Smartphone size={18} strokeWidth={1.75} /></span>
              <div className="grow stack gap-1"><h3>{t('settings.notif.ios.title')}</h3><p className="muted">{t('settings.notif.ios.body')}</p></div>
            </div>
            <ol className="settings-steps">
              {[1, 2, 3].map((n) => <li key={n}><span className="settings-step-n" aria-hidden>{n}</span><span>{t(`settings.notif.ios.step${n}`)}</span></li>)}
            </ol>
          </div>
        )}
      </Card>
    </div>
  )
}
