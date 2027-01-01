/**
 * Whole-shell event stream: ONE SSE mux per browser tab carries every session's committed events/meta/queue.
 *
 * Why: the hub lives far away (single HTTPS RTT ≈150–250 ms, fresh TLS ≈400 ms). A per-session stream meant every
 * switch paid snapshot → (maybe history) → stream-ticket → SSE subscribe, so the UI sat on "connecting" for 1–1.5 s.
 * With one mux the switch is a local operation: the session cache (features/live/sessionStore.ts) paints instantly and
 * this stream keeps it current. Mirrors DSH's single `$events` mux + client store design (deepseek-harness,
 * packages/client/connection, packages/client/store; MIT) — see NOTICE.
 *
 * Protocol notes (server: `GET /api/v1/client/events`, client token via `Authorization`, no ticket):
 *  - Frames are protocol `StreamMsg`s: `event` / `meta` / `queue` / `reset` / `snapshot_required` / `device_presence` / `inbox_changed` / `closing`.
 *  - Reconnect sends `Last-Event-ID` (backed by Postgres replay on Core) and falls back to snapshot realignment on `reset` / `snapshot_required`.
 *  - The session id is inside the frame (`event.sessionId`, `meta.session.id`, `queue.sessionId`).
 *  - Backlog overflow closes the connection (`closing: slow_consumer`); we just reconnect.
 *  - One bad consumer cannot block the hub: this client keeps a bounded parse cost.
 */
import { getHub, onHubChange, stableHubKey, type HubConfig } from './hub'
import { hubClient } from './index'
import { ApiError, AUTH_CODES, backoffMs, isApiError, type TransportFailureInfo } from './client'
import { openFetchSse, type SseSource } from './stream'
import { loadProtocol, type Protocol, type StreamMsg } from './protocol'
import { onNativeAppState, onNativeNetworkChange, onSystemResume } from '../native'
import { createSleepClock, type SleepClock } from './streamClock'
import { triggerTransportReset } from './transportReset'

const CURSOR_STORAGE_PREFIX = 'aa.sse-cursor.v1:'
const VALID_CURSOR_RE = /^(0|[1-9][0-9]{0,15})$/
/** Coalesce high-frequency SSE frame cursor writes to localStorage (flushed immediately on pause/stop/pagehide). */
const CURSOR_PERSIST_MS = 1_500
/** Keep the SSE mux alive briefly after backgrounding so quick app switches (<15s) don't drop live updates, then release the socket to save battery. */
const BACKGROUND_PAUSE_GRACE_MS = 15_000
/** Silent reconnect window: drops that recover within this window never flash badges or disturb the UI. */
export const SILENT_RECONNECT_MS = 8_000
/** Minimum consecutive failures AND elapsed disconnect time before escalating to user-facing `offline`. */
export const OFFLINE_AFTER_ATTEMPTS = 6
export const OFFLINE_MIN_DURATION_MS = 25_000

/** Derive the UI-facing connection state: hides short (<8s) background reconnects so brief blips feel like subtle latency. */
export function deriveDisplayConnState(
  state: ClientStreamState,
  disconnectedSince: number | null,
  now = Date.now(),
): ClientStreamState {
  if (state === 'reconnecting' && disconnectedSince !== null && now - disconnectedSince < SILENT_RECONNECT_MS) {
    return 'live'
  }
  return state
}

function readPersistedCursor(hub: HubConfig | null): string | null {
  if (!hub || typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(CURSOR_STORAGE_PREFIX + stableHubKey(hub))?.trim() ?? ''
    return VALID_CURSOR_RE.test(raw) ? raw : null
  } catch { return null }
}

function writePersistedCursor(hub: HubConfig | null, cursor: string | null): void {
  if (!hub || typeof localStorage === 'undefined') return
  try {
    const key = CURSOR_STORAGE_PREFIX + stableHubKey(hub)
    if (cursor && VALID_CURSOR_RE.test(cursor)) localStorage.setItem(key, cursor)
    else localStorage.removeItem(key)
  } catch { /* quota / private mode */ }
}

export type ClientStreamState = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'offline' | 'auth'

export interface ClientFrame { sessionId: string; msg: StreamMsg }
export interface ClientStreamInfo { attempt: number; error?: ApiError; liveAt?: number }

export type DevicePresenceFrame = {
  type: 'device_presence'
  deviceId: string
  online: boolean
  reason?: string
}

export type McpChangedAction = 'created' | 'updated' | 'deleted' | 'tested' | 'auth_changed' | 'binding_changed'
export type McpChangedEvent = {
  type: 'mcp_changed'
  serverId?: string
  agentId?: string
  action?: McpChangedAction
  at?: number
}

export type ProjectStreamEventType = 'project_created' | 'project_updated' | 'project_archived' | 'project_deleted' | 'project_status_updated'
export type ProjectStreamEvent = {
  type: ProjectStreamEventType
  projectId: string
  statusSummary?: string
  at?: number
}

export type AgentPreferencesUpdatedEvent = {
  type: 'agent_preferences_updated'
  deviceId: string
  agentId: string
  at?: number
}

export type BotStreamEvent =
  | {
      type: 'bot_registry_updated'
      botId: string
      executionMode?: 'server' | 'local'
      executorKind?: 'dsh-builtin' | 'local-cli' | 'acp' | 'external-mcp' | 'custom'
      executorEngine?: 'dsh' | 'claude' | 'codex' | 'antigravity' | 'external' | 'other'
      capabilityStatus?: string
      action?: string
      at?: number
    }
  | {
      type: 'bot_circuit_breaker'
      botId: string
      open: boolean
      code?: string
      reason?: string
      receiptId?: string
      missingTools?: string[]
      missingMemoryTools?: string[]
      mcpServerErrors?: string[]
      at?: number
    }

export type WorkspaceAllocationProgressEvent = {
  type: 'workspace_allocation_progress'
  allocationId: string
  sessionId?: string
  projectId?: string | null
  deviceId: string
  status: 'preparing' | 'ready' | 'failed' | 'releasing' | 'released'
  worktreePath?: string
  branchName?: string
  errorCode?: string
  at?: number
}

export type PluginsChangedEvent = {
  type: 'plugins_changed'
  pluginId?: string
  action?: 'installed' | 'enabled' | 'disabled' | 'uninstalled'
  at?: number
}

type FrameListener = (frame: ClientFrame) => void
type StateListener = (state: ClientStreamState, info: ClientStreamInfo) => void
type PresenceListener = (frame: DevicePresenceFrame) => void
type McpChangedListener = (ev: McpChangedEvent) => void
type ProjectListener = (ev: ProjectStreamEvent) => void
type AgentPreferencesListener = (ev: AgentPreferencesUpdatedEvent) => void
type BotStreamListener = (ev: BotStreamEvent) => void
type WorkspaceAllocationProgressListener = (ev: WorkspaceAllocationProgressEvent) => void
type PluginsChangedListener = (ev: PluginsChangedEvent) => void
export type ResetListener = (seq?: number) => void

const FRAME_TYPES = [
  'event',
  'meta',
  'queue',
  'session_deleted',
  'reset',
  'snapshot_required',
  'device_presence',
  'inbox_changed',
  'mcp_changed',
  'project_created',
  'project_updated',
  'project_archived',
  'project_deleted',
  'project_status_updated',
  'agent_preferences_updated',
  'bot_registry_updated',
  'bot_circuit_breaker',
  'workspace_allocation_progress',
  'plugins_changed',
  'closing',
] as const
const CONNECT_TIMEOUT_MS = 12_000
/** Hub sends `: ka` every 12-15s; 45s of complete silence on an allegedly live mux means a half-open socket. */
const STALL_MS = 45_000
/** Active end-to-end SSE probe threshold: after ~1.8 missed server keepalives, actively verify the socket instead of waiting passively for STALL_MS. */
const IDLE_PROBE_MS = 22_000
/** Short decisive deadline (Orca-style 4-8s window) for wake, foreground return, network handoff, and silence probes. */
const DECISIVE_PROBE_TIMEOUT_MS = 5_000
const NETWORK_SWITCH_PROBE_TIMEOUT_MS = 4_500
/** Skip wake probes when live SSE bytes arrived within this recent window (unless OS sleep gap was detected). */
const WAKE_RECENT_ACTIVITY_MS = 3_000
/** Fallback watchdog tightening on older hubs without `/probe` after OS sleep or interface handoff (1x 12s keepalive + 3s margin). */
const FALLBACK_POST_WAKE_DEADLINE_MS = 15_000
const SLEEP_GAP_THRESHOLD_MS = 1_000
const MAX_BACKOFF_MS = 6_000
const RESUME_STALE_MS = 35_000
const NET_SWITCH_STALE_MS = 12_000
const NET_UNKNOWN_STALE_MS = 25_000
const BROWSER_OFFLINE_RETRY_MS = 8_000
const RESUME_INFLIGHT_COALESCE_MS = 500
const NET_INFLIGHT_COALESCE_MS = 500

