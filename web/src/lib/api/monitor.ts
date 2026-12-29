/**
 * The monitor (监控员) descriptor: status + recent activity for the Sources screen.
 * It is intentionally NOT part of the chat surface — the monitor has no conversation with the user;
 * the chat page filters its agent id out of the agent list.
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { ApiError, isApiError } from './client'
import { clientStream } from './clientStream'
import { hubClient } from './index'
import { useHub } from './hub'
import { usePluginEnabled } from '../../kernel/uiRegistry'

export interface MonitorWindow {
  id: string
  sourceId: string
  sourceName?: string
  subjectLabel?: string
  eventCount: number
  state: 'closed' | 'processing' | 'done' | 'skipped' | 'failed'
  closedAt: number
  closedReason: string
}
export interface MonitorCandidate { id: string; kind: 'doc_patch' | 'todo' | 'task'; title: string; status: string; createdAt: number }
export interface MonitorData {
  mode: 'worker' | 'bot'
  agentId: string | null
  name: string
  enabled: boolean
  configured: boolean
  model: string
  bot: {
    botId?: string
    agentId?: string
    deviceId: string
    deviceName: string
    online: boolean
    state: string
    executionMode?: 'server' | 'local'
    executorKind?: 'dsh-builtin' | 'local-cli' | 'acp' | 'external-mcp'
    executorEngine?: 'dsh' | 'claude' | 'codex' | 'antigravity' | 'external' | 'other'
    followChiefConfig?: boolean
    inheritedFromChief?: boolean
    model?: string
    effort?: string | null
    sessionId?: string
  } | null
  queue: { pendingWindows: number; processingWindows: number }
  lastProcessedAt?: number
  lastError?: string
  /** `windows` = windows finished today; absent on hubs that do not expose per-window worker sessions yet. */
  today: { candidates: Record<string, number>; tokens: number; windows?: number }
  /** Per-window worker sessions: `active` = windows currently being processed in their own session. Optional until the hub ships it. */
  workerSessions?: { active?: number }
  recentWindows: MonitorWindow[]
  recentCandidates: MonitorCandidate[]
}

export const MONITOR_POLL_MS = 30_000

/** 'bot' status tone: online/offline matters; worker mode has no bot (always "built-in"). */
export function monitorTone(m: MonitorData | null): 'online' | 'offline' | 'builtin' | 'disabled' {
  if (m === null) return 'builtin'
  if (!m.enabled) return 'disabled'
  if (!m.configured) return 'offline'
  if (m.mode === 'bot') return m.bot?.online === true ? 'online' : 'offline'
  return 'builtin'
}

