/** Settings > Notifications & proactivity: server-backed proactivity controls, human-readable rules, Web Push, and diagnostics. */
import { useEffect, useRef, useState } from 'react'
import { BellRing, Cloud, Play } from 'lucide-react'
import { Pencil, Plus, RefreshCw, Smartphone, Trash2 } from '../../ui/icons'
import type { PageProps } from '../../App'
import { Button, Card, ConfirmDialog, Pill, SectionHeader, Segmented, SelectField, Switch, TimeField } from '../../ui'
import { createImeGuard, isImeEvent } from '../../ui/ime'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isNativeApp, notifyNow } from '../../lib/native'
import {
  deletePushSubscription,
  getCurrentBrowserSubscription,
  isIosSafariInstallRequired,
  isWebPushSupported,
  listPushSubscriptions,
  sha256Hex,
  subscribeWebPush,
  syncExistingWebPushSubscription,
  testWebPush,
  unsubscribeWebPush,
  updatePushSubscription,
  type PushEventKind,
  type PushSubscriptionView,
} from '../../lib/webPush'
import { getHub, HubClient, useLiveMode } from '../../lib/api'
import { pushLocalReminder } from '../../features/notifications/localReminderBus'
import { relTime } from '../../lib/format'
import { flashSaved } from './prefs'
import { Advanced, Saved } from './shared'
import {
  ACCEPTANCE_REPLY_TIMEOUT_DEFAULT_HOURS,
  ACCEPTANCE_REPLY_TIMEOUT_MAX_HOURS,
  ACCEPTANCE_REPLY_TIMEOUT_MIN_HOURS,
  QUIET_CATEGORIES,
  buildQuietPatch,
  clampAcceptanceReplyTimeoutHours,
  describeQuietRange,
  detectLocalTimezone,
  normalizeQuietHours,
  type ProactivitySettingsView,
  type QuietCategory,
  type QuietEndAction,
} from './quietHours'

type WakeStatus = 'pending' | 'delivered' | 'acked' | 'failed' | 'dropped'
interface WakeCounts { pending: number; delivered: number; acked: number; failed: number; dropped: number; total: number }
interface WakeObsRow { id: number; kind: string; status: WakeStatus; attempts: number; lastError: string | null; availableAt?: number; expiresAt?: number | null; createdAt: number }
interface WakeObs { total: number; byStatus: WakeCounts; byKind: Record<string, WakeCounts>; recent: WakeObsRow[] }
export interface ProactiveRule {
  id: string
  name: string
  enabled: boolean
  triggerKind: string
  condition: Record<string, unknown>
  action?: { kind?: string; text?: string }
  lastFiredAt?: number | null
}

export interface WatcherView {
  id: string
  name: string
  enabled: boolean
  targetAgentId: string | null
  everyMinutes: number
  cooldownMinutes: number
  maxWakesPerDay: number
  priority: number
  quietBypass: boolean
  evaluatorKind: 'script' | 'json_threshold' | 'regex_match' | 'trigger_only'
  lastCheckedAt: number | null
  nextCheckAt: number | null
  lastWokeAt: number | null
  lastStatus: 'idle' | 'ok_silent' | 'woke' | 'suppressed' | 'error' | 'policy_blocked' | 'paused_auto'
  lastSummary: string | null
  lastError: string | null
  consecutiveFailures: number
}

export interface WatcherRunView {
  id: number
  watcherId: string
  triggerSource: string
  outcome: 'ok_silent' | 'woke' | 'suppressed' | 'error' | 'policy_blocked'
  woke: boolean
  wakeId: number | null
  summary: string | null
  errorCode: string | null
  errorMessage: string | null
  httpRequests: number
  durationMs: number
  createdAt: number
}

export function watcherStatusTone(status: WatcherView['lastStatus'] | WatcherRunView['outcome']): 'ok' | 'warn' | 'danger' | undefined {
  if (status === 'error' || status === 'policy_blocked' || status === 'paused_auto') return 'danger'
  if (status === 'woke' || status === 'ok_silent') return 'ok'
  if (status === 'suppressed') return 'warn'
  return undefined
}

export function formatScheduleConditionSummary(
  condition: Record<string, unknown> | undefined,
  t: (k: string, vars?: Record<string, string | number>) => string,
): string {
  const everyMin = typeof condition?.everyMinutes === 'number' ? condition.everyMinutes : undefined
  if (everyMin !== undefined && Number.isFinite(everyMin) && everyMin > 0) {
    if (everyMin >= 60 && everyMin % 60 === 0) return t('settings.notif.rules.sum.everyHour', { n: everyMin / 60 })
    return t('settings.notif.rules.sum.everyMin', { n: everyMin })
  }
  const time = typeof condition?.time === 'string' ? condition.time : ''
  if (time) return t('settings.notif.rules.sum.daily', { time })
  const cron = typeof condition?.cron === 'string' ? condition.cron : ''
  if (cron) return t('settings.notif.rules.sum.cron', { cron })
  return t('settings.notif.rules.kind.schedule')
}

const EVENT_KINDS = ['task_candidate', 'task_review', 'task_failed', 'approval_waiting', 'agent_stuck', 'doc_written'] as const
const PUSH_EVENT_KINDS: readonly PushEventKind[] = ['waiting_user', 'task_review', 'proposal', 'reminder_due', 'notice']

export function detectNativePushShell(): boolean {
  if (typeof window === 'undefined') return false
  if (isNativeApp()) return true
  const w = window as unknown as { aaNative?: unknown; aaDevice?: unknown; aaShell?: unknown; Capacitor?: { isNativePlatform?: () => boolean } }
  return Boolean(w.aaNative || w.aaDevice || w.aaShell || w.Capacitor?.isNativePlatform?.())
}

export function resolveWebPushUiState(opts: {
  nativeShell: boolean
  showIosGuide: boolean
  pushSupported: boolean
  notifPerm: NotificationPermission
  pushEnabledHere: boolean
}): { canUseWebPush: boolean; pillKey: string; pillTone: 'ok' | 'danger' | undefined } {
  if (opts.nativeShell) {
    return { canUseWebPush: false, pillKey: 'settings.notif.webPush.perm.native', pillTone: undefined }
  }
  if (opts.showIosGuide) {
    return { canUseWebPush: false, pillKey: 'settings.notif.webPush.perm.iosInstall', pillTone: undefined }
  }
  if (!opts.pushSupported) {
    return { canUseWebPush: false, pillKey: 'settings.notif.webPush.perm.unsupported', pillTone: undefined }
  }
  return {
    canUseWebPush: true,
    pillKey: `settings.notif.webPush.perm.${opts.notifPerm}`,
    pillTone: opts.notifPerm === 'granted' && opts.pushEnabledHere ? 'ok' : opts.notifPerm === 'denied' ? 'danger' : undefined,
  }
}

export function canToggleBrowserPush(opts: {
  next: boolean
  busy: boolean
  notifPerm: NotificationPermission
}): { allowed: true } | { allowed: false; reason: 'busy' | 'denied' } {
  if (opts.busy) return { allowed: false, reason: 'busy' }
  if (opts.next && opts.notifPerm === 'denied') return { allowed: false, reason: 'denied' }
  return { allowed: true }
}

const wakeTone = (s: WakeStatus): 'ok' | 'warn' | 'danger' | undefined => (s === 'failed' ? 'danger' : s === 'acked' ? 'ok' : s === 'pending' ? 'warn' : undefined)