const REST_FAIL_WINDOW_MS = 25_000
const REST_HEALTH_PROBE_TIMEOUT_MS = 3_500
const REST_AUTO_RECOVER_COOLDOWN_MS = 10_000
export type ClientStreamHealthFn = (signal: AbortSignal, timeoutMs: number) => Promise<boolean>

export type ClientStreamProbeFn = (
  input: { streamId: string; nonce: string },
  opts: { timeoutMs: number; signal: AbortSignal },
) => Promise<{ delivered: boolean }>

const HOT_DELTA_KINDS = new Set(['text_delta', 'tool_call_input_delta', 'tool_call_progress'])

function fastParseHotDelta(raw: unknown): StreamMsg | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as { type?: unknown; event?: unknown }
  if (r.type !== 'event' || typeof r.event !== 'object' || r.event === null) return null
  const e = r.event as Record<string, unknown>
  if (
    typeof e.kind !== 'string'
    || !HOT_DELTA_KINDS.has(e.kind)
    || typeof e.sessionId !== 'string'
    || !e.sessionId
    || typeof e.seq !== 'number'
    || !Number.isFinite(e.seq)
    || typeof e.receivedAt !== 'number'
    || !Array.isArray(e.agentPath)
  ) return null
  if (
    e.coalescedFromSeq !== undefined
    && (typeof e.coalescedFromSeq !== 'number' || !Number.isInteger(e.coalescedFromSeq) || e.coalescedFromSeq < 0 || e.coalescedFromSeq > e.seq)
  ) return null
  if (e.kind === 'text_delta' && typeof e.text !== 'string') return null
  if (e.kind === 'tool_call_input_delta' && (typeof e.callId !== 'string' || typeof e.delta !== 'string')) return null
  if (e.kind === 'tool_call_progress' && typeof e.callId !== 'string') return null
  return raw as StreamMsg
}

/** Session id of a mux frame (the per-session stream used to imply it; the mux must carry it in the payload). */
export function sessionIdOf(m: StreamMsg): string | undefined {
  switch (m.type) {
    case 'event': return m.event.sessionId
    case 'meta': return m.session.id
    case 'queue': return m.queue.sessionId
    case 'session_deleted': return m.sessionId
    case 'reset': return m.sessionId
    default: return undefined
  }
}

export interface ReconnectResult {
  ok: boolean
  state: ClientStreamState
  error?: ApiError
}

export class ClientEventStream {
  state: ClientStreamState = 'idle'
  /** Last time the hub accepted the mux (drives "last connected hh:mm"). */
  liveAt: number | null = null
  /** Last time any bytes/heartbeats/frames arrived on the active mux (drives stall watchdogs). */
  lastActivityAt: number | null = null
  /** Timestamp when the current disconnect/reconnect episode started (null while live or idle). */
  disconnectedSince: number | null = null
  /** Silent reconnect window exposed on the instance so callers/stubs don't need extra named imports. */
  readonly silentReconnectMs = SILENT_RECONNECT_MS
  /** Duration (ms) of the most recently recovered disconnect episode (0 on cold start). */
  lastDisconnectDurationMs = 0
  /** Frames dropped because they did not parse / validate (diagnostics only). */
  invalid = 0

  private readonly frames = new Set<FrameListener>()
  private readonly states = new Set<StateListener>()
  private readonly presenceListeners = new Set<PresenceListener>()
  private readonly inboxListeners = new Set<() => void>()
  private readonly mcpListeners = new Set<McpChangedListener>()
  private readonly projectListeners = new Set<ProjectListener>()
  private readonly agentPrefListeners = new Set<AgentPreferencesListener>()
  private readonly botListeners = new Set<BotStreamListener>()
  private readonly workspaceAllocationListeners = new Set<WorkspaceAllocationProgressListener>()
  private readonly pluginListeners = new Set<PluginsChangedListener>()
  private readonly resetListeners = new Set<ResetListener>()
  private readonly waiters: (() => void)[] = []
  private readonly openSse: typeof openFetchSse
  private readonly probeStream: ClientStreamProbeFn
  private readonly checkHealth: ClientStreamHealthFn
  private readonly connectTimeoutMs: number
  private readonly staleTimeoutMs: number
  private readonly idleProbeMs: number
  private readonly decisiveProbeTimeoutMs: number
  private readonly offlineAfterAttempts: number
  private readonly offlineMinDurationMs: number
  private readonly sleepClock: SleepClock
  private proto: Protocol | null = null
  private protoPromise: Promise<Protocol> | null = null
  private source: SseSource | null = null
  private streamId: string | null = null
  private probeUnsupported = false
  private connectCtl: AbortController | null = null
  private probeCtl: AbortController | null = null
  private probeTimer: ReturnType<typeof setTimeout> | null = null
  private probeSeq = 0
  private activeProbeNonce: string | null = null
  private activeProbeStartedAt = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private watchdog: ReturnType<typeof setTimeout> | null = null
  private attempt = 0
  private everLive = false
  private stopped = true
  private paused = false
  private epoch = 0
  private hub: HubConfig | null = null
  private lastEventId: string | null = null
  private persistedEventId: string | null = null
  private cursorPersistTimer: ReturnType<typeof setTimeout> | null = null
  private connectStartedAt = 0
  private connectUsedCursor = false
  private resetInCurrentSession = false
  private lastConnType: string | undefined
  private authHaltedAt = 0
  private forceReconcileNextLive = false
  private osOffline = false
  private visibleDisconnectPinned = false
  private restDegraded = false
  private restFailWindow: Array<{ at: number; path: string }> = []
  private restProbeCtl: AbortController | null = null
  private lastAutoRecoverAt = 0
  private reconnectWaiters = new Map<number, Array<(res: ReconnectResult) => void>>()

  constructor(opts?: {
    openSse?: typeof openFetchSse
    probeStream?: ClientStreamProbeFn
    checkHealth?: ClientStreamHealthFn
    connectTimeoutMs?: number
    staleTimeoutMs?: number
    idleProbeMs?: number
    decisiveProbeTimeoutMs?: number
    offlineAfterAttempts?: number
    offlineMinDurationMs?: number
    sleepClock?: SleepClock
  }) {
    this.openSse = opts?.openSse ?? openFetchSse
    this.probeStream = opts?.probeStream ?? ((input, probeOpts) =>
      hubClient.post<{ delivered?: boolean }>('/api/v1/client/events/probe', input, {
        timeoutMs: probeOpts.timeoutMs,
        signal: probeOpts.signal,
      }).then((r) => ({ delivered: r?.delivered === true }))
    )
    this.checkHealth = opts?.checkHealth ?? ((signal, timeoutMs) =>
      hubClient.health(signal, timeoutMs).catch(() => false)
    )
    this.connectTimeoutMs = opts?.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
    this.staleTimeoutMs = opts?.staleTimeoutMs ?? STALL_MS
    this.idleProbeMs = opts?.idleProbeMs ?? IDLE_PROBE_MS
    this.decisiveProbeTimeoutMs = opts?.decisiveProbeTimeoutMs ?? DECISIVE_PROBE_TIMEOUT_MS
    this.offlineAfterAttempts = opts?.offlineAfterAttempts ?? OFFLINE_AFTER_ATTEMPTS
    this.offlineMinDurationMs = opts?.offlineMinDurationMs ?? OFFLINE_MIN_DURATION_MS
    this.sleepClock = opts?.sleepClock ?? createSleepClock()
    const conn = typeof navigator !== 'undefined'
      ? (navigator as Navigator & { connection?: { type?: string } }).connection
      : undefined
    if (typeof conn?.type === 'string' && conn.type) this.lastConnType = conn.type
  }

  /** Current replay cursor (`Last-Event-ID`). */
  get cursor(): string | null { return this.lastEventId }