/** Total candidates produced today (all kinds). */
export function monitorTodayCandidates(m: MonitorData | null): number {
  if (m === null) return 0
  return Object.values(m.today.candidates).reduce((n, v) => n + v, 0)
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const optionalNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export function parseMonitor(raw: unknown): MonitorData {
  if (typeof raw !== 'object' || raw === null) throw new ApiError('E_VALIDATION', 'malformed monitor response')
  const r = raw as Record<string, unknown>
  const mode = r['mode'] === 'bot' ? 'bot' : 'worker'
  const botRaw = r['bot']
  const bot: MonitorData['bot'] = typeof botRaw === 'object' && botRaw !== null
    ? (() => {
        const b = botRaw as Record<string, unknown>
        const executionMode: 'server' | 'local' | undefined =
          b['executionMode'] === 'server' || b['executionMode'] === 'local' ? b['executionMode'] : undefined
        const executorKind: 'dsh-builtin' | 'local-cli' | 'acp' | 'external-mcp' | undefined =
          b['executorKind'] === 'dsh-builtin' || b['executorKind'] === 'local-cli' || b['executorKind'] === 'acp' || b['executorKind'] === 'external-mcp'
            ? b['executorKind']
            : undefined
        return {
          ...(typeof b['botId'] === 'string' ? { botId: b['botId'] } : {}),
          ...(typeof b['agentId'] === 'string' ? { agentId: b['agentId'] } : {}),
          deviceId: String(b['deviceId'] ?? ''), deviceName: String(b['deviceName'] ?? ''), online: b['online'] === true, state: String(b['state'] ?? 'idle'),
          ...(executionMode !== undefined ? { executionMode } : {}),
          ...(executorKind !== undefined ? { executorKind } : {}),
          ...(typeof b['executorEngine'] === 'string' ? { executorEngine: b['executorEngine'] as 'dsh' | 'claude' | 'codex' | 'antigravity' | 'external' | 'other' } : {}),
          ...(typeof b['followChiefConfig'] === 'boolean' ? { followChiefConfig: b['followChiefConfig'] } : {}),
          ...(typeof b['inheritedFromChief'] === 'boolean' ? { inheritedFromChief: b['inheritedFromChief'] } : {}),
          ...(typeof b['model'] === 'string' ? { model: b['model'] } : {}),
          ...(typeof b['effort'] === 'string' || b['effort'] === null ? { effort: b['effort'] as string | null } : {}),
          ...(typeof b['sessionId'] === 'string' ? { sessionId: b['sessionId'] } : {}),
        }
      })()
    : null
  const queue = typeof r['queue'] === 'object' && r['queue'] !== null ? (r['queue'] as Record<string, unknown>) : {}
  const today = typeof r['today'] === 'object' && r['today'] !== null ? (r['today'] as Record<string, unknown>) : {}
  const cand = typeof today['candidates'] === 'object' && today['candidates'] !== null ? (today['candidates'] as Record<string, unknown>) : {}
  // Optional (hub may not expose worker sessions yet): keep the key absent instead of guessing 0, so the card can show "—".
  const todayWindows = optionalNum(today['windows'])
  const workerSessionsRaw = typeof r['workerSessions'] === 'object' && r['workerSessions'] !== null ? (r['workerSessions'] as Record<string, unknown>) : null
  const workerSessions = workerSessionsRaw === null ? undefined : { active: optionalNum(workerSessionsRaw['active']) ?? 0 }
  const recentWindows = Array.isArray(r['recentWindows']) ? r['recentWindows'].flatMap((w): MonitorWindow[] => {
    if (typeof w !== 'object' || w === null) return []
    const o = w as Record<string, unknown>
    if (typeof o['id'] !== 'string') return []
    return [{
      id: o['id'], sourceId: String(o['sourceId'] ?? ''), ...(typeof o['sourceName'] === 'string' ? { sourceName: o['sourceName'] } : {}),
      ...(typeof o['subjectLabel'] === 'string' ? { subjectLabel: o['subjectLabel'] } : {}),
      eventCount: num(o['eventCount']), state: (typeof o['state'] === 'string' ? o['state'] : 'closed') as MonitorWindow['state'],
      closedAt: num(o['closedAt']), closedReason: String(o['closedReason'] ?? ''),
    }]
  }) : []
  const recentCandidates = Array.isArray(r['recentCandidates']) ? r['recentCandidates'].flatMap((c): MonitorCandidate[] => {
    if (typeof c !== 'object' || c === null) return []
    const o = c as Record<string, unknown>
    if (typeof o['id'] !== 'string' || typeof o['kind'] !== 'string') return []
    return [{ id: o['id'], kind: o['kind'] as MonitorCandidate['kind'], title: String(o['title'] ?? ''), status: String(o['status'] ?? ''), createdAt: num(o['createdAt']) }]
  }) : []
  return {
    mode, agentId: typeof r['agentId'] === 'string' ? r['agentId'] : null, name: String(r['name'] ?? 'Monitor'),
    enabled: r['enabled'] !== false, configured: r['configured'] === true, model: String(r['model'] ?? ''), bot,
    queue: { pendingWindows: num(queue['pendingWindows']), processingWindows: num(queue['processingWindows']) },
    ...(typeof r['lastProcessedAt'] === 'number' ? { lastProcessedAt: r['lastProcessedAt'] } : {}),
    ...(typeof r['lastError'] === 'string' ? { lastError: r['lastError'] } : {}),
    today: {
      candidates: Object.fromEntries(Object.entries(cand).map(([k, v]) => [k, num(v)])), tokens: num(today['tokens']),
      ...(todayWindows !== undefined ? { windows: todayWindows } : {}),
    },
    ...(workerSessions !== undefined ? { workerSessions } : {}),
    recentWindows, recentCandidates,
  }
}

export async function getMonitor(reqOpts?: { retries?: number; priority?: 'high' | 'normal' | 'background' }): Promise<MonitorData> {
  return parseMonitor(await hubClient.get<unknown>('/api/v1/monitor', reqOpts))
}

export interface LiveMonitor { data: MonitorData | null; loading: boolean; error: ApiError | null; refresh(): Promise<void> }

interface MonitorSnapshot { data: MonitorData | null; loading: boolean; error: ApiError | null; key: string }
const EMPTY_MONITOR: MonitorSnapshot = { data: null, loading: false, error: null, key: '' }

/** Shared singleton store so all mounted `useMonitor()` callers share ONE poll loop & in-flight request. */
class SharedMonitorStore {
  private snap: MonitorSnapshot = EMPTY_MONITOR
  private readonly subs = new Set<() => void>()
  private refs = 0
  private key = ''
  private teardown: (() => void) | null = null
  private inflight: Promise<void> | null = null
  private lastAt = 0

  getSnapshot = (): MonitorSnapshot => this.snap
  subscribe = (fn: () => void): (() => void) => { this.subs.add(fn); return () => { this.subs.delete(fn) } }
  private set(next: MonitorSnapshot): void { this.snap = next; for (const fn of [...this.subs]) fn() }

  acquire(key: string): () => void {
    this.refs++
    if (this.key !== key) { this.stop(); this.key = key; this.start() }
    else if (this.teardown === null) this.start()
    return () => { this.refs--; if (this.refs <= 0) { this.refs = 0; this.stop(); this.key = '' } }
  }

  private start(): void {
    this.set({ data: null, loading: true, error: null, key: this.key })
    void this.load({ silent: false })
    const stream = clientStream()
    const id = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (stream.state === 'offline' || stream.isRestDegraded) return
      void this.load({ silent: true, background: true })
    }, MONITOR_POLL_MS)
    const onVisible = () => {
      if (document.visibilityState !== 'hidden' && Date.now() - this.lastAt > MONITOR_POLL_MS) {
        if (stream.state !== 'offline' && !stream.isRestDegraded) {
          void this.load({ silent: true, background: true })
        }
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    let prevState = stream.state
    const offState = stream.onState((st) => {
      if (st === 'live' && prevState !== 'live' && stream.shouldReconcileRest()) {
        void this.load({ silent: true, background: true })
      }
      prevState = st
    })
    this.teardown = () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
      offState()
    }
  }

  private stop(): void {
    this.teardown?.(); this.teardown = null
    this.inflight = null
    this.lastAt = 0
    if (this.snap !== EMPTY_MONITOR) this.set(EMPTY_MONITOR)
  }

  load = async (opts: { silent?: boolean; background?: boolean } = {}): Promise<void> => {
    if (this.key === '') return
    if (this.inflight) return this.inflight
    const key = this.key
    if (!opts.silent && !this.snap.data && !this.snap.loading) {
      this.set({ ...this.snap, loading: true })
    }
    const run = (async () => {
      try {
        const next = await getMonitor(opts.background ? { retries: 0, priority: 'background' } : undefined)
        if (this.key !== key) return
        this.lastAt = Date.now()
        this.set({ data: next, loading: false, error: null, key })
      } catch (e) {
        if (this.key !== key) return
        const err = isApiError(e) ? e : new ApiError('E_NETWORK', 'hub unreachable')
        if (err.code === 'E_ABORTED') {
          if (this.snap.loading) this.set({ ...this.snap, loading: false })
        } else if (err.code === 'E_PLUGIN_DISABLED') {
          this.set({ data: null, loading: false, error: null, key })
        } else {
          this.set({ ...this.snap, loading: false, error: err, key })
        }
      }
    })()
    this.inflight = run
    try { await run } finally {
      if (this.inflight === run) this.inflight = null
    }
  }
}

const monitorStore = new SharedMonitorStore()

/** Monitor status for the Sources screen (30 s shared poll while a hub is configured). */
export function useMonitor(): LiveMonitor {
  const hub = useHub()
  const sourcesEnabled = usePluginEnabled('anywhere.sources')
  const key = hub && sourcesEnabled ? `${hub.url}\u0000${hub.token}` : ''
  useEffect(() => (key ? monitorStore.acquire(key) : undefined), [key])
  const snap = useSyncExternalStore(monitorStore.subscribe, monitorStore.getSnapshot)
  const refresh = useCallback(() => monitorStore.load({ silent: false }), [])
  if (!key || snap.key !== key) {
    return { data: null, loading: Boolean(key), error: null, refresh }
  }
  return { data: snap.data, loading: snap.loading, error: snap.error, refresh }
}
