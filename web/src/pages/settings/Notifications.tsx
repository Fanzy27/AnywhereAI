import { useEffect, useState } from 'react'
import { BellRing } from 'lucide-react'
import { Smartphone } from '../../ui/icons'
import { Button, Card, Pill, Segmented, SectionHeader, Switch } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { notifyNow } from '../../lib/native'
import { estimateInterruptions, setPrefs, usePrefs } from './prefs'
import { getHub, HubClient, useLiveMode } from '../../lib/api'
import { relTime } from '../../lib/format'
import { Row, Saved } from './shared'

/* P2-4 wake delivery observability (`GET /api/v1/chief/wakes/observability`). */
type WakeStatus = 'pending' | 'delivered' | 'acked' | 'failed' | 'dropped'
interface WakeCounts { pending: number; delivered: number; acked: number; failed: number; dropped: number; total: number }
interface WakeObsRow { id: number; kind: string; status: WakeStatus; attempts: number; lastError: string | null; createdAt: number }
interface WakeObs { total: number; byStatus: WakeCounts; byKind: Record<string, WakeCounts>; recent: WakeObsRow[] }
const wakeTone = (s: WakeStatus): 'ok' | 'warn' | 'danger' | undefined => (s === 'failed' ? 'danger' : s === 'acked' ? 'ok' : s === 'pending' ? 'warn' : undefined)