  /** True when the current/latest connection replayed from a valid `?after=<cursor>` without hitting a `reset` gap. */
  get lastConnectUsedCursor(): boolean { return this.connectUsedCursor && !this.resetInCurrentSession }

  /** True when REST transport health failed even though SSE may have appeared open; pauses background pollers until verified healthy. */
  get isRestDegraded(): boolean { return this.restDegraded }

  /** UI-facing connection state that absorbs short (<8s) background reconnects as `'live'`. */
  get displayState(): ClientStreamState {
    if (this.restDegraded && this.state === 'live') return 'reconnecting'
    if (this.visibleDisconnectPinned && this.state === 'reconnecting') return 'reconnecting'
    return deriveDisplayConnState(this.state, this.disconnectedSince)
  }

  /**
   * True when REST caches should run a full reconciliation after reconnecting to `live`.
   * Returns `false` when the hub replayed all missed frames via `?after=<cursor>` across a short (<60s) disconnect,
   * unless a manual reconnect explicitly requested full reconciliation.
   */
  shouldReconcileRest(maxSilentDisconnectMs = 60_000): boolean {
    if (this.forceReconcileNextLive) return true
    if (this.lastConnectUsedCursor && this.lastDisconnectDurationMs < maxSilentDisconnectMs) return false
    return true
  }

  /** Flush any pending throttled cursor write to localStorage immediately (used on pause/stop/close/pagehide). */
  flushPersistedCursor(): void {
    if (this.cursorPersistTimer !== null) {
      clearTimeout(this.cursorPersistTimer)
      this.cursorPersistTimer = null
    }
    if (!this.hub || this.lastEventId === this.persistedEventId) return
    this.persistedEventId = this.lastEventId
    writePersistedCursor(this.hub, this.lastEventId)
  }

  private setCursor(next: string | null, immediate = false): void {
    const clean = next && VALID_CURSOR_RE.test(next) ? next : null
    if (this.lastEventId === clean) return
    this.lastEventId = clean
    if (immediate || clean === null) {
      this.flushPersistedCursor()
      return
    }
    if (this.cursorPersistTimer !== null) return
    this.cursorPersistTimer = setTimeout(() => {
      this.cursorPersistTimer = null
      this.flushPersistedCursor()
    }, CURSOR_PERSIST_MS)
    ;(this.cursorPersistTimer as unknown as { unref?: () => void }).unref?.()
  }

  /* ---------------- lifecycle ---------------- */

  start(): void {
    if (!this.stopped && !this.paused) return
    this.stopped = false
    this.paused = false
    void this.connect()
  }

  stop(): void {
    this.flushPersistedCursor()
    this.stopped = true
    this.epoch++
    this.clearTimer()
    this.clearWatchdog()
    this.clearProbe()
    this.clearRestProbe()
    this.closeSource()
    this.sleepClock.reset()
    this.lastEventId = null
    this.persistedEventId = null
    this.disconnectedSince = null
    this.lastDisconnectDurationMs = 0
    this.forceReconcileNextLive = false
    this.osOffline = false
    this.visibleDisconnectPinned = false
    this.restDegraded = false
    this.restFailWindow = []
    this.resolveReconnectWaiters(this.epoch, { ok: false, state: 'idle' })
    this.setState('idle')
  }

  /** Record transition into background/hidden state so CPU sleep gaps are measured accurately on foreground return. */
  noteBackground(): void {
    this.sleepClock.markBackground()
  }

  /** Page hidden: drop the socket (no wakeups while the tab sleeps) but remember to resume. */
  pause(): void {
    if (this.stopped) return
    this.sleepClock.markBackground()
    this.flushPersistedCursor()
    this.paused = true
    this.epoch++
    this.clearTimer()
    this.clearWatchdog()
    this.clearProbe()
    this.clearRestProbe()
    this.closeSource()
    this.forceReconcileNextLive = false
    this.resolveReconnectWaiters(this.epoch, { ok: false, state: this.state })
  }

  /** Page visible again or OS woke from sleep: reset backoff, reconnect immediately if down, or run a decisive short probe if live. */
  resume(opts?: { fromSystemWake?: boolean }): void {
    if (this.stopped) {
      if (this.state === 'auth' && getHub() && Date.now() - this.authHaltedAt >= 30_000) {
        this.authHaltedAt = Date.now()
        this.kick()
      }
      return
    }
    // Sample wall-clock jump BEFORE consumeForegroundSleepGapMs() updates `lastSample`, so sleep jumps
    // on visible tabs (where backgroundSince was never set) are never zeroed out.
    const wallJumpMs = this.sleepClock.sampleWallJumpMs()
    const fgGapMs = this.sleepClock.consumeForegroundSleepGapMs()
    const sleepGapMs = Math.max(wallJumpMs, fgGapMs)
    const wokeFromSleep = opts?.fromSystemWake === true || sleepGapMs >= SLEEP_GAP_THRESHOLD_MS
    if (this.paused) {
      this.paused = false
      this.attempt = 0
      void this.connect()
      return
    }
    // visibilitychange + window.focus + Capacitor appStateChange fire together in a <100ms burst on mobile resume;
    // coalesce into the already in-flight handshake unless a real OS sleep invalidated the pre-sleep attempt.
    const inFlight = !wokeFromSleep
      && this.timer === null
      && (this.state === 'connecting' || this.state === 'reconnecting')
      && Date.now() - this.connectStartedAt < RESUME_INFLIGHT_COALESCE_MS
    if (inFlight) return
    if (this.state !== 'live') {
      this.kick()
      return
    }
    const quietMs = Date.now() - (this.lastActivityAt ?? 0)
    if (quietMs > RESUME_STALE_MS) {
      this.kick()
      return
    }
    if (wokeFromSleep || quietMs >= WAKE_RECENT_ACTIVITY_MS) {
      this.probeNow('resume', this.decisiveProbeTimeoutMs, wokeFromSleep)
    }
  }

  /** Credentials changed (settings save / logout): rebuild with the new hub, forget the old generation. */
  restart(): void {
    this.flushPersistedCursor()
    this.epoch++
    this.closeSource()
    this.clearTimer()
    this.clearWatchdog()
    this.clearProbe()
    this.clearRestProbe()
    this.probeUnsupported = false
    this.sleepClock.reset()
    this.attempt = 0
    this.everLive = false
    this.lastEventId = null
    this.persistedEventId = null
    this.disconnectedSince = null
    this.lastDisconnectDurationMs = 0
    this.forceReconcileNextLive = false
    this.osOffline = false
    this.visibleDisconnectPinned = false
    this.restDegraded = false
    this.restFailWindow = []
    this.lastAutoRecoverAt = 0
    this.resolveReconnectWaiters(this.epoch, { ok: false, state: 'idle' })
    this.hub = getHub()
    if (!this.hub) { this.stopped = true; this.setState('idle'); return }
    this.stopped = false
    this.paused = false
    void this.connect()
  }

  /** Reconnect now (user pressed "retry", network is back, or a snapshot realignment asked for it). */
  kick(): void {
    if (this.stopped) { this.start(); return }
    this.paused = false
    this.attempt = 0
    this.clearTimer()
    this.clearWatchdog()
    this.clearProbe()
    void this.connect()
  }

  /**
   * Explicit user-triggered or forced reconnect: aborts any hung/half-open connection immediately,
   * clears paused/stopped state, resets backoff, forces post-reconnect REST & session reconciliation,
   * and resolves with the actual handshake result so UI controls can show real progress & outcomes.
   */
  reconnectNow(opts?: { timeoutMs?: number }): Promise<ReconnectResult> {
    if (!getHub()) {
      return Promise.resolve({ ok: false, state: 'idle' })
    }
    const wasNotLive = this.state !== 'live'
    this.stopped = false
    this.paused = false
    this.probeUnsupported = false
    this.attempt = 0
    this.forceReconcileNextLive = true
    if (wasNotLive) this.visibleDisconnectPinned = true
    this.clearTimer()
    this.clearWatchdog()
    this.clearProbe()
    this.clearRestProbe()
    const targetEpoch = this.epoch + 1
    const defaultTimeoutMs = this.connectTimeoutMs + 1_000 + (this.restDegraded ? REST_HEALTH_PROBE_TIMEOUT_MS : 0)
    const timeoutMs = Math.max(500, opts?.timeoutMs ?? defaultTimeoutMs)
    const resultPromise = new Promise<ReconnectResult>((resolve) => {
      let settled = false
      const finish = (res: ReconnectResult): void => {
        if (settled) return
        settled = true
        clearTimeout(guard)
        const bucket = this.reconnectWaiters.get(targetEpoch)
        if (bucket) {
          const idx = bucket.indexOf(finish)
          if (idx >= 0) bucket.splice(idx, 1)
          if (bucket.length === 0) this.reconnectWaiters.delete(targetEpoch)
        }
        resolve(res)
      }
      const guard = setTimeout(() => {
        finish({ ok: false, state: this.state, error: new ApiError('E_TIMEOUT', 'reconnect timed out', 0) })
      }, timeoutMs)
      ;(guard as unknown as { unref?: () => void }).unref?.()
      const list = this.reconnectWaiters.get(targetEpoch) ?? []
      list.push(finish)
      this.reconnectWaiters.set(targetEpoch, list)
    })
    void this.connect()
    return resultPromise
  }