export function Notifications({ go }: { go?: PageProps['go'] }) {
  const t = useT(), lang = useLang()
  const { toast } = useStore()
  const live = useLiveMode()

  const [rules, setRules] = useState<ProactiveRule[]>([])
  const [ruleName, setRuleName] = useState('')
  const [ruleSchedMode, setRuleSchedMode] = useState<'daily' | 'interval'>('daily')
  const [ruleTime, setRuleTime] = useState('09:00')
  const [ruleIntervalVal, setRuleIntervalVal] = useState('30')
  const [ruleIntervalUnit, setRuleIntervalUnit] = useState<'min' | 'hour'>('min')
  const [ruleKind, setRuleKind] = useState<'schedule' | 'event'>('schedule')
  const [ruleEvent, setRuleEvent] = useState<string>('approval_waiting')
  const [ruleText, setRuleText] = useState('')
  const [ruleAction, setRuleAction] = useState<'wake' | 'ignore'>('wake')
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null)
  const [editRuleName, setEditRuleName] = useState('')
  const [editRuleSchedMode, setEditRuleSchedMode] = useState<'daily' | 'interval'>('daily')
  const [editRuleTime, setEditRuleTime] = useState('09:00')
  const [editRuleIntervalVal, setEditRuleIntervalVal] = useState('30')
  const [editRuleIntervalUnit, setEditRuleIntervalUnit] = useState<'min' | 'hour'>('min')
  const [editRuleText, setEditRuleText] = useState('')

  const [watchers, setWatchers] = useState<WatcherView[]>([])
  const [watcherRunningId, setWatcherRunningId] = useState<string | null>(null)
  const [expandedWatcherId, setExpandedWatcherId] = useState<string | null>(null)
  const [watcherRuns, setWatcherRuns] = useState<Record<string, WatcherRunView[]>>({})
  const [editingWatcherId, setEditingWatcherId] = useState<string | null>(null)
  const [editWatcherName, setEditWatcherName] = useState('')
  const [editWatcherEvery, setEditWatcherEvery] = useState('30')
  const [editWatcherCooldown, setEditWatcherCooldown] = useState('60')
  const [editWatcherCap, setEditWatcherCap] = useState('5')
  const [pro, setPro] = useState<ProactivitySettingsView | null>(null)
  const [proError, setProError] = useState(false)
  const [maxDraft, setMaxDraft] = useState('')
  const [leadDraft, setLeadDraft] = useState('')
  const [replyTimeoutDraft, setReplyTimeoutDraft] = useState(String(ACCEPTANCE_REPLY_TIMEOUT_DEFAULT_HOURS))
  const [wakes, setWakes] = useState<WakeObs | null>(null)

  const [pushSubs, setPushSubs] = useState<PushSubscriptionView[]>([])
  const [currentEndpointHash, setCurrentEndpointHash] = useState('')
  const [pushBusy, setPushBusy] = useState(false)
  const [pushTesting, setPushTesting] = useState(false)
  const [pushTestStatus, setPushTestStatus] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<
    | { kind: 'rule'; rule: ProactiveRule }
    | { kind: 'watcher'; watcher: WatcherView }
    | { kind: 'pushSub'; sub: PushSubscriptionView }
    | null
  >(null)
  const [notifPerm, setNotifPerm] = useState<NotificationPermission>(() => (typeof Notification !== 'undefined' ? Notification.permission : 'default'))
  const pushKindsDraftRef = useRef<Record<string, Record<string, boolean>>>({})
  const pushKindsInflightRef = useRef<Record<string, number>>({})
  const pushKindsChainRef = useRef<Promise<void>>(Promise.resolve())
  const numInputImeRef = useRef(createImeGuard())
  const [subTab, setSubTab] = useState<'general' | 'rules' | 'history'>('general')
  const [pendingSubTab, setPendingSubTab] = useState<'general' | 'rules' | 'history' | null>(null)
  const [newRuleOpen, setNewRuleOpen] = useState(false)
  const hasUnsavedRuleDraft = Boolean(editingRuleId || editingWatcherId || ruleName.trim() || ruleText.trim())
  const requestSubTab = (next: 'general' | 'rules' | 'history') => {
    if (next === subTab) return
    if (subTab === 'rules' && hasUnsavedRuleDraft) {
      setPendingSubTab(next)
      return
    }
    setSubTab(next)
  }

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
      parts.push(formatScheduleConditionSummary(r.condition, t))
    } else if (r.triggerKind === 'doc_change') {
      const glob = typeof r.condition?.pathGlob === 'string' ? r.condition.pathGlob : ''
      parts.push(glob ? `${t('settings.notif.rules.kind.doc')} ${glob}` : t('settings.notif.rules.kind.doc'))
    } else {
      const kinds = Array.isArray(r.condition?.kinds) ? r.condition.kinds.map((k) => eventLabel(String(k))) : []
      parts.push(kinds.length ? `${t('settings.notif.rules.kind.event')} ${kinds.join(' / ')}` : t('settings.notif.rules.kind.event'))
    }
    if (r.action?.kind) parts.push(t(`settings.notif.rules.action.${r.action.kind === 'ignore' ? 'ignore' : 'wake'}`))
    return parts.join('  ')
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
  const loadWatchers = () => {
    if (!live || !getHub()) return
    void new HubClient({ hub: () => getHub() ?? null }).request<{ watchers: WatcherView[] }>('GET', '/api/v1/watchers').then((r) => setWatchers(r.watchers)).catch(() => undefined)
  }
  const loadWatcherRuns = (id: string) => {
    if (!live || !getHub()) return
    void new HubClient({ hub: () => getHub() ?? null }).request<{ runs: WatcherRunView[] }>('GET', `/api/v1/watchers/${encodeURIComponent(id)}/runs`, { query: { limit: 10 } })
      .then((r) => setWatcherRuns((cur) => ({ ...cur, [id]: r.runs })))
      .catch(() => undefined)
  }
  const loadWakes = () => {
    if (!live || !getHub()) return
    void new HubClient({ hub: () => getHub() ?? null }).request<WakeObs>('GET', '/api/v1/chief/wakes/observability').then(setWakes).catch(() => undefined)
  }
  const loadPushSubs = () => {
    if (!live || !getHub()) { setPushSubs([]); setCurrentEndpointHash(''); return }
    void listPushSubscriptions().then((list) => {
      const merged = list.map((s) => {
        if ((pushKindsInflightRef.current[s.id] ?? 0) > 0 && pushKindsDraftRef.current[s.id]) {
          return { ...s, kinds: pushKindsDraftRef.current[s.id]! }
        }
        pushKindsDraftRef.current[s.id] = { ...s.kinds }
        return s
      })
      setPushSubs(merged)
    }).catch(() => undefined)
    if (!detectNativePushShell()) {
      void getCurrentBrowserSubscription()
        .then((sub) => (sub ? sha256Hex(sub.endpoint) : ''))
        .then(setCurrentEndpointHash)
        .catch(() => setCurrentEndpointHash(''))
    } else {
      setCurrentEndpointHash('')
    }
    if (typeof Notification !== 'undefined') setNotifPerm(Notification.permission)
  }

  useEffect(loadPro, [live])
  useEffect(loadRules, [live])
  useEffect(loadWatchers, [live])
  useEffect(loadWakes, [live])
  useEffect(loadPushSubs, [live])

  useEffect(() => {
    if (!live || detectNativePushShell()) return
    const refreshPerm = () => {
      if (typeof Notification !== 'undefined') setNotifPerm(Notification.permission)
    }
    window.addEventListener('focus', refreshPerm)
    const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined
    const onSwMsg = (e: MessageEvent) => {
      const data = e.data as { type?: string } | null
      if (data?.type === 'aa:push-subscription-changed') {
        void syncExistingWebPushSubscription().catch(() => undefined).finally(() => loadPushSubs())
      }
    }
    sw?.addEventListener?.('message', onSwMsg)
    return () => {
      window.removeEventListener('focus', refreshPerm)
      sw?.removeEventListener?.('message', onSwMsg)
    }
  }, [live])

  useEffect(() => {
    if (!pro) return
    setMaxDraft(String(pro.maxWakesPerDay))
    setLeadDraft(String(pro.kinds['calendar_soon']?.leadMin ?? 15))
    setReplyTimeoutDraft(String(clampAcceptanceReplyTimeoutHours(pro.acceptanceReplyTimeoutHours)))
  }, [pro])

  const patchPro = async (patch: Record<string, unknown>, savedId?: string) => {
    if (!pro) return
    try {
      const r = await new HubClient({ hub: () => getHub() ?? null }).request<{ settings: ProactivitySettingsView | null }>('PATCH', '/api/v1/proactivity', { body: patch })
      setPro(r.settings)
      if (savedId) flashSaved(savedId)
    } catch { toast(t('settings.notif.pro.failed'), { tone: 'danger' }) }
  }

  const localTz = detectLocalTimezone()
  const quiet = pro ? normalizeQuietHours(pro, localTz) : null
  const quietRange = quiet ? describeQuietRange(quiet) : null
  const patchQuiet = (patch: {
    enabled?: boolean
    start?: string
    end?: string
    timezone?: string
    categories?: Partial<Record<QuietCategory, boolean>>
    onEnd?: QuietEndAction
  }, savedId = 'notif-quiet') => patchPro(buildQuietPatch(patch), savedId)

  const commitMaxWakes = () => {
    if (!pro) return
    const trimmed = maxDraft.trim()
    if (!trimmed) { setMaxDraft(String(pro.maxWakesPerDay)); return }
    const n = Math.min(500, Math.max(0, Math.round(Number(trimmed))))
    if (!Number.isFinite(n)) { setMaxDraft(String(pro.maxWakesPerDay)); return }
    setMaxDraft(String(n))
    if (n !== pro.maxWakesPerDay) void patchPro({ maxWakesPerDay: n }, 'notif-max')
  }

  const commitLeadMin = () => {
    if (!pro) return
    const cur = pro.kinds['calendar_soon']?.leadMin ?? 15
    const trimmed = leadDraft.trim()
    if (!trimmed) { setLeadDraft(String(cur)); return }
    const n = Math.min(10080, Math.max(1, Math.round(Number(trimmed))))
    if (!Number.isFinite(n)) { setLeadDraft(String(cur)); return }
    setLeadDraft(String(n))
    if (n !== cur) void patchPro({ kinds: { ...pro.kinds, calendar_soon: { ...pro.kinds['calendar_soon'], leadMin: n } } }, 'notif-lead')
  }

  const saveReplyTimeoutHours = async (hours: number) => {
    if (!pro) return
    const cur = clampAcceptanceReplyTimeoutHours(pro.acceptanceReplyTimeoutHours)
    const next = clampAcceptanceReplyTimeoutHours(hours, cur)
    setReplyTimeoutDraft(String(next))
    if (next === cur) return
    await patchPro({ acceptanceReplyTimeoutHours: next }, 'notif-reply-timeout')
  }

  const commitReplyTimeout = () => {
    if (!pro) return
    const cur = clampAcceptanceReplyTimeoutHours(pro.acceptanceReplyTimeoutHours)
    const trimmed = replyTimeoutDraft.trim()
    if (!trimmed) { setReplyTimeoutDraft(String(cur)); return }
    const raw = Number(trimmed)
    if (!Number.isFinite(raw)) { setReplyTimeoutDraft(String(cur)); return }
    void saveReplyTimeoutHours(raw)
  }

  const toEveryMinutes = (val: string, unit: 'min' | 'hour') => {
    const raw = Math.round(Number(val.trim()))
    const n = Number.isFinite(raw) && raw > 0 ? raw : 15
    return Math.min(10_080, Math.max(1, unit === 'hour' ? n * 60 : n))
  }

  const addRule = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!ruleName.trim()) return
    try {
      const condition = ruleKind === 'schedule'
        ? (ruleSchedMode === 'interval'
            ? { everyMinutes: toEveryMinutes(ruleIntervalVal, ruleIntervalUnit), repeat: 'interval' }
            : { time: ruleTime || '09:00', repeat: 'daily' })
        : { kinds: [ruleEvent] }
      await new HubClient({ hub: () => getHub() ?? null }).request('POST', '/api/v1/proactive/rules', {
        body: { name: ruleName.trim(), triggerKind: ruleKind, condition, action: { kind: ruleAction, ...(ruleText.trim() ? { text: ruleText.trim() } : {}) } },
      })
      setRuleName(''); setRuleText(''); setNewRuleOpen(false); loadRules(); toast(t('settings.notif.rules.added'), { tone: 'ok' })
    } catch { toast(t('settings.notif.rules.failed'), { tone: 'danger' }) }
  }

  const startEditRule = (r: ProactiveRule) => {
    setEditingRuleId(r.id)
    setEditRuleName(r.name)
    setEditRuleText(r.action?.text ?? '')
    const everyMin = typeof r.condition?.everyMinutes === 'number' ? r.condition.everyMinutes : undefined
    if (everyMin && everyMin > 0) {
      setEditRuleSchedMode('interval')
      if (everyMin >= 60 && everyMin % 60 === 0) {
        setEditRuleIntervalVal(String(everyMin / 60))
        setEditRuleIntervalUnit('hour')
      } else {
        setEditRuleIntervalVal(String(everyMin))
        setEditRuleIntervalUnit('min')
      }
    } else {
      setEditRuleSchedMode('daily')
      setEditRuleTime(typeof r.condition?.time === 'string' ? r.condition.time : '09:00')
    }
  }

  const saveEditRule = async (r: ProactiveRule) => {
    if (!editRuleName.trim()) return
    try {
      const condition = r.triggerKind === 'schedule'
        ? (editRuleSchedMode === 'interval'
            ? { everyMinutes: toEveryMinutes(editRuleIntervalVal, editRuleIntervalUnit), repeat: 'interval' }
            : { time: editRuleTime || '09:00', repeat: 'daily' })
        : r.condition
      await new HubClient({ hub: () => getHub() ?? null }).request('PATCH', `/api/v1/proactive/rules/${r.id}`, {
        body: {
          name: editRuleName.trim(),
          condition,
          action: { kind: r.action?.kind ?? 'wake', ...(editRuleText.trim() ? { text: editRuleText.trim() } : {}) },
        },
      })
      setEditingRuleId(null); loadRules(); toast(t('settings.notif.rules.updated'), { tone: 'ok' })
    } catch { toast(t('settings.notif.rules.failed'), { tone: 'danger' }) }
  }

  const toggleRule = async (r: ProactiveRule) => {
    try { await new HubClient({ hub: () => getHub() ?? null }).request('PATCH', `/api/v1/proactive/rules/${r.id}`, { body: { enabled: !r.enabled } }); loadRules() }
    catch { toast(t('settings.notif.rules.failed'), { tone: 'danger' }) }
  }

  const removeRule = async (r: ProactiveRule) => {
    const snapshot = {
      name: r.name,
      enabled: r.enabled,
      triggerKind: r.triggerKind,
      condition: r.condition,
      action: r.action,
    }
    try {
      await new HubClient({ hub: () => getHub() ?? null }).request('DELETE', `/api/v1/proactive/rules/${r.id}`)
      loadRules()
      toast(t('settings.notif.rules.deleted', { name: r.name }), {
        undo: () => {
          void (async () => {
            try {
              const client = new HubClient({ hub: () => getHub() ?? null })
              const created = await client.request<{ rule?: { id?: string } }>('POST', '/api/v1/proactive/rules', {
                body: {
                  name: snapshot.name,
                  triggerKind: snapshot.triggerKind,
                  condition: snapshot.condition,
                  ...(snapshot.action ? { action: snapshot.action } : {}),
                },
              })
              if (!snapshot.enabled && created?.rule?.id) {
                await client.request('PATCH', `/api/v1/proactive/rules/${created.rule.id}`, { body: { enabled: false } }).catch(() => undefined)
              }
              loadRules()
              toast(t('settings.notif.rules.restored', { name: snapshot.name }), { tone: 'ok' })
            } catch {
              toast(t('settings.notif.rules.failed'), { tone: 'danger' })
            }
          })()
        },
      })
    }
    catch { toast(t('settings.notif.rules.failed'), { tone: 'danger' }) }
  }

  const toggleWatcher = async (w: WatcherView) => {
    try { await new HubClient({ hub: () => getHub() ?? null }).request('PATCH', `/api/v1/watchers/${encodeURIComponent(w.id)}`, { body: { enabled: !w.enabled } }); loadWatchers() }
    catch { toast(t('settings.notif.watchers.failed'), { tone: 'danger' }) }
  }

  const removeWatcher = async (w: WatcherView) => {
    try { await new HubClient({ hub: () => getHub() ?? null }).request('DELETE', `/api/v1/watchers/${encodeURIComponent(w.id)}`); loadWatchers() }
    catch { toast(t('settings.notif.watchers.failed'), { tone: 'danger' }) }
  }

  const testRunWatcher = async (w: WatcherView) => {
    setWatcherRunningId(w.id)
    try {
      const res = await new HubClient({ hub: () => getHub() ?? null }).request<{ run: WatcherRunView }>('POST', `/api/v1/watchers/${encodeURIComponent(w.id)}/run`, { body: { dryRun: true } })
      toast(t('settings.notif.watchers.runDone', { outcome: t(`settings.notif.watchers.status.${res.run.outcome}`) }), { tone: res.run.outcome === 'error' || res.run.outcome === 'policy_blocked' ? 'danger' : 'ok' })
      loadWatchers()
      setExpandedWatcherId(w.id)
      loadWatcherRuns(w.id)
    } catch { toast(t('settings.notif.watchers.failed'), { tone: 'danger' }) }
    finally { setWatcherRunningId(null) }
  }

  const startEditWatcher = (w: WatcherView) => {
    setEditingWatcherId(w.id)
    setEditWatcherName(w.name)
    setEditWatcherEvery(String(w.everyMinutes))
    setEditWatcherCooldown(String(w.cooldownMinutes))
    setEditWatcherCap(String(w.maxWakesPerDay))
  }

  const saveEditWatcher = async (w: WatcherView) => {
    if (!editWatcherName.trim()) return
    try {
      await new HubClient({ hub: () => getHub() ?? null }).request('PATCH', `/api/v1/watchers/${encodeURIComponent(w.id)}`, {
        body: {
          name: editWatcherName.trim(),
          everyMinutes: Math.min(10_080, Math.max(1, Math.round(Number(editWatcherEvery) || w.everyMinutes))),
          cooldownMinutes: Math.min(10_080, Math.max(1, Math.round(Number(editWatcherCooldown) || w.cooldownMinutes))),
          maxWakesPerDay: Math.min(24, Math.max(1, Math.round(Number(editWatcherCap) || w.maxWakesPerDay))),
        },
      })
      setEditingWatcherId(null); loadWatchers(); toast(t('settings.notif.watchers.updated'), { tone: 'ok' })
    } catch { toast(t('settings.notif.watchers.failed'), { tone: 'danger' }) }
  }

  const retryWake = async (id: number, force = false) => {
    try {
      await new HubClient({ hub: () => getHub() ?? null }).request('POST', `/api/v1/chief/wakes/${id}/retry`, force ? { body: { force: true } } : undefined)
      toast(t('settings.notif.wake.retried'), { tone: 'ok' })
      loadWakes()
    }
    catch { toast(t('settings.notif.wake.retryFailed'), { tone: 'danger' }) }
  }

  const nativeShell = detectNativePushShell()
  const showIosGuide = !nativeShell && isIosSafariInstallRequired()
  const pushSupported = !nativeShell && isWebPushSupported()
  const currentPushSub = currentEndpointHash ? pushSubs.find((s) => s.endpointHash === currentEndpointHash) : undefined
  const pushEnabledHere = Boolean(currentPushSub?.enabled)
  const webPushUi = resolveWebPushUiState({
    nativeShell,
    showIosGuide,
    pushSupported,
    notifPerm,
    pushEnabledHere,
  })

  const toggleBrowserPush = async (next: boolean) => {
    if (pushBusy) return
    setPushBusy(true)
    try {
      if (next) {
        const res = await subscribeWebPush()
        setCurrentEndpointHash(res.endpointHash)
        setNotifPerm(typeof Notification !== 'undefined' ? Notification.permission : 'granted')
        toast(t('settings.notif.webPush.enabledOk'), { tone: 'ok' })
      } else {
        await unsubscribeWebPush().catch(() => undefined)
        if (currentPushSub) await deletePushSubscription(currentPushSub.id).catch(() => undefined)
        setCurrentEndpointHash('')
        toast(t('settings.notif.webPush.disabledOk'))
      }
      loadPushSubs()
    } catch (e) {
      const msg = e instanceof Error ? e.message : ''
      if (typeof Notification !== 'undefined') setNotifPerm(Notification.permission)
      toast(msg === 'E_PUSH_DENIED' ? t('settings.notif.webPush.deniedErr') : t('settings.notif.webPush.fail'), { tone: 'danger' })
    } finally {
      setPushBusy(false)
    }
  }

  const togglePushKind = (kind: PushEventKind, enabled: boolean) => {
    if (!currentPushSub) return
    const subId = currentPushSub.id
    const baseKinds = pushKindsDraftRef.current[subId] ?? currentPushSub.kinds
    const nextKinds = { ...baseKinds, [kind]: enabled }
    pushKindsDraftRef.current[subId] = nextKinds
    pushKindsInflightRef.current[subId] = (pushKindsInflightRef.current[subId] ?? 0) + 1
    setPushSubs((prev) => prev.map((s) => (s.id === subId ? { ...s, kinds: nextKinds } : s)))
    const run = pushKindsChainRef.current.then(async () => {
      const payloadKinds = pushKindsDraftRef.current[subId] ?? nextKinds
      try {
        const updated = await updatePushSubscription(subId, { kinds: payloadKinds })
        if ((pushKindsInflightRef.current[subId] ?? 0) <= 1) {
          pushKindsDraftRef.current[subId] = { ...updated.kinds }
          setPushSubs((prev) => prev.map((s) => (s.id === updated.id ? updated : s)))
        }
      } catch {
        toast(t('settings.notif.webPush.fail'), { tone: 'danger' })
        loadPushSubs()
      } finally {
        pushKindsInflightRef.current[subId] = Math.max(0, (pushKindsInflightRef.current[subId] ?? 1) - 1)
      }
    })
    pushKindsChainRef.current = run.catch(() => undefined)
  }

  const sendTestPush = async () => {
    if (pushTesting) return
    setPushTesting(true)
    setPushTestStatus(null)
    try {
      const r = await testWebPush(currentPushSub?.id)
      if (r.sent === 0 && r.failed === 0) {
        const msg = t('settings.notif.webPush.testNone')
        setPushTestStatus(msg)
        toast(msg)
      } else if (r.failed > 0) {
        const firstErr = r.results.find((x) => !x.ok)?.error || `HTTP ${r.results.find((x) => !x.ok)?.status ?? '?'}`
        const msg = t('settings.notif.webPush.testPartial', { sent: r.sent, failed: r.failed, err: firstErr })
        setPushTestStatus(msg)
        toast(msg, { tone: 'danger' })
      } else {
        const msg = t('settings.notif.webPush.testOk', { sent: r.sent })
        setPushTestStatus(msg)
        toast(msg, { tone: 'ok' })
      }
      loadPushSubs()
    } catch (e) {
      const err = e instanceof Error ? e.message : 'E_NETWORK'
      const msg = t('settings.notif.webPush.testFail', { err })
      setPushTestStatus(msg)
      toast(msg, { tone: 'danger' })
    } finally {
      setPushTesting(false)
    }
  }

  const removePushSub = async (sub: PushSubscriptionView) => {
    try {
      if (sub.endpointHash && sub.endpointHash === currentEndpointHash) {
        await unsubscribeWebPush().catch(() => undefined)
        setCurrentEndpointHash('')
      }
      await deletePushSubscription(sub.id)
      setPushSubs((prev) => prev.filter((x) => x.id !== sub.id))
      toast(t('settings.notif.webPush.removed'))
    } catch {
      toast(t('settings.notif.webPush.fail'), { tone: 'danger' })
    }
  }

  const kindStats = !wakes?.byKind ? '' : Object.entries(wakes.byKind).sort((a, b) => b[1].total - a[1].total).slice(0, 6).map(([k, c]) => `${wakeKindLabel(k)} ${c.total}`).join('  ')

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

      {live && (
        <div className="settings-subtabs">
          <Segmented<'general' | 'rules' | 'history'>
            label={t('settings.notif.tabs')}
            value={subTab}
            onChange={requestSubTab}
            options={[
              { value: 'general', label: t('settings.notif.tab.general') },
              { value: 'rules', label: t('settings.notif.tab.rules') },
              { value: 'history', label: t('settings.notif.tab.history') },
            ]}
          />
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

      {live && subTab === 'general' && pro && quiet && quietRange && (
        <Card className="settings-card" data-testid="quiet-hours-card">
          <SectionHeader
            title={t('settings.notif.quiet.title')}
            action={
              <div className="row gap-2" style={{ alignItems: 'center' }}>
                <Saved id="notif-quiet" />
                <Pill tone={quietRange.active ? 'ok' : undefined}>
                  {quietRange.active ? t('settings.notif.quiet.stateOn') : t('settings.notif.quiet.stateOff')}
                </Pill>
              </div>
            }
          />

          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-row-label">{t('settings.notif.quiet.enable')}</span>
            </div>
            <div className="settings-row-ctl">
              <Switch
                checked={quiet.enabled}
                onChange={(v) => void patchQuiet({ enabled: v })}
                label={t('settings.notif.quiet.enable')}
              />
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-row-label">{t('settings.notif.quiet.window')}</span>
              <span className="settings-hint">{quiet.timezone}</span>
            </div>
            <div className="settings-row-ctl">
              <div className="settings-time-range">
                <TimeField
                  id="pro-q-from"
                  disabled={!quiet.enabled}
                  ariaLabel={t('settings.notif.pro.quietFrom')}
                  sheetTitle={t('settings.notif.pro.quietFrom')}
                  value={quiet.start}
                  onChange={(v) => v && void patchQuiet({ start: v })}
                />
                <span className="muted" aria-hidden>–</span>
                <TimeField
                  id="pro-q-to"
                  disabled={!quiet.enabled}
                  ariaLabel={t('settings.notif.pro.quietTo')}
                  sheetTitle={t('settings.notif.pro.quietTo')}
                  value={quiet.end}
                  onChange={(v) => v && void patchQuiet({ end: v })}
                />
              </div>
            </div>
          </div>

          <Advanced title={t('settings.notif.quiet.moreFold')}>
            <div className="stack gap-2">
              {quiet.timezone !== localTz && (
                <div className="settings-row">
                  <div className="settings-row-text">
                    <span className="settings-hint">
                      {quietRange.kind === 'cross_midnight'
                        ? t('settings.notif.quiet.windowCross', { start: quiet.start, end: quiet.end, tz: quiet.timezone })
                        : quietRange.kind === 'same_day'
                          ? t('settings.notif.quiet.windowSameDay', { start: quiet.start, end: quiet.end, tz: quiet.timezone })
                          : quietRange.kind === 'equal'
                            ? t('settings.notif.quiet.windowEqual', { tz: quiet.timezone })
                            : t('settings.notif.quiet.windowOff', { tz: quiet.timezone })}
                    </span>
                  </div>
                  <div className="settings-row-ctl">
                    <Button size="sm" variant="ghost" onClick={() => void patchQuiet({ timezone: localTz })}>
                      {t('settings.notif.quiet.useLocalTz', { tz: localTz })}
                    </Button>
                  </div>
                </div>
              )}

              <div className="settings-row">
                <div className="settings-row-text">
                  <span className="settings-row-label">{t('settings.notif.quiet.onEnd')}</span>
                </div>
                <div className="settings-row-ctl">
                  <Segmented<QuietEndAction>
                    value={quiet.onEnd}
                    label={t('settings.notif.quiet.onEnd')}
                    options={[
                      { value: 'digest', label: t('settings.notif.quiet.onEnd.digest') },
                      { value: 'drop', label: t('settings.notif.quiet.onEnd.drop') },
                    ]}
                    onChange={(v) => void patchQuiet({ onEnd: v })}
                  />
                </div>
              </div>

              <div className="stack gap-2" data-testid="quiet-hours-categories">
                {QUIET_CATEGORIES.map((cat) => {
                  const silenced = quiet.categories[cat]
                  return (
                    <div key={cat} className="settings-row" data-testid={`quiet-cat-${cat}`}>
                      <div className="settings-row-text">
                        <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                          <span className="settings-row-label">{t(`settings.notif.quiet.cat.${cat}`)}</span>
                          <Pill tone={silenced ? 'warn' : 'ok'}>
                            {silenced ? t('settings.notif.quiet.badge.silenced') : t('settings.notif.quiet.badge.bypass')}
                          </Pill>
                        </span>
                      </div>
                      <div className="settings-row-ctl">
                        <Switch
                          checked={silenced}
                          onChange={(v) => void patchQuiet({ categories: { [cat]: v } })}
                          label={t(`settings.notif.quiet.cat.${cat}`)}
                        />
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          </Advanced>
        </Card>
      )}

      {live && subTab === 'general' && pro && (
        <Card className="settings-card">
          <SectionHeader title={t('settings.notif.pro.title')} />
          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-row-label">{t('settings.notif.pro.enable')}<Saved id="notif-pro-enable" /></span>
            </div>
            <div className="settings-row-ctl">
              <Switch checked={pro.enabled} onChange={(v) => void patchPro({ enabled: v }, 'notif-pro-enable')} label={t('settings.notif.pro.enable')} />
            </div>
          </div>

          <Advanced title={t('settings.notif.pro.thresholdsFold')}>
            <div className="stack gap-1">
              <div className="settings-row">
                <div className="settings-row-text">
                  <span className="settings-row-label">{t('settings.notif.pro.max')}<Saved id="notif-max" /></span>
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
                    onCompositionStart={(e) => numInputImeRef.current.onCompositionStart(e.target)}
                    onCompositionEnd={() => numInputImeRef.current.onCompositionEnd()}
                    onBlur={() => { numInputImeRef.current.reset(); commitMaxWakes() }}
                    onKeyDown={(e) => { if (e.key === 'Enter' && !numInputImeRef.current.shouldIgnore(e) && !isImeEvent(e)) { e.preventDefault(); commitMaxWakes(); (e.target as HTMLInputElement).blur() } }}
                  />
                </div>
              </div>

              <div className="settings-row">
                <div className="settings-row-text">
                  <span className="settings-row-label">{t('settings.notif.pro.lead')}<Saved id="notif-lead" /></span>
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
                    onCompositionStart={(e) => numInputImeRef.current.onCompositionStart(e.target)}
                    onCompositionEnd={() => numInputImeRef.current.onCompositionEnd()}
                    onBlur={() => { numInputImeRef.current.reset(); commitLeadMin() }}
                    onKeyDown={(e) => { if (e.key === 'Enter' && !numInputImeRef.current.shouldIgnore(e) && !isImeEvent(e)) { e.preventDefault(); commitLeadMin(); (e.target as HTMLInputElement).blur() } }}
                  />
                </div>
              </div>

              <div className="settings-row" data-testid="acceptance-reply-timeout-row">
                <div className="settings-row-text">
                  <span className="settings-row-label">{t('settings.notif.pro.replyTimeout')}<Saved id="notif-reply-timeout" /></span>
                  <span className="settings-hint">{t('settings.notif.pro.replyTimeoutHint')}</span>
                </div>
                <div className="settings-row-ctl">
                  <div className="row gap-2 wrap" style={{ alignItems: 'center', justifyContent: 'flex-end' }}>
                    {([1, 2, 4, 8, 12, 24] as const).map((h) => {
                      const active = clampAcceptanceReplyTimeoutHours(pro.acceptanceReplyTimeoutHours) === h
                      return (
                        <Button
                          key={h}
                          size="sm"
                          variant={active ? 'primary' : 'ghost'}
                          data-testid={`reply-timeout-preset-${h}`}
                          aria-pressed={active}
                          onClick={() => void saveReplyTimeoutHours(h)}
                        >
                          {t('settings.notif.pro.replyTimeoutUnit', { n: h })}
                        </Button>
                      )
                    })}
                    <input
                      id="pro-reply-timeout"
                      data-testid="pro-acceptance-timeout"
                      className="input num settings-num-input"
                      type="number"
                      min={ACCEPTANCE_REPLY_TIMEOUT_MIN_HOURS}
                      max={ACCEPTANCE_REPLY_TIMEOUT_MAX_HOURS}
                      aria-label={t('settings.notif.pro.replyTimeout')}
                      value={replyTimeoutDraft}
                      onChange={(e) => setReplyTimeoutDraft(e.target.value)}
                      onCompositionStart={(e) => numInputImeRef.current.onCompositionStart(e.target)}
                      onCompositionEnd={() => numInputImeRef.current.onCompositionEnd()}
                      onBlur={() => { numInputImeRef.current.reset(); commitReplyTimeout() }}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !numInputImeRef.current.shouldIgnore(e) && !isImeEvent(e)) { e.preventDefault(); commitReplyTimeout(); (e.target as HTMLInputElement).blur() } }}
                    />
                  </div>
                </div>
              </div>
            </div>
          </Advanced>
        </Card>
      )}

      {live && subTab === 'rules' && pro && (
        <Card className="settings-card">
          <SectionHeader title={t('settings.notif.tab.rules')} />
          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-row-label">{t('settings.notif.pro.morning')}<Saved id="notif-brief-morning" /></span>
            </div>
            <div className="settings-row-ctl">
              <div className="settings-brief-ctl">
                <Switch
                  checked={pro.briefs?.morning?.enabled !== false}
                  onChange={(v) => void patchPro({ briefs: { ...(pro.briefs ?? {}), morning: { ...(pro.briefs?.morning ?? {}), enabled: v, time: pro.briefs?.morning?.time ?? '08:30' } } }, 'notif-brief-morning')}
                  label={t('settings.notif.pro.morning')}
                />
                <TimeField
                  id="pro-morning"
                  disabled={pro.briefs?.morning?.enabled === false}
                  value={pro.briefs?.morning?.time ?? '08:30'}
                  ariaLabel={t('settings.notif.pro.morning')}
                  sheetTitle={t('settings.notif.pro.morning')}
                  onChange={(v) => v && void patchPro({ briefs: { ...(pro.briefs ?? {}), morning: { ...(pro.briefs?.morning ?? {}), enabled: true, time: v } } }, 'notif-brief-morning')}
                />
              </div>
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-row-label">{t('settings.notif.pro.weekly')}<Saved id="notif-brief-weekly" /></span>
            </div>
            <div className="settings-row-ctl">
              <div className="settings-brief-ctl">
                <Switch
                  checked={pro.briefs?.weekly?.enabled !== false}
                  onChange={(v) => void patchPro({ briefs: { ...(pro.briefs ?? {}), weekly: { ...(pro.briefs?.weekly ?? {}), enabled: v, weekday: pro.briefs?.weekly?.weekday ?? 0, time: pro.briefs?.weekly?.time ?? '20:00' } } }, 'notif-brief-weekly')}
                  label={t('settings.notif.pro.weekly')}
                />
                <SelectField
                  variant="compact"
                  className="settings-weekday-select"
                  disabled={pro.briefs?.weekly?.enabled === false}
                  value={String(pro.briefs?.weekly?.weekday ?? 0)}
                  ariaLabel={t('settings.notif.pro.weekday')}
                  sheetTitle={t('settings.notif.pro.weekday')}
                  options={[0, 1, 2, 3, 4, 5, 6].map((d) => ({ value: String(d), label: t(`settings.notif.pro.weekday.${d}`) }))}
                  onChange={(v) => void patchPro({ briefs: { ...(pro.briefs ?? {}), weekly: { ...(pro.briefs?.weekly ?? {}), enabled: true, weekday: Number(v) } } }, 'notif-brief-weekly')}
                />
                <TimeField
                  id="pro-weekly"
                  disabled={pro.briefs?.weekly?.enabled === false}
                  value={pro.briefs?.weekly?.time ?? '20:00'}
                  ariaLabel={t('settings.notif.pro.weekly')}
                  sheetTitle={t('settings.notif.pro.weekly')}
                  onChange={(v) => v && void patchPro({ briefs: { ...(pro.briefs ?? {}), weekly: { ...(pro.briefs?.weekly ?? {}), enabled: true, time: v } } }, 'notif-brief-weekly')}
                />
              </div>
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-row-label">{t('settings.notif.pro.monthly')}<Saved id="notif-brief-monthly" /></span>
            </div>
            <div className="settings-row-ctl">
              <div className="settings-brief-ctl">
                <Switch
                  checked={pro.briefs?.monthly?.enabled !== false}
                  onChange={(v) => void patchPro({ briefs: { ...(pro.briefs ?? {}), monthly: { ...(pro.briefs?.monthly ?? {}), enabled: v, dayOfMonth: pro.briefs?.monthly?.dayOfMonth ?? 'last', time: pro.briefs?.monthly?.time ?? '20:30' } } }, 'notif-brief-monthly')}
                  label={t('settings.notif.pro.monthly')}
                />
                <SelectField
                  variant="compact"
                  className="settings-weekday-select"
                  disabled={pro.briefs?.monthly?.enabled === false}
                  value={String(pro.briefs?.monthly?.dayOfMonth ?? 'last')}
                  ariaLabel={t('settings.notif.pro.monthDay')}
                  sheetTitle={t('settings.notif.pro.monthDay')}
                  options={[
                    { value: 'last', label: t('settings.notif.pro.monthLast') },
                    ...Array.from({ length: 28 }, (_, i) => i + 1).map((d) => ({ value: String(d), label: t('settings.notif.pro.monthDayNum', { d }) })),
                  ]}
                  onChange={(v) => {
                    const val = v === 'last' ? 'last' : Number(v)
                    void patchPro({ briefs: { ...(pro.briefs ?? {}), monthly: { ...(pro.briefs?.monthly ?? {}), enabled: true, dayOfMonth: val } } }, 'notif-brief-monthly')
                  }}
                />
                <TimeField
                  id="pro-monthly"
                  disabled={pro.briefs?.monthly?.enabled === false}
                  value={pro.briefs?.monthly?.time ?? '20:30'}
                  ariaLabel={t('settings.notif.pro.monthly')}
                  sheetTitle={t('settings.notif.pro.monthly')}
                  onChange={(v) => v && void patchPro({ briefs: { ...(pro.briefs ?? {}), monthly: { ...(pro.briefs?.monthly ?? {}), enabled: true, time: v } } }, 'notif-brief-monthly')}
                />
              </div>
            </div>
          </div>

        </Card>
      )}

      {live && subTab === 'rules' && (
        <>
        <Card className="settings-card">
          <SectionHeader
            title={t('settings.notif.rules.title')}
            action={
              <Button
                size="sm"
                variant={newRuleOpen ? 'ghost' : 'secondary'}
                icon={Plus}
                onClick={() => setNewRuleOpen((v) => !v)}
              >
                {t('settings.notif.rules.newBtn')}
              </Button>
            }
          />
          {rules.length === 0 && !newRuleOpen ? <p className="settings-hint">{t('settings.notif.rules.empty')}</p> : (
            <ul className="settings-rule-list">
              {rules.map((r) => (
                <li key={r.id} className="settings-rule-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                  <div className="row gap-2" style={{ alignItems: 'center' }}>
                    <div className="grow stack gap-1">
                      <strong>{r.name}</strong>
                      <span className="settings-hint">{formatRuleSummary(r)}</span>
                      {r.action?.text && <span className="settings-hint">{r.action.text}</span>}
                    </div>
                    {r.triggerKind === 'schedule' && (
                      <Button size="sm" variant="ghost" icon={Pencil} aria-label={t('settings.notif.rules.edit')} onClick={() => editingRuleId === r.id ? setEditingRuleId(null) : startEditRule(r)} />
                    )}
                    <Switch checked={r.enabled} onChange={() => void toggleRule(r)} label={r.name} />
                    <Button size="sm" variant="ghost" icon={Trash2} aria-label={t('common.delete')} onClick={() => setPendingDelete({ kind: 'rule', rule: r })} />
                  </div>
                  {editingRuleId === r.id && (
                    <div className="settings-panel stack gap-2" style={{ marginTop: 8 }}>
                      <input className="input" value={editRuleName} onChange={(e) => setEditRuleName(e.target.value)} placeholder={t('settings.notif.rules.name')} />
                      <div className="settings-rule-controls">
                        <SelectField
                          value={editRuleSchedMode}
                          ariaLabel={t('settings.notif.rules.schedMode')}
                          sheetTitle={t('settings.notif.rules.schedMode')}
                          options={[
                            { value: 'daily', label: t('settings.notif.rules.schedMode.daily') },
                            { value: 'interval', label: t('settings.notif.rules.schedMode.interval') },
                          ]}
                          onChange={(v) => setEditRuleSchedMode(v as 'daily' | 'interval')}
                        />
                        {editRuleSchedMode === 'daily' ? (
                          <TimeField value={editRuleTime} ariaLabel={t('settings.daily.time')} sheetTitle={t('settings.daily.time')} onChange={(v) => v && setEditRuleTime(v)} />
                        ) : (
                          <>
                            <input className="input" type="number" min={1} max={10080} style={{ width: 84 }} aria-label={t('settings.notif.rules.intervalValue')} value={editRuleIntervalVal} onChange={(e) => setEditRuleIntervalVal(e.target.value)} />
                            <SelectField
                              value={editRuleIntervalUnit}
                              ariaLabel={t('settings.notif.rules.schedMode.interval')}
                              sheetTitle={t('settings.notif.rules.schedMode.interval')}
                              options={[
                                { value: 'min', label: t('settings.notif.rules.unit.min') },
                                { value: 'hour', label: t('settings.notif.rules.unit.hour') },
                              ]}
                              onChange={(v) => setEditRuleIntervalUnit(v as 'min' | 'hour')}
                            />
                          </>
                        )}
                      </div>
                      <div className="row gap-2 wrap">
                        <input className="input grow" value={editRuleText} onChange={(e) => setEditRuleText(e.target.value)} placeholder={t('settings.notif.rules.text')} />
                        <Button size="sm" variant="primary" onClick={() => void saveEditRule(r)}>{t('common.save')}</Button>
                        <Button size="sm" variant="ghost" onClick={() => setEditingRuleId(null)}>{t('common.cancel')}</Button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {newRuleOpen && (
          <form className="settings-panel stack gap-2" onSubmit={(e) => void addRule(e)}>
            <input className="input" placeholder={t('settings.notif.rules.name')} value={ruleName} onChange={(e) => setRuleName(e.target.value)} />
            <div className="settings-rule-controls">
              <SelectField
                value={ruleKind}
                ariaLabel={t('settings.notif.rules.kind')}
                sheetTitle={t('settings.notif.rules.kind')}
                options={[
                  { value: 'schedule', label: t('settings.notif.rules.kind.schedule') },
                  { value: 'event', label: t('settings.notif.rules.kind.event') },
                ]}
                onChange={(v) => setRuleKind(v as typeof ruleKind)}
              />
              {ruleKind === 'schedule' && (
                <>
                  <SelectField
                    value={ruleSchedMode}
                    ariaLabel={t('settings.notif.rules.schedMode')}
                    sheetTitle={t('settings.notif.rules.schedMode')}
                    options={[
                      { value: 'daily', label: t('settings.notif.rules.schedMode.daily') },
                      { value: 'interval', label: t('settings.notif.rules.schedMode.interval') },
                    ]}
                    onChange={(v) => setRuleSchedMode(v as 'daily' | 'interval')}
                  />
                  {ruleSchedMode === 'daily' ? (
                    <TimeField
                      value={ruleTime}
                      ariaLabel={t('settings.daily.time')}
                      sheetTitle={t('settings.daily.time')}
                      onChange={(v) => v && setRuleTime(v)}
                    />
                  ) : (
                    <>
                      <input
                        className="input"
                        type="number"
                        min={1}
                        max={10080}
                        style={{ width: 84 }}
                        aria-label={t('settings.notif.rules.intervalValue')}
                        value={ruleIntervalVal}
                        onChange={(e) => setRuleIntervalVal(e.target.value)}
                      />
                      <SelectField
                        value={ruleIntervalUnit}
                        ariaLabel={t('settings.notif.rules.schedMode.interval')}
                        sheetTitle={t('settings.notif.rules.schedMode.interval')}
                        options={[
                          { value: 'min', label: t('settings.notif.rules.unit.min') },
                          { value: 'hour', label: t('settings.notif.rules.unit.hour') },
                        ]}
                        onChange={(v) => setRuleIntervalUnit(v as 'min' | 'hour')}
                      />
                    </>
                  )}
                </>
              )}
              {ruleKind === 'event' && (
                <SelectField
                  value={ruleEvent}
                  ariaLabel={t('settings.notif.rules.kind.event')}
                  sheetTitle={t('settings.notif.rules.kind.event')}
                  options={EVENT_KINDS.map((k) => ({ value: k, label: eventLabel(k) }))}
                  onChange={setRuleEvent}
                />
              )}
              <SelectField
                value={ruleAction}
                ariaLabel={t('settings.notif.rules.action')}
                sheetTitle={t('settings.notif.rules.action')}
                options={[
                  { value: 'wake', label: t('settings.notif.rules.action.wake') },
                  { value: 'ignore', label: t('settings.notif.rules.action.ignore') },
                ]}
                onChange={(v) => setRuleAction(v as typeof ruleAction)}
              />
            </div>
            <div className="row gap-2 wrap">
              <input className="input grow" placeholder={t('settings.notif.rules.text')} value={ruleText} onChange={(e) => setRuleText(e.target.value)} />
              <Button type="button" size="sm" variant="ghost" onClick={() => setNewRuleOpen(false)}>{t('common.cancel')}</Button>
              <Button type="submit" size="sm" variant="primary" disabled={!ruleName.trim()}>{t('settings.notif.rules.add')}</Button>
            </div>
          </form>
          )}
        </Card>

        <Card className="settings-card">
          <SectionHeader title={t('settings.notif.watchers.title')} sub={t('settings.notif.watchers.sub')} />
          {watchers.length === 0 ? <p className="settings-hint">{t('settings.notif.watchers.empty')}</p> : (
            <ul className="settings-rule-list">
              {watchers.map((w) => {
                const runs = watcherRuns[w.id] ?? []
                const expanded = expandedWatcherId === w.id
                return (
                  <li key={w.id} className="settings-rule-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                    <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                      <div className="grow stack gap-1">
                        <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                          <strong>{w.name}</strong>
                          <Pill tone={watcherStatusTone(w.lastStatus)}>{t(`settings.notif.watchers.status.${w.lastStatus}`)}</Pill>
                          {w.consecutiveFailures > 0 && (
                            <Pill tone="danger">{t('settings.notif.watchers.failures', { n: w.consecutiveFailures })}</Pill>
                          )}
                        </div>
                        <span className="settings-hint">
                          {t('settings.notif.watchers.meta', { min: w.everyMinutes, cool: w.cooldownMinutes, cap: w.maxWakesPerDay })}
                          {w.lastCheckedAt ? `  ${relTime(new Date(w.lastCheckedAt).toISOString(), lang)}` : ''}
                        </span>
                        {w.lastError ? <span className="settings-hint" style={{ color: 'var(--danger)' }}>{w.lastError}</span>
                          : w.lastSummary ? <span className="settings-hint">{w.lastSummary}</span> : null}
                      </div>
                      {w.evaluatorKind !== 'trigger_only' && (
                        <Button size="sm" variant="ghost" icon={Play} disabled={watcherRunningId === w.id} onClick={() => void testRunWatcher(w)}>
                          {t('settings.notif.watchers.testRun')}
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" onClick={() => {
                        if (expanded) setExpandedWatcherId(null)
                        else { setExpandedWatcherId(w.id); loadWatcherRuns(w.id) }
                      }}>
                        {t('settings.notif.watchers.runs')}
                      </Button>
                      <Button size="sm" variant="ghost" icon={Pencil} aria-label={t('settings.notif.rules.edit')} onClick={() => editingWatcherId === w.id ? setEditingWatcherId(null) : startEditWatcher(w)} />
                      <Switch checked={w.enabled} onChange={() => void toggleWatcher(w)} label={w.name} />
                      <Button size="sm" variant="ghost" icon={Trash2} aria-label={t('common.delete')} onClick={() => setPendingDelete({ kind: 'watcher', watcher: w })} />
                    </div>
                    {editingWatcherId === w.id && (
                      <div className="settings-panel stack gap-2" style={{ marginTop: 8 }}>
                        <input className="input" value={editWatcherName} onChange={(e) => setEditWatcherName(e.target.value)} placeholder={t('settings.notif.rules.name')} />
                        <div className="row gap-2 wrap">
                          <label className="stack gap-1">
                            <span className="settings-hint">{t('settings.notif.rules.intervalValue')} ({t('settings.notif.rules.unit.min')})</span>
                            <input className="input" type="number" min={1} max={10080} style={{ width: 92 }} value={editWatcherEvery} onChange={(e) => setEditWatcherEvery(e.target.value)} />
                          </label>
                          <label className="stack gap-1">
                            <span className="settings-hint">{t('settings.notif.watchers.cooldown')}</span>
                            <input className="input" type="number" min={1} max={10080} style={{ width: 92 }} value={editWatcherCooldown} onChange={(e) => setEditWatcherCooldown(e.target.value)} />
                          </label>
                          <label className="stack gap-1">
                            <span className="settings-hint">{t('settings.notif.watchers.dailyCap')}</span>
                            <input className="input" type="number" min={1} max={24} style={{ width: 92 }} value={editWatcherCap} onChange={(e) => setEditWatcherCap(e.target.value)} />
                          </label>
                        </div>
                        <div className="row gap-2">
                          <Button size="sm" variant="primary" onClick={() => void saveEditWatcher(w)}>{t('common.save')}</Button>
                          <Button size="sm" variant="ghost" onClick={() => setEditingWatcherId(null)}>{t('common.cancel')}</Button>
                        </div>
                      </div>
                    )}
                    {expanded && (
                      <div className="settings-panel stack gap-1" style={{ marginTop: 8 }}>
                        {runs.length === 0 ? <span className="settings-hint">{t('settings.notif.watchers.runsEmpty')}</span> : runs.map((run) => (
                          <div key={run.id} className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                            <Pill tone={watcherStatusTone(run.outcome)}>{t(`settings.notif.watchers.status.${run.outcome}`)}</Pill>
                            <span className="settings-hint">{relTime(new Date(run.createdAt).toISOString(), lang)}</span>
                            <span className="grow settings-hint">{run.errorMessage || run.summary || run.triggerSource}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </Card>
        </>
      )}

      {live && subTab === 'history' && wakes !== null && (
        <Card className="settings-card">
          <Advanced title={t('settings.notif.wake.title')}>
            <div className="stack gap-3">
              <p className="settings-hint">{t('settings.notif.wake.statusLine', { p: wakes.byStatus.pending, d: wakes.byStatus.delivered, a: wakes.byStatus.acked, f: wakes.byStatus.failed })}</p>
              {kindStats !== '' && <p className="settings-hint">{t('settings.notif.wake.byKind', { list: kindStats })}</p>}
              {wakes.recent.length === 0 ? <p className="settings-hint">{t('settings.notif.wake.empty')}</p> : (
                <ul className="settings-home-blocks">
                  {wakes.recent.slice(0, 8).map((w) => {
                    const nowMs = Date.now()
                    const isExpiredPending = w.status === 'pending' && typeof w.expiresAt === 'number' && w.expiresAt <= nowMs
                    const isDeferredPending = w.status === 'pending' && !isExpiredPending && typeof w.availableAt === 'number' && w.availableAt > nowMs + 60_000
                    const canRetry = w.status === 'failed' || w.status === 'dropped' || isExpiredPending || isDeferredPending
                    return (
                    <li key={w.id} className="settings-home-block">
                      <div className="grow stack gap-1">
                        <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                          <Pill tone={isExpiredPending ? 'danger' : wakeTone(w.status)}>{t(`settings.notif.wake.status.${isExpiredPending ? 'dropped' : w.status}`)}</Pill>
                          <strong>{wakeKindLabel(w.kind)}</strong>
                          {w.attempts > 1 && <span className="muted">{t('settings.notif.wake.attempts', { n: w.attempts })}</span>}
                          <span className="muted">{relTime(new Date(w.createdAt).toISOString(), lang)}</span>
                        </span>
                        {w.lastError !== null && <span className="settings-hint clamp-1" title={w.lastError}>{w.lastError}</span>}
                      </div>
                      {canRetry && <Button size="sm" variant="ghost" onClick={() => void retryWake(w.id, isDeferredPending)}>{t('settings.notif.wake.retry')}</Button>}
                    </li>
                    )
                  })}
                </ul>
              )}
            </div>
          </Advanced>
        </Card>
      )}

      {live && subTab === 'general' && (
        <Card className="settings-card" data-testid="web-push-card">
          <SectionHeader
            title={t('settings.notif.webPush.title')}
            action={
              <Pill tone={webPushUi.pillTone}>
                {t(webPushUi.pillKey)}
              </Pill>
            }
          />
          {showIosGuide && (
            <div className="settings-panel stack gap-2">
              <div className="row gap-3" style={{ alignItems: 'flex-start' }}>
                <span className="tile tile-info" aria-hidden><Smartphone size={18} strokeWidth={1.75} /></span>
                <div className="grow stack gap-1">
                  <h3>{t('settings.notif.ios.title')}</h3>
                  <p className="muted">{t('settings.notif.ios.body')}</p>
                </div>
              </div>
              <ol className="settings-steps">
                {[1, 2, 3].map((n) => <li key={n}><span className="settings-step-n" aria-hidden>{n}</span><span>{t(`settings.notif.ios.step${n}`)}</span></li>)}
              </ol>
            </div>
          )}
          {webPushUi.canUseWebPush && (
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label">{t('settings.notif.webPush.enable')}</span>
              </div>
              <div className="settings-row-ctl">
                <Switch
                  checked={pushEnabledHere}
                  onChange={(v) => {
                    const check = canToggleBrowserPush({ next: v, busy: pushBusy, notifPerm })
                    if (!check.allowed) {
                      if (check.reason === 'denied') toast(t('settings.notif.webPush.deniedErr'), { tone: 'danger' })
                      return
                    }
                    void toggleBrowserPush(v)
                  }}
                  label={t('settings.notif.webPush.enable')}
                />
              </div>
            </div>
          )}
          {(webPushUi.canUseWebPush || pushSubs.length > 0) && (
            <Advanced title={t('settings.notif.webPush.moreFold')}>
              <div className="stack gap-3">
                {webPushUi.canUseWebPush && currentPushSub && pushEnabledHere && (
                  <div className="stack gap-2">
                    <span className="settings-hint">{t('settings.notif.webPush.kindsTitle')}</span>
                    {PUSH_EVENT_KINDS.map((k) => (
                      <div key={k} className="settings-row">
                        <div className="settings-row-text">
                          <span className="settings-row-label">{t(`settings.notif.webPush.kind.${k}`)}</span>
                        </div>
                        <div className="settings-row-ctl">
                          <Switch
                            checked={currentPushSub.kinds[k] !== false}
                            onChange={(v) => void togglePushKind(k, v)}
                            label={t(`settings.notif.webPush.kind.${k}`)}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {webPushUi.canUseWebPush && (
                  <div className="settings-action-row">
                    <div className="stack gap-1">
                      <span className="settings-row-label">{t('settings.notif.webPush.test')}</span>
                      {pushTestStatus !== null && <span className="settings-hint" role="status">{pushTestStatus}</span>}
                    </div>
                    <Button size="sm" icon={BellRing} disabled={pushTesting || pushBusy} onClick={() => void sendTestPush()}>
                      {pushTesting ? t('settings.notif.webPush.testing') : t('settings.notif.webPush.test')}
                    </Button>
                  </div>
                )}
                {pushSubs.length > 0 && (
                  <div className="stack gap-2">
                    <span className="settings-hint">{t('settings.notif.webPush.devices', { n: pushSubs.length })}</span>
                    <ul className="settings-rule-list">
                      {pushSubs.map((sub) => {
                        const isThis = Boolean(currentEndpointHash && sub.endpointHash === currentEndpointHash)
                        return (
                          <li key={sub.id} className="settings-rule-row">
                            <div className="grow stack gap-1">
                              <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                                <strong>{sub.label || sub.endpointOrigin || sub.id}</strong>
                                {isThis && <Pill tone="accent">{t('settings.notif.webPush.thisBrowser')}</Pill>}
                              </span>
                              <span className="settings-hint">
                                {sub.lastError
                                  ? t('settings.notif.webPush.lastErr', { err: sub.lastError })
                                  : sub.lastPushedAt
                                    ? t('settings.notif.webPush.lastPush', { time: relTime(new Date(sub.lastPushedAt).toISOString(), lang) })
                                    : sub.endpointOrigin}
                              </span>
                            </div>
                            <Button
                              size="sm"
                              variant="ghost"
                              icon={Trash2}
                              aria-label={t('settings.notif.webPush.remove')}
                              onClick={() => setPendingDelete({ kind: 'pushSub', sub })}
                            />
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                )}
              </div>
            </Advanced>
          )}
        </Card>
      )}

      {(!live || subTab === 'history') && (
        <Card className="settings-card">
          <Advanced title={t('settings.notif.levelsFold')}>
            <div className="stack gap-3">
              <p className="settings-hint">{t('settings.notif.levels.sub')}</p>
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
            </div>
          </Advanced>
        </Card>
      )}

      {(!live || subTab === 'history') && (
        <Card className="settings-card">
        <div className="settings-action-row">
          <div className="stack gap-1">
            <span className="settings-row-label">{t('settings.notif.test')}</span>
            <span className="settings-hint">{t('settings.notif.test.hint')}</span>
          </div>
          <Button icon={BellRing} onClick={async () => {
            pushLocalReminder({
              category: 'reminder',
              title: t('settings.notif.test'),
              body: t('settings.notif.test.body'),
              target: { page: 'settings', param: 'notifications' },
            })
            const ok = await notifyNow('AnywhereAI', t('settings.notif.test.body'))
            toast(t(ok ? 'settings.notif.test.toast' : 'settings.notif.test.denied'), ok ? { tone: 'ok' } : {})
          }}>{t('settings.notif.test')}</Button>
        </div>
        {!live && showIosGuide && (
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
      )}
      <ConfirmDialog
        open={pendingDelete !== null}
        danger
        title={
          pendingDelete?.kind === 'rule'
            ? t('settings.notif.rules.deleteTitle', { name: pendingDelete.rule.name })
            : pendingDelete?.kind === 'watcher'
              ? t('settings.notif.watchers.deleteTitle', { name: pendingDelete.watcher.name })
              : pendingDelete?.kind === 'pushSub'
                ? t('settings.notif.webPush.removeTitle', { name: pendingDelete.sub.label || pendingDelete.sub.endpointOrigin || pendingDelete.sub.id })
                : ''
        }
        body={
          pendingDelete?.kind === 'rule'
            ? t('settings.notif.rules.deleteBody')
            : pendingDelete?.kind === 'watcher'
              ? t('settings.notif.watchers.deleteBody')
              : pendingDelete?.kind === 'pushSub'
                ? t('settings.notif.webPush.removeBody')
                : ''
        }
        confirmLabel={pendingDelete?.kind === 'pushSub' ? t('settings.notif.webPush.remove') : t('common.delete')}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => {
          const target = pendingDelete
          setPendingDelete(null)
          if (!target) return
          if (target.kind === 'rule') void removeRule(target.rule)
          else if (target.kind === 'watcher') void removeWatcher(target.watcher)
          else void removePushSub(target.sub)
        }}
      />
      <ConfirmDialog
        open={pendingSubTab !== null}
        title={t('settings.unsaved.title')}
        body={t('settings.unsaved.body')}
        confirmLabel={t('settings.unsaved.discard')}
        cancelLabel={t('settings.unsaved.stay')}
        onClose={() => setPendingSubTab(null)}
        onConfirm={() => {
          const next = pendingSubTab
          setPendingSubTab(null)
          setEditingRuleId(null)
          setEditingWatcherId(null)
          setRuleName('')
          setRuleText('')
          if (next) setSubTab(next)
        }}
      />
    </div>
  )
}