export function Notifications() {
  const t = useT(), lang = useLang()
  const { quietHours, setQuietHours, toast } = useStore()
  const p = usePrefs()
  const est = estimateInterruptions(quietHours.from, quietHours.to, p.digests)
  const setQ = (patch: Partial<typeof quietHours>) => { setQuietHours({ ...quietHours, ...patch }); setPrefs({}, 'quiet') }

  const live = useLiveMode()
  const [notices, setNotices] = useState<{ id: number; kind: string; title: string; body: string; readAt: number | null }[]>([])
  const [unread, setUnread] = useState(0)
  const [rules, setRules] = useState<{ id: string; name: string; enabled: boolean; triggerKind: string; condition: Record<string, unknown> }[]>([])
  const [ruleName, setRuleName] = useState('')
  const [ruleTime, setRuleTime] = useState('09:00')
  const [ruleKind, setRuleKind] = useState<'schedule' | 'doc_change' | 'event'>('schedule')
  const [rulePath, setRulePath] = useState('inbox/**')
  const [ruleEvent, setRuleEvent] = useState('task_candidate')
  const [ruleText, setRuleText] = useState('')
  const [ruleAction, setRuleAction] = useState<'wake' | 'ignore'>('wake')
  const [pro, setPro] = useState<{ enabled: boolean; quietStart: string; quietEnd: string; maxWakesPerDay: number; kinds: Record<string, { leadMin?: number; enabled?: boolean }>; briefs?: Record<string, { enabled?: boolean; time?: string; weekday?: number }> } | null>(null)
  const loadPro = () => {
    if (!live || !getHub()) return
    void new HubClient({ hub: () => getHub() ?? null }).request<{ settings: typeof pro }>('GET', '/api/v1/proactivity').then((r) => setPro(r.settings)).catch(() => undefined)
  }
  useEffect(loadPro, [live])
  const loadRules = () => {
    if (!live || !getHub()) return
    void new HubClient({ hub: () => getHub() ?? null }).request<{ rules: typeof rules }>('GET', '/api/v1/proactive/rules').then((r) => setRules(r.rules)).catch(() => undefined)
  }
  useEffect(loadRules, [live])
  const addRule = async (e: React.FormEvent) => {
    e.preventDefault(); if (!ruleName.trim()) return
    try {
      const condition = ruleKind === 'schedule' ? { time: ruleTime, repeat: 'daily' } : ruleKind === 'doc_change' ? { pathGlob: rulePath } : { kinds: [ruleEvent] }
      await new HubClient({ hub: () => getHub() ?? null }).request('POST', '/api/v1/proactive/rules', { body: { name: ruleName.trim(), triggerKind: ruleKind, condition, action: { kind: ruleAction, ...(ruleText.trim() ? { text: ruleText.trim() } : {}) } } })
      setRuleName(''); setRuleText(''); loadRules(); toast(t('settings.notif.rules.added'), { tone: 'ok' })
    } catch { toast(t('settings.notif.rules.failed'), { tone: 'danger' }) }
  }
  const toggleRule = async (r: typeof rules[number]) => {
    try { await new HubClient({ hub: () => getHub() ?? null }).request('PATCH', `/api/v1/proactive/rules/${r.id}`, { body: { enabled: !r.enabled } }); loadRules() } catch { toast(t('settings.notif.rules.failed'), { tone: 'danger' }) }
  }
  const removeRule = async (r: typeof rules[number]) => {
    try { await new HubClient({ hub: () => getHub() ?? null }).request('DELETE', `/api/v1/proactive/rules/${r.id}`); loadRules() } catch { toast(t('settings.notif.rules.failed'), { tone: 'danger' }) }
  }
  const patchPro = async (p: Record<string, unknown>) => {
    if (!pro) return
    try { const r = await new HubClient({ hub: () => getHub() ?? null }).request<{ settings: typeof pro }>('PATCH', '/api/v1/proactivity', { body: p }); setPro(r.settings) } catch { toast(t('settings.notif.pro.failed'), { tone: 'danger' }) }
  }
  const loadNotices = () => {
    if (!live || !getHub()) return
    void new HubClient({ hub: () => getHub() ?? null }).request<{ notifications: typeof notices; unread: number }>('GET', '/api/v1/notifications', { query: { status: 'all', limit: 20 } })
      .then((r) => { setNotices(r.notifications); setUnread(r.unread) }).catch(() => undefined)
  }
  useEffect(loadNotices, [live])
  const markRead = async (id: number) => {
    try { await new HubClient({ hub: () => getHub() ?? null }).request('POST', `/api/v1/notifications/${id}/read`); loadNotices() } catch { toast(t('settings.notif.server.failed'), { tone: 'danger' }) }
  }

  // Live-only wake observability + retry (P2-4).
  const [wakes, setWakes] = useState<WakeObs | null>(null)
  const loadWakes = () => {
    if (!live || !getHub()) return
    void new HubClient({ hub: () => getHub() ?? null }).request<WakeObs>('GET', '/api/v1/chief/wakes/observability').then(setWakes).catch(() => undefined)
  }
  useEffect(loadWakes, [live])
  const retryWake = async (id: number) => {
    try { await new HubClient({ hub: () => getHub() ?? null }).request('POST', `/api/v1/chief/wakes/${id}/retry`); toast(t('settings.notif.wake.retried')); loadWakes() } catch { toast(t('settings.notif.wake.retryFailed'), { tone: 'danger' }) }
  }
  const kindStats = wakes === null ? '' : Object.entries(wakes.byKind).sort((a, b) => b[1].total - a[1].total).slice(0, 8).map(([k, c]) => `${k} ${c.total}`).join(' · ')

  const preview = (
    <Card className="settings-preview" role="group" aria-label={t('settings.notif.preview.title')}>
      <div className="eyebrow">{t('settings.notif.preview.title')}</div>
      <div className="settings-preview-n" aria-live="polite"><strong>{est.total}</strong><span>{t('settings.notif.preview.unit')}</span></div>
      <p className="muted">{t('settings.notif.preview.breakdown', { b: est.blocking, d: est.digests })}</p>
      <p className="settings-hint">{t('settings.notif.preview.note', { h: est.quiet })}</p>
    </Card>
  )

  return (
    <div className="settings-notif">
        {live && pro && <Card className="settings-card">
          <SectionHeader title={t('settings.notif.pro.title')} sub={t('settings.notif.pro.sub')} />
          <div className="settings-row">
            <div className="settings-row-text"><span className="settings-row-label">{t('settings.notif.pro.enable')}</span><span className="settings-hint">{t('settings.notif.pro.enableHint')}</span></div>
            <div className="settings-row-ctl"><Switch checked={pro.enabled} onChange={(v) => void patchPro({ enabled: v })} label={t('settings.notif.pro.enable')} /></div>
          </div>
          <div className="settings-time-pair">
            <div><label className="field-label" htmlFor="pro-q-from">{t('settings.notif.pro.quietFrom')}</label><input id="pro-q-from" className="input" type="time" value={pro.quietStart} onChange={(e) => void patchPro({ quietStart: e.target.value })} /></div>
            <div><label className="field-label" htmlFor="pro-q-to">{t('settings.notif.pro.quietTo')}</label><input id="pro-q-to" className="input" type="time" value={pro.quietEnd} onChange={(e) => void patchPro({ quietEnd: e.target.value })} /></div>
          </div>
          <div className="settings-row">
            <div className="settings-row-text"><span className="settings-row-label">{t('settings.notif.pro.max')}</span><span className="settings-hint">{t('settings.notif.pro.maxHint')}</span></div>
            <div className="settings-row-ctl"><input className="input" style={{ width: 90 }} type="number" min={0} max={500} value={pro.maxWakesPerDay} onChange={(e) => void patchPro({ maxWakesPerDay: Number(e.target.value) })} /></div>
          </div>
          <div className="settings-row">
            <div className="settings-row-text"><span className="settings-row-label">{t('settings.notif.pro.lead')}</span><span className="settings-hint">{t('settings.notif.pro.leadHint')}</span></div>
            <div className="settings-row-ctl"><input className="input" style={{ width: 90 }} type="number" min={1} max={10080} value={pro.kinds['calendar_soon']?.leadMin ?? 15} onChange={(e) => void patchPro({ kinds: { ...pro.kinds, calendar_soon: { ...pro.kinds['calendar_soon'], leadMin: Number(e.target.value) } } })} /></div>
          </div>
          <div className="settings-time-pair">
            <div><label className="field-label" htmlFor="pro-morning">{t('settings.notif.pro.morning')}</label><input id="pro-morning" className="input" type="time" value={pro.briefs?.morning?.time ?? '08:30'} onChange={(e) => void patchPro({ briefs: { ...(pro.briefs ?? {}), morning: { ...(pro.briefs?.morning ?? {}), enabled: true, time: e.target.value } } })} /></div>
            <div><label className="field-label" htmlFor="pro-weekly">{t('settings.notif.pro.weekly')}</label><div className="row gap-1"><select className="select" value={pro.briefs?.weekly?.weekday ?? 0} onChange={(e) => void patchPro({ briefs: { ...(pro.briefs ?? {}), weekly: { ...(pro.briefs?.weekly ?? {}), enabled: true, weekday: Number(e.target.value) } } })} aria-label={t('settings.notif.pro.weekday')}>{[0,1,2,3,4,5,6].map((d)=><option key={d} value={d}>{t(`settings.notif.pro.weekday.${d}`)}</option>)}</select><input id="pro-weekly" className="input" type="time" value={pro.briefs?.weekly?.time ?? '20:00'} onChange={(e) => void patchPro({ briefs: { ...(pro.briefs ?? {}), weekly: { ...(pro.briefs?.weekly ?? {}), enabled: true, time: e.target.value } } })} /></div></div>
          </div>
          {wakes !== null && <SectionHeader title={t('settings.notif.wake.title')} sub={t('settings.notif.wake.sub')} />}
          {wakes !== null && (wakes.recent.length === 0
            ? <p className="settings-hint">{t('settings.notif.wake.empty')}</p>
            : <ul className="settings-home-blocks">
              {wakes.recent.slice(0, 8).map((w) => (
                <li key={w.id} className="settings-home-block">
                  <div className="grow stack gap-1">
                    <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                      <Pill tone={wakeTone(w.status)}>{t(`settings.notif.wake.status.${w.status}`)}</Pill>
                      <strong>{w.kind}</strong>
                      <span className="muted">{t('settings.notif.wake.attempts', { n: w.attempts })}</span>
                      <span className="muted">{relTime(new Date(w.createdAt).toISOString(), lang)}</span>
                    </span>
                    {w.lastError !== null && <span className="settings-hint clamp-1" title={w.lastError}>{w.lastError}</span>}
                  </div>
                  {w.status === 'failed' && <Button size="sm" variant="ghost" onClick={() => void retryWake(w.id)}>{t('settings.notif.wake.retry')}</Button>}
                </li>
              ))}
            </ul>)}
          {wakes !== null && <p className="settings-hint">{t('settings.notif.wake.statusLine', { p: wakes.byStatus.pending, d: wakes.byStatus.delivered, a: wakes.byStatus.acked, f: wakes.byStatus.failed })}</p>}
          {wakes !== null && kindStats !== '' && <p className="settings-hint">{t('settings.notif.wake.byKind', { list: kindStats })}</p>}
        </Card>}

        {live && <Card className="settings-card">
          <SectionHeader title={t('settings.notif.rules.title')} sub={t('settings.notif.rules.sub')} />
          {rules.length === 0 ? <p className="settings-hint">{t('settings.notif.rules.empty')}</p> : <ul className="settings-home-blocks">
            {rules.map((r) => <li key={r.id} className="settings-home-block">
              <span className="grow"><strong>{r.name}</strong><span className="clamp-1">{r.triggerKind} · {JSON.stringify(r.condition)}</span></span>
              <Switch checked={r.enabled} onChange={() => void toggleRule(r)} label={r.name} />
              <Button size="sm" variant="ghost" onClick={() => void removeRule(r)}>×</Button>
            </li>)}
          </ul>}
          <form className="stack gap-2" onSubmit={(e) => void addRule(e)}>
            <input className="input" placeholder={t('settings.notif.rules.name')} value={ruleName} onChange={(e) => setRuleName(e.target.value)} />
            <div className="row gap-2">
              <select className="select" value={ruleKind} onChange={(e) => setRuleKind(e.target.value as typeof ruleKind)} aria-label={t('settings.notif.rules.kind')}>
                <option value="schedule">{t('settings.notif.rules.kind.schedule')}</option>
                <option value="event">{t('settings.notif.rules.kind.event')}</option>
              </select>
              {ruleKind === 'schedule' && <input className="input" type="time" value={ruleTime} onChange={(e) => setRuleTime(e.target.value)} />}
              {ruleKind === 'doc_change' && <input className="input" placeholder="inbox/**" value={rulePath} onChange={(e) => setRulePath(e.target.value)} />}
              {ruleKind === 'event' && <select className="select" value={ruleEvent} onChange={(e) => setRuleEvent(e.target.value)}>
                {['task_candidate', 'task_review', 'task_failed', 'approval_waiting', 'agent_stuck', 'doc_written'].map((k) => <option key={k} value={k}>{k}</option>)}
              </select>}
            </div>
            <div className="row gap-2"><select className="select" value={ruleAction} onChange={(e) => setRuleAction(e.target.value as typeof ruleAction)} aria-label={t('settings.notif.rules.action')}><option value="wake">{t('settings.notif.rules.action.wake')}</option><option value="ignore">{t('settings.notif.rules.action.ignore')}</option></select><input className="input" placeholder={t('settings.notif.rules.text')} value={ruleText} onChange={(e) => setRuleText(e.target.value)} /></div>
            <Button type="submit" size="sm">{t('settings.notif.rules.add')}</Button>
          </form>
        </Card>}

        {live && <Card className="settings-card">
          <SectionHeader title={t('settings.notif.server.title')} sub={t('settings.notif.server.sub', { n: unread })} />
          {notices.length === 0 ? <p className="settings-hint">{t('settings.notif.server.empty')}</p> : <ul className="settings-home-blocks">
            {notices.slice(0, 8).map((n) => <li key={n.id} className="settings-home-block">
              <span className="grow"><strong>{n.title}</strong><span className="clamp-1">{n.body}</span></span>
              {n.readAt === null && <Button size="sm" variant="ghost" onClick={() => void markRead(n.id)}>{t('settings.notif.server.read')}</Button>}
            </li>)}
          </ul>}
        </Card>}

        <Card className="settings-card">
          <SectionHeader title={t('settings.notif.quiet.title')} sub={<span className="num">{quietHours.from} – {quietHours.to}</span>} />
          <div className="settings-time-pair">
            <div><label className="field-label" htmlFor="settings-q-from">{t('settings.notif.quiet.from')}</label><input id="settings-q-from" type="time" className="input" value={quietHours.from} onChange={(e) => e.target.value && setQ({ from: e.target.value })} /></div>
            <div><label className="field-label" htmlFor="settings-q-to">{t('settings.notif.quiet.to')}</label><input id="settings-q-to" type="time" className="input" value={quietHours.to} onChange={(e) => e.target.value && setQ({ to: e.target.value })} /></div>
            <Saved id="quiet" />
          </div>
          <p className="settings-hint">{t('settings.notif.quiet.hint')}</p>
          <Row label={t('settings.notif.digest.label')} hint={t('settings.notif.digest.hint')} savedId="digests">
            <Segmented<'1' | '2' | '3'> label={t('settings.notif.digest.label')} value={String(p.digests) as '1' | '2' | '3'}
              options={[{ value: '1', label: t('settings.notif.digest.n', { n: 1 }) }, { value: '2', label: t('settings.notif.digest.n', { n: 2 }) }, { value: '3', label: t('settings.notif.digest.n', { n: 3 }) }]}
              onChange={(v) => setPrefs({ digests: Number(v) as 1 | 2 | 3 }, 'digests')} />
          </Row>
        </Card>

        {preview}

        <Card className="settings-card">
          <SectionHeader title={t('settings.notif.levels.title')} sub={t('settings.notif.levels.sub')} />
          <ul className="settings-levels">
            {(['blocking', 'pending', 'fyi'] as const).map((k) => (
              <li key={k}>
                <div className="settings-level-head"><Pill tone={k === 'blocking' ? 'danger' : k === 'pending' ? 'warn' : undefined}>{t(`settings.notif.lv.${k}`)}</Pill><span className="settings-level-when">{t(`settings.notif.lv.${k}.when`)}</span></div>
                <p className="muted">{t(`settings.notif.lv.${k}.how`)}</p>
              </li>
            ))}
          </ul>
        </Card>

        <Card className="settings-card">
          <div className="row gap-3" style={{ alignItems: 'flex-start' }}>
            <span className="tile tile-info" aria-hidden><Smartphone size={18} strokeWidth={1.75} /></span>
            <div className="grow stack gap-1"><h3>{t('settings.notif.ios.title')}</h3><p className="muted">{t('settings.notif.ios.body')}</p></div>
          </div>
          <ol className="settings-steps">
            {[1, 2, 3].map((n) => <li key={n}><span className="settings-step-n" aria-hidden>{n}</span><span>{t(`settings.notif.ios.step${n}`)}</span></li>)}
          </ol>
          <Button icon={BellRing} onClick={async () => { const ok = await notifyNow('AnywhereAI', t('settings.notif.test.body')); toast(t(ok ? 'settings.notif.test.toast' : 'settings.notif.test.denied'), ok ? { tone: 'ok' } : {}) }}>{t('settings.notif.test')}</Button>
        </Card>
    </div>
  )
}