  /**
   * Called immediately when the OS/browser reports the network went offline (`window 'offline'` or Capacitor Network).
   * Closes any half-open zombie socket right away instead of sitting falsely `'live'` for 22–45s, while keeping a
   * bounded recovery retry timer in case the WebView fails to emit `'online'` later.
   */
  markNetworkOffline(): void {
    if (this.stopped || this.paused) return
    const failedEpoch = this.epoch
    this.epoch++
    this.clearTimer()
    this.clearWatchdog()
    this.clearProbe()
    this.closeSource()
    if (this.disconnectedSince === null) this.disconnectedSince = Date.now()
    this.osOffline = true
    this.visibleDisconnectPinned = true
    const err = new ApiError('E_NETWORK', 'network offline', 0)
    this.setState('offline', err)
    this.resolveReconnectWaiters(failedEpoch, { ok: false, state: 'offline', error: err })
    this.timer = setTimeout(() => { this.timer = null; void this.connect() }, BROWSER_OFFLINE_RETRY_MS)
    ;(this.timer as unknown as { unref?: () => void }).unref?.()
  }

  /** Called when a REST request succeeds against the hub: clears REST failure streak and wakes immediately if offline/backed off. */
  notifyReachable(): void {
    this.restFailWindow = []
    this.clearRestProbe()
    const wasDegraded = this.restDegraded
    this.restDegraded = false
    if (this.stopped) return
    if (this.paused) {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      this.paused = false
      this.kick()
      return
    }
    if (this.state === 'offline' || (this.state === 'reconnecting' && this.timer !== null)) {
      this.kick()
      return
    }
    if (wasDegraded && this.state === 'live') {
      this.visibleDisconnectPinned = false
      this.emitStateSnapshot()
    }
  }

  /**
   * Called by `HubClient.onTransportFailure` whenever REST traffic fails with `E_TIMEOUT`, `E_NETWORK`,
   * `E_OUTCOME_UNKNOWN`, or bare gateway `502`/`503`/`504`.
   *
   * Eliminates the "false-online" deadlock where SSE `: ka` keep-alives keep `state === 'live'` while every
   * REST call (including sending messages) times out behind saturated HTTP/1.1 sockets or a wedged gateway pool:
   *  1) Verifies hub REST health via a fast high-priority `/healthz` check (so a single slow remote device never
   *     causes a false disconnect banner).
   *  2) If `/healthz` also fails/times out, marks `restDegraded`, immediately surfaces the disconnect bar, aborts
   *     stalled background/file fetches, wakes desktop `aaSetup.reconnect({ force: true })` to rotate the gateway
   *     pool, and refuses to report `'live'` again until `/healthz` passes.
   */
  notifyTransportFailure(info: TransportFailureInfo): void {
    if (this.stopped || this.paused) return
    const now = info.at || Date.now()
    this.restFailWindow = this.restFailWindow.filter((e) => now - e.at <= REST_FAIL_WINDOW_MS)
    this.restFailWindow.push({ at: now, path: info.path })
    const distinctPaths = new Set(this.restFailWindow.map((e) => e.path)).size
    const shouldVerify =
      (info.isUserWrite && (info.code === 'E_TIMEOUT' || info.code === 'E_OUTCOME_UNKNOWN' || info.code === 'E_UPSTREAM_5XX'))
      || distinctPaths >= 2
      || this.restFailWindow.length >= 3
    if (!shouldVerify) return
    if (this.state !== 'live') {
      if (info.code === 'E_TIMEOUT' || info.code === 'E_UPSTREAM_5XX') {
        const changed = !this.restDegraded || !this.visibleDisconnectPinned
        this.restDegraded = true
        this.visibleDisconnectPinned = true
        if (changed) this.emitStateSnapshot()
      }
      return
    }
    this.verifyRestHealthFromLive()
  }

  private clearRestProbe(): void {
    if (this.restProbeCtl !== null) {
      try { this.restProbeCtl.abort() } catch { /* ignore */ }
      this.restProbeCtl = null
    }
  }

  private emitStateSnapshot(): void {
    const info: ClientStreamInfo = { attempt: this.attempt, ...(this.liveAt !== null ? { liveAt: this.liveAt } : {}) }
    for (const fn of this.states) { try { fn(this.state, info) } catch { /* isolate listener */ } }
  }

  private triggerRestSelfHeal(reason: string): void {
    const now = Date.now()
    if (now - this.lastAutoRecoverAt < REST_AUTO_RECOVER_COOLDOWN_MS) return
    this.lastAutoRecoverAt = now
    // 1) Immediately free any Chromium HTTP/1.1 slots held by background pollers or hung file/PDF/asset fetches.
    hubClient.abortBackgroundRequests()
    triggerTransportReset(reason)
    // 2) On Desktop Electron, ask the local gateway to rotate restHttpAgent/restHttpsAgent and abort stalled pre-header reads.
    const setupBridge = typeof window !== 'undefined'
      ? (window as unknown as { aaSetup?: { reconnect?: (opts?: { force?: boolean; reason?: string }) => Promise<unknown> } }).aaSetup
      : undefined
    if (typeof setupBridge?.reconnect === 'function') {
      void setupBridge.reconnect({ force: true, reason }).catch(() => undefined)
    }
  }

  private verifyRestHealthFromLive(): void {
    if (this.stopped || this.paused || this.state !== 'live' || this.restProbeCtl !== null) return
    const epoch = this.epoch
    const ctl = new AbortController()
    this.restProbeCtl = ctl
    void this.checkHealth(ctl.signal, REST_HEALTH_PROBE_TIMEOUT_MS)
      .catch(() => false)
      .then((ok) => {
        if (this.restProbeCtl === ctl) this.restProbeCtl = null
        if (this.stopped || this.paused || epoch !== this.epoch || ctl.signal.aborted) return
        if (ok) {
          this.restFailWindow = []
          this.restDegraded = false
          return
        }
        // Confirmed: Hub REST is unresponsive even though SSE appeared live!
        this.restDegraded = true
        this.visibleDisconnectPinned = true
        this.forceReconcileNextLive = true
        this.triggerRestSelfHeal('rest_timeout')
        // Break out of fake `'live'` immediately (short backoff ~125-250ms lets desktop IPC finish rotating
        // restHttpAgent/restHttpsAgent before `connect()` verifies `/healthz` and dials fresh SSE).
        this.fail(new ApiError('E_TIMEOUT', 'hub REST unreachable', 0), 0, false)
      })
  }

  /**
   * Called on `navigator.connection` `change` or native Capacitor `networkStatusChange`.
   * Chromium/Electron/Android WebView fire `change` every few seconds on `rtt`/`downlink` estimation jitter even on a
   * rock-solid connection. Never kill a healthy live SSE stream on bandwidth-estimate noise: only wake when not live,
   * run a decisive short probe when the actual interface `type` switched (e.g. Wi-Fi <-> cellular), or reconnect if stale.
   */
  onNetworkChange(opts?: { type?: string }): void {
    const conn = typeof navigator !== 'undefined'
      ? (navigator as Navigator & { connection?: { type?: string } }).connection
      : undefined
    const nextType = opts?.type ?? (typeof conn?.type === 'string' && conn.type ? conn.type : undefined)
    const prevType = this.lastConnType
    if (nextType) this.lastConnType = nextType
    if (this.stopped) return
    if (this.paused) {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      this.paused = false
    }
    const interfaceChanged = Boolean(nextType && prevType && nextType !== prevType)
    if (interfaceChanged) {
      hubClient.abortBackgroundRequests()
      triggerTransportReset('network_switch')
    }

    if (this.state !== 'live') {
      const inFlight = !interfaceChanged
        && this.timer === null
        && (this.state === 'connecting' || this.state === 'reconnecting')
        && Date.now() - this.connectStartedAt < NET_INFLIGHT_COALESCE_MS
      if (!inFlight) this.kick()
      return
    }
    const quietMs = Date.now() - (this.lastActivityAt ?? 0)
    if (nextType && prevType && nextType === prevType) {
      // Same interface (e.g. wifi -> wifi with fluctuating rtt/downlink): leave healthy live SSE alone.
      return
    }
    if (interfaceChanged) {
      if (quietMs > NET_SWITCH_STALE_MS) {
        this.kick()
      } else {
        this.probeNow('network_switch', Math.min(this.decisiveProbeTimeoutMs, NETWORK_SWITCH_PROBE_TIMEOUT_MS), true)
      }
      return
    }
    if (quietMs > NET_UNKNOWN_STALE_MS) {
      this.kick()
    }
  }

  /**
   * Run a decisive end-to-end probe on the active SSE socket (`POST /api/v1/client/events/probe` -> `event: pong` on the exact stream).
   * Verifies half-open sockets in ~0.1–5s after sleep/network switches without tearing down healthy streams.
   * Gracefully falls back to tightened watchdog deadlines on older hubs that do not expose `x-sse-stream-id`.
   */
  probeNow(reason: 'resume' | 'network_switch' | 'idle_silence', timeoutMs = this.decisiveProbeTimeoutMs, forceFallbackTighten = false): void {
    if (this.stopped || this.paused || this.state !== 'live') return
    if (this.probeTimer !== null) return
    const epoch = this.epoch
    const now = Date.now()
    const streamId = this.streamId
    if (!streamId || this.probeUnsupported) {
      if (forceFallbackTighten) {
        const quietMs = now - (this.lastActivityAt ?? 0)
        if (quietMs >= FALLBACK_POST_WAKE_DEADLINE_MS) {
          this.kick()
        } else {
          this.tightenWatchdog(epoch, FALLBACK_POST_WAKE_DEADLINE_MS - quietMs)
        }
      }
      return
    }
    const boundedTimeout = Math.max(150, timeoutMs)
    const nonce = `p_${++this.probeSeq}_${now.toString(36)}`
    const ctl = new AbortController()
    this.probeCtl = ctl
    this.activeProbeNonce = nonce
    this.activeProbeStartedAt = now
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null
      if (this.stopped || this.paused || epoch !== this.epoch || this.activeProbeNonce !== nonce) return
      const receivedFresh = (this.lastActivityAt ?? 0) >= this.activeProbeStartedAt
      this.clearProbe()
      if (!receivedFresh) {
        // Decisive timeout: treat as dead half-open socket and reconnect immediately with reset backoff.
        this.kick()
      } else if (this.watchdog === null) {
        this.armWatchdog(epoch)
      }
    }, boundedTimeout)
    ;(this.probeTimer as unknown as { unref?: () => void }).unref?.()

    void this.probeStream({ streamId, nonce }, { timeoutMs: boundedTimeout, signal: ctl.signal }).then(
      (res) => {
        if (this.stopped || this.paused || epoch !== this.epoch || this.activeProbeNonce !== nonce) return
        if (!res.delivered) {
          // Server confirmed this SSE socket is already closed/reaped: reconnect immediately instead of waiting.
          this.clearProbe()
          this.kick()
        }
      },
      (err: unknown) => {
        if (this.stopped || this.paused || epoch !== this.epoch || this.activeProbeNonce !== nonce) return
        if (isApiError(err)) {
          if (AUTH_CODES.has(err.code)) {
            this.clearProbe()
            this.fail(err, err.status)
            return
          }
          if (err.status === 404 || err.status === 405) {
            this.probeUnsupported = true
            this.clearProbe()
            if (forceFallbackTighten) {
              const quietMs = Date.now() - (this.lastActivityAt ?? 0)
              if (quietMs >= FALLBACK_POST_WAKE_DEADLINE_MS) this.kick()
              else this.tightenWatchdog(epoch, FALLBACK_POST_WAKE_DEADLINE_MS - quietMs)
            } else if (this.watchdog === null) {
              this.armWatchdog(epoch)
            }
            return
          }
        }
        // Network/timeout error on probe POST: if no fresh SSE bytes arrived during the probe, reconnect immediately.
        const receivedFresh = (this.lastActivityAt ?? 0) >= this.activeProbeStartedAt
        this.clearProbe()
        if (!receivedFresh && reason !== 'idle_silence') {
          this.kick()
        } else if (!receivedFresh) {
          this.fail(undefined, 0, true)
        } else if (this.watchdog === null) {
          this.armWatchdog(epoch)
        }
      },
    )
  }

  /** Resolves once the mux is live (used by prefetch / tests); never rejects. */
  next(): Promise<void> {
    if (this.state === 'live') return Promise.resolve()
    return new Promise((resolve) => { this.waiters.push(resolve) })
  }

  subscribe(fn: FrameListener): () => void { this.frames.add(fn); return () => { this.frames.delete(fn) } }
  subscribePresence(fn: PresenceListener): () => void { this.presenceListeners.add(fn); return () => { this.presenceListeners.delete(fn) } }
  /** The hub says candidates / proposals / acceptances changed (created or decided anywhere); refetch the extraction lists. */
  subscribeInbox(fn: () => void): () => void { this.inboxListeners.add(fn); return () => { this.inboxListeners.delete(fn) } }
  /** The hub says MCP servers, auth state, or Super Agent bindings changed; listeners should refresh MCP caches. */
  subscribeMcpChanged(fn: McpChangedListener): () => void { this.mcpListeners.add(fn); return () => { this.mcpListeners.delete(fn) } }
  /** The hub says a project was created, updated, archived, or reported a new statusSummary. */
  subscribeProjects(fn: ProjectListener): () => void { this.projectListeners.add(fn); return () => { this.projectListeners.delete(fn) } }
  /** The hub says an agent's persisted session defaults (permission / mode / model / effort) changed. */
  subscribeAgentPreferences(fn: AgentPreferencesListener): () => void { this.agentPrefListeners.add(fn); return () => { this.agentPrefListeners.delete(fn) } }
  /** The hub says a Bot's executor registry entry or runtime circuit breaker state changed. */
  subscribeBots(fn: BotStreamListener): () => void { this.botListeners.add(fn); return () => { this.botListeners.delete(fn) } }
  /** The hub pushed a Worktree Allocation Saga state transition (`preparing` -> `ready` | `failed` -> `releasing` -> `released`). */
  subscribeWorkspaceAllocations(fn: WorkspaceAllocationProgressListener): () => void {
    this.workspaceAllocationListeners.add(fn)
    return () => { this.workspaceAllocationListeners.delete(fn) }
  }
  /** The hub says installed plugin lifecycle changed (`installed` / `enabled` / `disabled` / `uninstalled`); clients should refresh `/api/v1/plugins`. */
  subscribePlugins(fn: PluginsChangedListener): () => void {
    this.pluginListeners.add(fn)
    return () => { this.pluginListeners.delete(fn) }
  }
  /** Hub-wide `reset` (no `sessionId`) or `snapshot_required` arrived; listeners should realign caches via snapshots. */
  subscribeReset(fn: ResetListener): () => void { this.resetListeners.add(fn); return () => { this.resetListeners.delete(fn) } }
  onState(fn: StateListener): () => void { this.states.add(fn); return () => { this.states.delete(fn) } }

  /* ---------------- connection ---------------- */

  private resolveReconnectWaiters(upToEpoch: number, res: ReconnectResult): void {
    if (this.reconnectWaiters.size === 0) return
    for (const [ep, waiters] of [...this.reconnectWaiters]) {
      if (ep <= upToEpoch) {
        this.reconnectWaiters.delete(ep)
        for (const fn of waiters) { try { fn(res) } catch { /* isolate waiter */ } }
      }
    }
  }

  private setState(s: ClientStreamState, error?: ApiError): void {
    if (this.state === s && !error) return
    this.state = s
    const info: ClientStreamInfo = { attempt: this.attempt, ...(error ? { error } : {}), ...(this.liveAt !== null ? { liveAt: this.liveAt } : {}) }
    for (const fn of this.states) { try { fn(s, info) } catch { /* a bad listener cannot kill the stream */ } }
    if (s === 'live') { const w = this.waiters.splice(0); for (const resolve of w) resolve() }
  }

  private clearTimer(): void {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null }
  }
  private clearWatchdog(): void {
    if (this.watchdog !== null) { clearTimeout(this.watchdog); this.watchdog = null }
  }
  private clearProbe(): void {
    if (this.probeTimer !== null) { clearTimeout(this.probeTimer); this.probeTimer = null }
    if (this.probeCtl !== null) {
      try { this.probeCtl.abort() } catch { /* ignore */ }
      this.probeCtl = null
    }
    this.activeProbeNonce = null
    this.activeProbeStartedAt = 0
  }
  private tightenWatchdog(epoch: number, delayMs: number): void {
    if (this.stopped || this.paused || epoch !== this.epoch || this.staleTimeoutMs <= 0) return
    this.clearWatchdog()
    const deadlineAt = Date.now() + Math.max(50, delayMs)
    const armedAt = Date.now()
    this.watchdog = setTimeout(() => {
      this.watchdog = null
      if (this.stopped || this.paused || epoch !== this.epoch) return
      if ((this.lastActivityAt ?? 0) >= armedAt) {
        this.armWatchdog(epoch)
        return
      }
      this.kick()
    }, Math.max(50, deadlineAt - Date.now()))
    ;(this.watchdog as unknown as { unref?: () => void }).unref?.()
  }
  private armWatchdog(epoch: number): void {
    if (this.watchdog !== null) return
    if (this.stopped || this.paused || epoch !== this.epoch || this.staleTimeoutMs <= 0) return
    const now = Date.now()
    const elapsed = now - (this.lastActivityAt ?? now)
    const canProbe = Boolean(this.streamId) && !this.probeUnsupported && this.idleProbeMs > 0 && this.idleProbeMs < this.staleTimeoutMs
    // When active probing is available, trigger an end-to-end probe at `idleProbeMs` (22s) instead of waiting passively for STALL_MS (45s).
    const nextThreshold = canProbe && elapsed < this.idleProbeMs ? this.idleProbeMs : this.staleTimeoutMs
    let delay = Math.max(50, nextThreshold - elapsed)
    // Never let the passive watchdog cut short an active end-to-end probe before its decisive timeout expires.
    if (this.probeTimer !== null && this.activeProbeStartedAt > 0) {
      delay = Math.max(delay, (this.activeProbeStartedAt + this.decisiveProbeTimeoutMs + 250) - now)
    }
    this.watchdog = setTimeout(() => {
      this.watchdog = null
      if (this.stopped || this.paused || epoch !== this.epoch) return
      const wallJumpMs = this.sleepClock.sampleWallJumpMs()
      if (wallJumpMs >= SLEEP_GAP_THRESHOLD_MS) {
        this.probeNow('resume', this.decisiveProbeTimeoutMs, true)
        // Only re-arm passive watchdog if probeNow neither started a probe timer nor tightened the watchdog.
        if (this.probeTimer === null && this.watchdog === null) this.armWatchdog(epoch)
        return
      }
      const silentMs = Date.now() - (this.lastActivityAt ?? 0)
      if (silentMs >= this.staleTimeoutMs) {
        this.fail(undefined, 0, true)
        return
      }
      if (canProbe && silentMs >= this.idleProbeMs) {
        this.probeNow('idle_silence', this.decisiveProbeTimeoutMs, false)
      }
      if (this.probeTimer === null && this.watchdog === null) this.armWatchdog(epoch)
    }, delay)
    ;(this.watchdog as unknown as { unref?: () => void }).unref?.()
  }
  private touch(epoch: number): void {
    if (this.stopped || this.paused || epoch !== this.epoch) return
    const now = Date.now()
    this.lastActivityAt = now
    if (this.activeProbeNonce !== null && now >= this.activeProbeStartedAt) {
      this.clearProbe()
    }
    if (this.state === 'live' && this.watchdog === null) this.armWatchdog(epoch)
  }
  private closeSource(): void {
    this.flushPersistedCursor()
    this.clearProbe()
    this.streamId = null
    if (this.connectCtl) {
      try { this.connectCtl.abort() } catch { /* ignore */ }
      this.connectCtl = null
    }
    const s = this.source
    this.source = null
    if (s) {
      s.onopen = null
      s.onerror = null
      try { s.close() } catch { /* already closed */ }
    }
  }

  private async protocol(): Promise<Protocol> {
    if (this.proto) return this.proto
    this.protoPromise ??= loadProtocol()
    this.proto = await this.protoPromise
    return this.proto
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.paused) return
    const epoch = ++this.epoch
    this.connectStartedAt = Date.now()
    this.clearTimer()
    this.closeSource()
    this.clearWatchdog()
    const nextConnState = this.everLive || this.attempt > 0 ? 'reconnecting' : 'connecting'
    if (nextConnState === 'reconnecting' && this.disconnectedSince === null) this.disconnectedSince = Date.now()
    this.setState(nextConnState)
    let url = ''
    let token = ''
    try {
      this.hub = getHub()
      if (!this.hub) {
        this.stopped = true
        this.forceReconcileNextLive = false
        this.setState('idle')
        this.resolveReconnectWaiters(epoch, { ok: false, state: 'idle' })
        return
      }
      if (this.lastEventId === null) {
        this.lastEventId = readPersistedCursor(this.hub)
        this.persistedEventId = this.lastEventId
      }
      const cursor = this.lastEventId && VALID_CURSOR_RE.test(this.lastEventId) ? this.lastEventId : undefined
      this.connectUsedCursor = cursor !== undefined
      this.resetInCurrentSession = false
      token = hubClient.connection().token
      // Pass replay cursor via `?after=` instead of `Last-Event-ID` header: cross-origin WebViews (Capacitor/Electron)
      // would otherwise fail CORS preflight against servers whose Access-Control-Allow-Headers lacks `last-event-id`.
      url = hubClient.urlOf('/api/v1/client/events', cursor ? { after: cursor } : undefined)
      await this.protocol()
    } catch (e) {
      if (!this.stopped && epoch === this.epoch) this.fail(isApiError(e) ? e : undefined)
      return
    }
    if (this.stopped || this.paused || epoch !== this.epoch) return
    // Anti-false-online gate: when recovering from a confirmed REST outage, verify REST `/healthz` BEFORE
    // opening the SSE stream so we neither waste a Chromium HTTP/1.1 slot while REST is dead nor lose initial
    // SSE replay frames / `onerror` signals across an async `await` after `openSse()` returns.
    if (this.restDegraded) {
      const verifyCtl = new AbortController()
      this.connectCtl = verifyCtl
      const restOk = await this.checkHealth(verifyCtl.signal, REST_HEALTH_PROBE_TIMEOUT_MS).catch(() => false)
      if (this.connectCtl === verifyCtl) this.connectCtl = null
      if (this.stopped || this.paused || epoch !== this.epoch) return
      if (!restOk) {
        this.triggerRestSelfHeal('rest_timeout')
        this.fail(new ApiError('E_TIMEOUT', 'hub REST still unreachable', 0), 0)
        return
      }
      this.restDegraded = false
      this.restFailWindow = []
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
    }
    const ctl = new AbortController()
    this.connectCtl = ctl
    const h = await this.openSse(url, {
      headers,
      signal: ctl.signal,
      connectTimeoutMs: this.connectTimeoutMs,
      onActivity: () => this.touch(epoch),
      onStreamMeta: (meta) => {
        if (this.stopped || this.paused || epoch !== this.epoch) return
        if (!this.streamId && meta.streamId) {
          this.streamId = meta.streamId
          if (this.state === 'live') {
            this.clearWatchdog()
            this.armWatchdog(epoch)
          }
        }
        if (!this.connectUsedCursor && !this.lastEventId && meta.cursor && VALID_CURSOR_RE.test(meta.cursor)) {
          this.setCursor(meta.cursor)
        }
      },
    })
    if (this.connectCtl === ctl) this.connectCtl = null
    if (this.stopped || this.paused || epoch !== this.epoch) { h.close(); return }
    if (!h.ok) {
      if (h.status === 400 && this.connectUsedCursor) this.setCursor(null)
      const auth = h.status === 401 || h.status === 403
      this.fail(auth ? new ApiError('E_UNAUTHENTICATED', 'the hub rejected the client token', h.status) : undefined, h.status)
      return
    }
    if (!this.connectUsedCursor && h.cursor && VALID_CURSOR_RE.test(h.cursor)) {
      this.setCursor(h.cursor)
    }
    this.streamId = h.streamId ?? null
    const source = h.source
    this.source = source
    source.onerror = () => { if (epoch === this.epoch && !this.stopped) this.fail() }
    source.addEventListener('pong', () => {
      if (epoch !== this.epoch || this.stopped || this.paused) return
      this.touch(epoch)
    })
    for (const type of FRAME_TYPES) {
      source.addEventListener(type, (ev) => {
        if (epoch !== this.epoch || this.stopped || this.paused) return
        this.handle(type, ev.data, ev.lastEventId)
      })
    }
    // A 200 means the hub accepted the mux; frames follow without any subscribe round trip.
    const now = Date.now()
    this.lastDisconnectDurationMs = this.disconnectedSince !== null ? Math.max(0, now - this.disconnectedSince) : 0
    this.disconnectedSince = null
    this.osOffline = false
    this.visibleDisconnectPinned = false
    this.attempt = 0
    this.everLive = true
    this.liveAt = now
    this.lastActivityAt = now
    try {
      this.setState('live')
    } finally {
      this.forceReconcileNextLive = false
    }
    this.resolveReconnectWaiters(epoch, { ok: true, state: 'live' })
    this.armWatchdog(epoch)
  }

  private emitReset(seq?: number): void {
    for (const fn of this.resetListeners) { try { fn(seq) } catch { /* isolate bad listener */ } }
  }

  private handle(type: string, data: string | undefined, lastEventId?: string): void {
    this.touch(this.epoch)
    const cleanId = lastEventId?.trim()
    if (cleanId) this.setCursor(cleanId)
    let raw: unknown
    try { raw = JSON.parse(data ?? '') } catch { this.invalid++; return }
    if (type === 'event') {
      const fast = fastParseHotDelta(raw)
      if (fast !== null) {
        this.dispatchParsed(type, fast)
        return
      }
    }
    if (this.proto) {
      const parsed = this.proto.StreamMsgSchema.safeParse(raw)
      if (!parsed.success) { this.invalid++; return }
      this.dispatchParsed(type, parsed.data as StreamMsg)
      return
    }
    const epoch = this.epoch
    void this.protocol().then((proto) => {
      if (epoch !== this.epoch || this.stopped || this.paused) return
      const parsed = proto.StreamMsgSchema.safeParse(raw)
      if (!parsed.success) { this.invalid++; return }
      this.dispatchParsed(type, parsed.data as StreamMsg)
    })
  }

  private dispatchParsed(type: string, msg: StreamMsg): void {
    if (msg.type === 'closing') {
      // `slow_consumer` = backlog overflow: reconnect at once; anything else gets the normal backoff.
      this.fail(undefined, 0, msg.reason === 'slow_consumer')
      return
    }
    if (msg.type === 'device_presence') {
      const pf: DevicePresenceFrame = {
        type: 'device_presence',
        deviceId: msg.deviceId,
        online: msg.online,
        ...(typeof msg.reason === 'string' ? { reason: msg.reason } : {}),
      }
      for (const fn of this.presenceListeners) { try { fn(pf) } catch { /* isolate bad listener */ } }
      return
    }
    if (msg.type === 'inbox_changed') {
      for (const fn of this.inboxListeners) { try { fn() } catch { /* isolate bad listener */ } }
      return
    }
    if (msg.type === 'mcp_changed') {
      const ev: McpChangedEvent = {
        type: 'mcp_changed',
        ...(typeof msg.serverId === 'string' ? { serverId: msg.serverId } : {}),
        ...(typeof msg.agentId === 'string' ? { agentId: msg.agentId } : {}),
        ...(typeof msg.action === 'string' ? { action: msg.action as McpChangedAction } : {}),
        ...(typeof msg.at === 'number' ? { at: msg.at } : {}),
      }
      for (const fn of this.mcpListeners) { try { fn(ev) } catch { /* isolate bad listener */ } }
      return
    }
    if (msg.type === 'project_created' || msg.type === 'project_updated' || msg.type === 'project_archived' || msg.type === 'project_deleted' || msg.type === 'project_status_updated') {
      const ev: ProjectStreamEvent = {
        type: msg.type,
        projectId: msg.projectId,
        ...('statusSummary' in msg && typeof msg.statusSummary === 'string' ? { statusSummary: msg.statusSummary } : {}),
        ...(typeof msg.at === 'number' ? { at: msg.at } : {}),
      }
      for (const fn of this.projectListeners) { try { fn(ev) } catch { /* isolate bad listener */ } }
      return
    }
    if (msg.type === 'agent_preferences_updated') {
      const ev: AgentPreferencesUpdatedEvent = {
        type: 'agent_preferences_updated',
        deviceId: msg.deviceId,
        agentId: msg.agentId,
        ...(typeof msg.at === 'number' ? { at: msg.at } : {}),
      }
      for (const fn of this.agentPrefListeners) { try { fn(ev) } catch { /* isolate bad listener */ } }
      return
    }
    if (msg.type === 'bot_registry_updated') {
      const ev: BotStreamEvent = {
        type: 'bot_registry_updated',
        botId: msg.botId,
        ...(msg.executionMode ? { executionMode: msg.executionMode } : {}),
        ...(msg.executorKind ? { executorKind: msg.executorKind } : {}),
        ...(msg.executorEngine ? { executorEngine: msg.executorEngine } : {}),
        ...(typeof msg.capabilityStatus === 'string' ? { capabilityStatus: msg.capabilityStatus } : {}),
        ...(typeof msg.action === 'string' ? { action: msg.action } : {}),
        ...(typeof msg.at === 'number' ? { at: msg.at } : {}),
      }
      for (const fn of this.botListeners) { try { fn(ev) } catch { /* isolate bad listener */ } }
      return
    }
    if (msg.type === 'bot_circuit_breaker') {
      const ev: BotStreamEvent = {
        type: 'bot_circuit_breaker',
        botId: msg.botId,
        open: msg.open,
        ...(typeof msg.code === 'string' ? { code: msg.code } : {}),
        ...(typeof msg.reason === 'string' ? { reason: msg.reason } : {}),
        ...(typeof msg.receiptId === 'string' ? { receiptId: msg.receiptId } : {}),
        ...(Array.isArray(msg.missingTools) ? { missingTools: msg.missingTools } : {}),
        ...(Array.isArray(msg.missingMemoryTools) ? { missingMemoryTools: msg.missingMemoryTools } : {}),
        ...(Array.isArray(msg.mcpServerErrors) ? { mcpServerErrors: msg.mcpServerErrors } : {}),
        ...(typeof msg.at === 'number' ? { at: msg.at } : {}),
      }
      for (const fn of this.botListeners) { try { fn(ev) } catch { /* isolate bad listener */ } }
      return
    }
    if (msg.type === 'workspace_allocation_progress') {
      const ev: WorkspaceAllocationProgressEvent = {
        type: 'workspace_allocation_progress',
        allocationId: msg.allocationId,
        ...(typeof msg.sessionId === 'string' ? { sessionId: msg.sessionId } : {}),
        ...(msg.projectId !== undefined ? { projectId: msg.projectId } : {}),
        deviceId: msg.deviceId,
        status: msg.status,
        ...(typeof msg.worktreePath === 'string' ? { worktreePath: msg.worktreePath } : {}),
        ...(typeof msg.branchName === 'string' ? { branchName: msg.branchName } : {}),
        ...(typeof msg.errorCode === 'string' ? { errorCode: msg.errorCode } : {}),
        ...(typeof msg.at === 'number' ? { at: msg.at } : {}),
      }
      for (const fn of this.workspaceAllocationListeners) { try { fn(ev) } catch { /* isolate bad listener */ } }
      return
    }
    if (msg.type === 'plugins_changed') {
      const ev: PluginsChangedEvent = {
        type: 'plugins_changed',
        ...(typeof msg.pluginId === 'string' ? { pluginId: msg.pluginId } : {}),
        ...(typeof msg.action === 'string' ? { action: msg.action as PluginsChangedEvent['action'] } : {}),
        ...(typeof msg.at === 'number' ? { at: msg.at } : {}),
      }
      for (const fn of this.pluginListeners) { try { fn(ev) } catch { /* isolate bad listener */ } }
      return
    }
    if (msg.type === 'subscribed') return
    if (msg.type === 'snapshot_required') {
      this.resetInCurrentSession = true
      this.emitReset(msg.asOfSeq)
      return
    }
    const sessionId = sessionIdOf(msg)
    if (!sessionId) {
      if (msg.type === 'reset') {
        this.resetInCurrentSession = true
        this.setCursor(msg.resetSeq > 0 ? String(msg.resetSeq) : null)
        this.emitReset(msg.resetSeq)
      }
      void type
      return
    }
    const frame: ClientFrame = { sessionId, msg }
    for (const fn of this.frames) { try { fn(frame) } catch { /* one bad consumer must not stop delivery */ } }
  }

  private fail(error?: ApiError, status = 0, immediate = false): void {
    if (this.stopped || this.paused) return
    const failedEpoch = this.epoch
    this.epoch++
    this.clearTimer()
    this.clearWatchdog()
    this.clearRestProbe()
    this.closeSource()
    if (error && AUTH_CODES.has(error.code)) {
      this.authHaltedAt = Date.now()
      this.stopped = true
      this.forceReconcileNextLive = false
      this.setState('auth', error)
      this.resolveReconnectWaiters(failedEpoch, { ok: false, state: 'auth', error })
      return
    }
    const now = Date.now()
    if (this.disconnectedSince === null) this.disconnectedSince = now
    this.attempt++
    const elapsed = now - this.disconnectedSince
    const browserOffline = typeof navigator !== 'undefined' && navigator.onLine === false
    if (!browserOffline) this.osOffline = false
    const goOffline = (this.osOffline && browserOffline) || (this.attempt >= this.offlineAfterAttempts && elapsed >= this.offlineMinDurationMs)
    if (goOffline) this.visibleDisconnectPinned = true
    const nextState: ClientStreamState = goOffline ? 'offline' : 'reconnecting'
    const resolvedErr = error ?? (status ? new ApiError('E_NETWORK', `hub unreachable (${String(status)})`, status) : undefined)
    this.setState(nextState, resolvedErr)
    this.resolveReconnectWaiters(failedEpoch, { ok: false, state: nextState, ...(resolvedErr ? { error: resolvedErr } : {}) })
    const delay = immediate
      ? 0
      : browserOffline
        ? BROWSER_OFFLINE_RETRY_MS
        : backoffMs(this.attempt - 1, Math.random, 250, MAX_BACKOFF_MS)
    this.timer = setTimeout(() => { this.timer = null; void this.connect() }, delay)
    ;(this.timer as unknown as { unref?: () => void }).unref?.()
  }
}

/* ---------------- singleton + browser wiring ---------------- */

let singleton: ClientEventStream | null = null
let visibilityBound = false
let hubChangeBound = false

function bindVisibility(): void {
  if (visibilityBound || typeof document === 'undefined') return
  visibilityBound = true
  let bgTimer: ReturnType<typeof setTimeout> | null = null
  let nativeBg = false
  const schedulePause = (): void => {
    singleton?.noteBackground()
    if (bgTimer !== null) return
    bgTimer = setTimeout(() => {
      bgTimer = null
      // Never kill the live SSE mux if the page/app is actually visible and focused in the foreground
      // (protects against out-of-order Capacitor appStateChange(false) / system sheet / Face ID races).
      const docHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
      const docUnfocused = typeof document !== 'undefined' && typeof document.hasFocus === 'function' && !document.hasFocus()
      const stillHidden = docHidden || (nativeBg && docUnfocused)
      if (!stillHidden) {
        nativeBg = false
        return
      }
      singleton?.pause()
    }, BACKGROUND_PAUSE_GRACE_MS)
  }
  const resumeNow = (fromSystemWake = false): void => {
    nativeBg = false
    if (bgTimer !== null) {
      clearTimeout(bgTimer)
      bgTimer = null
    }
    singleton?.resume(fromSystemWake ? { fromSystemWake: true } : undefined)
  }
  const on = (): void => {
    if (document.visibilityState === 'hidden') {
      singleton?.flushPersistedCursor()
      schedulePause()
    } else {
      resumeNow()
    }
  }
  document.addEventListener('visibilitychange', on)
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => { singleton?.flushPersistedCursor(); singleton?.noteBackground() })
    window.addEventListener('offline', () => {
      const target = singleton
      if (!target) return
      // On Electron desktop, Local Edition talks to 127.0.0.1 and stays reachable in airplane mode, whereas Remote Mode
      // proxies through the loopback gateway and fails the fast probe immediately -> probe first when live on Electron.
      const isElectronDesktop = Boolean((window as unknown as { aaNative?: unknown }).aaNative)
      if (isElectronDesktop && target.state === 'live') {
        target.probeNow('network_switch', 2_000, true)
        return
      }
      target.markNetworkOffline()
    })
    window.addEventListener('online', () => {
      nativeBg = false
      if (bgTimer !== null) { clearTimeout(bgTimer); bgTimer = null }
      const target = singleton
      if (!target) return
      hubClient.abortBackgroundRequests()
      triggerTransportReset('online')
      // Wake desktop main process (flushes stale keep-alive sockets + wakes DeviceNode/relays/VaultReplica) before/alongside SSE reconnect.
      const setupBridge = (window as unknown as { aaSetup?: { reconnect?: (opts?: { force?: boolean; reason?: string }) => Promise<unknown> } }).aaSetup
      if (typeof setupBridge?.reconnect === 'function') {
        let done = false
        const kickOnce = () => {
          if (done) return
          done = true
          clearTimeout(guard)
          if (singleton === target && getHub()) target.kick()
        }
        const guard = setTimeout(kickOnce, 1_500)
        ;(guard as unknown as { unref?: () => void }).unref?.()
        void setupBridge.reconnect({ force: true, reason: 'online' }).catch(() => undefined).finally(kickOnce)
      } else {
        target.kick()
      }
    })
    window.addEventListener('focus', () => resumeNow())
    window.addEventListener('pageshow', () => resumeNow())
  }
  onNativeAppState((active) => {
    if (active) {
      resumeNow()
    } else {
      // Ignore stale/out-of-order background notifications when the foreground document is visibly focused.
      if (typeof document !== 'undefined' && document.visibilityState === 'visible' && typeof document.hasFocus === 'function' && document.hasFocus()) {
        return
      }
      nativeBg = true
      schedulePause()
    }
  })
  onSystemResume(() => resumeNow(true))
  onNativeNetworkChange((status) => {
    if (status.connected) {
      nativeBg = false
      if (bgTimer !== null) { clearTimeout(bgTimer); bgTimer = null }
      singleton?.onNetworkChange({ ...(status.connectionType ? { type: status.connectionType } : {}) })
    } else {
      singleton?.markNetworkOffline()
    }
  })
  // PWA Service Worker push notification wakeup: immediately sync deltas when a push arrives for an open window.
  const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined
  if (sw && typeof sw.addEventListener === 'function') {
    sw.addEventListener('message', (ev: MessageEvent) => {
      const data = ev.data as { type?: string } | null
      if (data?.type === 'aa:sync') resumeNow()
    })
  }
  // `navigator.connection` fires `change` on Wi-Fi <-> 5G switches AND on rtt/downlink jitter; `onNetworkChange` filters jitter.
  const conn = typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection : undefined
  if (conn && typeof conn.addEventListener === 'function') {
    let netTimer: ReturnType<typeof setTimeout> | null = null
    conn.addEventListener('change', () => {
      if (netTimer !== null) clearTimeout(netTimer)
      netTimer = setTimeout(() => { netTimer = null; singleton?.onNetworkChange({ type: typeof conn.type === 'string' ? conn.type : undefined }) }, 350)
    })
  }
  hubClient.onReachable(() => singleton?.notifyReachable())
  hubClient.onTransportFailure((info) => singleton?.notifyTransportFailure(info))
}

/**
 * The tab-wide mux. Callers must not create more than one: the whole point is a single connection whose state every
 * session view shares (`clientStream().state`), so switching sessions never changes the connection state.
 */
export function clientStream(): ClientEventStream {
  if (!singleton) {
    singleton = new ClientEventStream()
    bindVisibility()
    if (!hubChangeBound) {
      hubChangeBound = true
      // A credentials change invalidates the old connection generation; rebuild instead of re-authorizing it.
      onHubChange(() => singleton?.restart())
    }
  }
  return singleton
}

/** Test seam: forget the singleton (the next `clientStream()` is a new, stopped generation). */
export function __resetClientStream(): void {
  singleton?.stop()
  singleton = null
}
