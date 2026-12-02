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
import { getHub, hubKey, onHubChange, type HubConfig } from './hub'
import { hubClient } from './index'
import { ApiError, AUTH_CODES, backoffMs, isApiError } from './client'
import { openFetchSse, type SseSource } from './stream'
import { loadProtocol, type Protocol, type StreamMsg } from './protocol'
import { onNativeAppState } from '../native'

const CURSOR_STORAGE_PREFIX = 'aa.sse-cursor.v1:'
const VALID_CURSOR_RE = /^(0|[1-9][0-9]{0,15})$/
/** Coalesce high-frequency SSE frame cursor writes to localStorage (flushed immediately on pause/stop/pagehide). */
const CURSOR_PERSIST_MS = 1_500
/** Keep the SSE mux alive briefly after backgrounding so quick app switches (<15s) don't drop live updates, then release the socket to save battery. */
const BACKGROUND_PAUSE_GRACE_MS = 15_000

function readPersistedCursor(hub: HubConfig | null): string | null {
  if (!hub || typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(CURSOR_STORAGE_PREFIX + hubKey(hub))?.trim() ?? ''
    return VALID_CURSOR_RE.test(raw) ? raw : null
  } catch { return null }
}

function writePersistedCursor(hub: HubConfig | null, cursor: string | null): void {
  if (!hub || typeof localStorage === 'undefined') return
  try {
    const key = CURSOR_STORAGE_PREFIX + hubKey(hub)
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

export type ProjectStreamEventType = 'project_created' | 'project_updated' | 'project_archived' | 'project_status_updated'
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

type FrameListener = (frame: ClientFrame) => void
type StateListener = (state: ClientStreamState, info: ClientStreamInfo) => void
type PresenceListener = (frame: DevicePresenceFrame) => void
type McpChangedListener = (ev: McpChangedEvent) => void
type ProjectListener = (ev: ProjectStreamEvent) => void
type AgentPreferencesListener = (ev: AgentPreferencesUpdatedEvent) => void
export type ResetListener = (seq?: number) => void

const FRAME_TYPES = [
  'event',
  'meta',
  'queue',
  'reset',
  'snapshot_required',
  'device_presence',
  'inbox_changed',
  'mcp_changed',
  'project_created',
  'project_updated',
  'project_archived',
  'project_status_updated',
  'agent_preferences_updated',
  'closing',
] as const
const OFFLINE_AFTER = 5
const CONNECT_TIMEOUT_MS = 12_000
/** Hub sends `: ka` every 15s; 45s of complete silence on an allegedly live mux means a half-open mobile socket. */
const STALL_MS = 45_000
const MAX_BACKOFF_MS = 6_000

/** Session id of a mux frame (the per-session stream used to imply it; the mux must carry it in the payload). */
export function sessionIdOf(m: StreamMsg): string | undefined {
  switch (m.type) {
    case 'event': return m.event.sessionId
    case 'meta': return m.session.id
    case 'queue': return m.queue.sessionId
    case 'reset': return m.sessionId
    default: return undefined
  }
}

export class ClientEventStream {
  state: ClientStreamState = 'idle'
  /** Last time the hub accepted the mux (drives "last connected hh:mm"). */
  liveAt: number | null = null
  /** Last time any bytes/heartbeats/frames arrived on the active mux (drives stall watchdogs). */
  lastActivityAt: number | null = null
  /** Frames dropped because they did not parse / validate (diagnostics only). */
  invalid = 0

  private readonly frames = new Set<FrameListener>()
  private readonly states = new Set<StateListener>()
  private readonly presenceListeners = new Set<PresenceListener>()
  private readonly inboxListeners = new Set<() => void>()
  private readonly mcpListeners = new Set<McpChangedListener>()
  private readonly projectListeners = new Set<ProjectListener>()
  private readonly agentPrefListeners = new Set<AgentPreferencesListener>()
  private readonly resetListeners = new Set<ResetListener>()
  private readonly waiters: (() => void)[] = []
  private readonly openSse: typeof openFetchSse
  private readonly connectTimeoutMs: number
  private readonly staleTimeoutMs: number
  private proto: Protocol | null = null
  private protoPromise: Promise<Protocol> | null = null
  private source: SseSource | null = null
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

  constructor(opts?: { openSse?: typeof openFetchSse; connectTimeoutMs?: number; staleTimeoutMs?: number }) {
    this.openSse = opts?.openSse ?? openFetchSse
    this.connectTimeoutMs = opts?.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
    this.staleTimeoutMs = opts?.staleTimeoutMs ?? STALL_MS
  }

  /** Current replay cursor (`Last-Event-ID`). */
  get cursor(): string | null { return this.lastEventId }

  /** True when the current/latest connection replayed from a valid `?after=<cursor>` without hitting a `reset` gap. */
  get lastConnectUsedCursor(): boolean { return this.connectUsedCursor && !this.resetInCurrentSession }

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
    this.closeSource()
    this.lastEventId = null
    this.persistedEventId = null
    this.setState('idle')
  }

  /** Page hidden: drop the socket (no wakeups while the tab sleeps) but remember to resume. */
  pause(): void {
    if (this.stopped) return
    this.flushPersistedCursor()
    this.paused = true
    this.epoch++
    this.clearTimer()
    this.clearWatchdog()
    this.closeSource()
  }

  /** Page visible again: reconnect immediately when paused, offline, or silently stale across mobile sleep. */
  resume(): void {
    if (this.stopped) return
    if (this.paused) {
      this.paused = false
      this.attempt = 0
      void this.connect()
      return
    }
    // visibilitychange + window.focus + Capacitor appStateChange fire together in a <100ms burst on mobile resume;
    // coalesce into the already in-flight handshake instead of aborting and reopening the socket.
    const inFlight = this.timer === null && (this.state === 'connecting' || this.state === 'reconnecting') && Date.now() - this.connectStartedAt < 4_000
    if (inFlight) return
    if (this.state !== 'live' || Date.now() - (this.lastActivityAt ?? 0) > 20_000) {
      this.kick()
    }
  }

  /** Credentials changed (settings save / logout): rebuild with the new hub, forget the old generation. */
  restart(): void {
    this.flushPersistedCursor()
    this.epoch++
    this.closeSource()
    this.clearTimer()
    this.clearWatchdog()
    this.attempt = 0
    this.everLive = false
    this.lastEventId = null
    this.persistedEventId = null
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
    void this.connect()
  }

  /** Called when a REST request succeeds against the hub: wake immediately if the mux was offline or waiting on backoff. */
  notifyReachable(): void {
    if (this.stopped || this.paused) return
    if (this.state === 'offline' || (this.state === 'reconnecting' && this.timer !== null)) {
      this.kick()
    }
  }

  /** Called when the mobile network interface changes (Wi-Fi <-> 5G, VPN toggle) so dead sockets reopen without waiting. */
  onNetworkChange(): void {
    if (this.stopped || this.paused) return
    if (this.state !== 'live' || Date.now() - (this.lastActivityAt ?? 0) > 5_000) {
      this.kick()
    }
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
  /** Hub-wide `reset` (no `sessionId`) or `snapshot_required` arrived; listeners should realign caches via snapshots. */
  subscribeReset(fn: ResetListener): () => void { this.resetListeners.add(fn); return () => { this.resetListeners.delete(fn) } }
  onState(fn: StateListener): () => void { this.states.add(fn); return () => { this.states.delete(fn) } }

  /* ---------------- connection ---------------- */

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
  private armWatchdog(epoch: number): void {
    this.clearWatchdog()
    if (this.stopped || this.paused || epoch !== this.epoch || this.staleTimeoutMs <= 0) return
    this.watchdog = setTimeout(() => {
      this.watchdog = null
      if (!this.stopped && !this.paused && epoch === this.epoch) {
        this.fail(undefined, 0, true)
      }
    }, this.staleTimeoutMs)
    ;(this.watchdog as unknown as { unref?: () => void }).unref?.()
  }
  private touch(epoch: number): void {
    if (this.stopped || this.paused || epoch !== this.epoch) return
    this.lastActivityAt = Date.now()
    if (this.state === 'live') this.armWatchdog(epoch)
  }
  private closeSource(): void { this.flushPersistedCursor(); const s = this.source; this.source = null; if (s) { s.onopen = null; s.onerror = null; try { s.close() } catch { /* already closed */ } } }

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
    this.closeSource()
    this.clearWatchdog()
    this.setState(this.everLive || this.attempt > 0 ? 'reconnecting' : 'connecting')
    let url = ''
    let token = ''
    try {
      this.hub = getHub()
      if (!this.hub) { this.stopped = true; this.setState('idle'); return }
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
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
    }
    const h = await this.openSse(url, {
      headers,
      connectTimeoutMs: this.connectTimeoutMs,
      onActivity: () => this.touch(epoch),
    })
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
    const source = h.source
    this.source = source
    source.onerror = () => { if (epoch === this.epoch && !this.stopped) this.fail() }
    for (const type of FRAME_TYPES) {
      source.addEventListener(type, (ev) => { if (epoch === this.epoch && !this.stopped && !this.paused) void this.handle(type, ev.data, ev.lastEventId) })
    }
    // A 200 means the hub accepted the mux; frames follow without any subscribe round trip.
    this.attempt = 0
    this.everLive = true
    this.liveAt = Date.now()
    this.lastActivityAt = this.liveAt
    this.setState('live')
    this.armWatchdog(epoch)
  }

  private emitReset(seq?: number): void {
    for (const fn of this.resetListeners) { try { fn(seq) } catch { /* isolate bad listener */ } }
  }

  private async handle(type: string, data: string | undefined, lastEventId?: string): Promise<void> {
    this.touch(this.epoch)
    const cleanId = lastEventId?.trim()
    if (cleanId) this.setCursor(cleanId)
    let raw: unknown
    try { raw = JSON.parse(data ?? '') } catch { this.invalid++; return }
    const proto = await this.protocol()
    const parsed = proto.StreamMsgSchema.safeParse(raw)
    if (!parsed.success) { this.invalid++; return }
    const msg = parsed.data as StreamMsg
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
    if (msg.type === 'project_created' || msg.type === 'project_updated' || msg.type === 'project_archived' || msg.type === 'project_status_updated') {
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
    this.clearWatchdog()
    this.closeSource()
    if (error && AUTH_CODES.has(error.code)) { this.stopped = true; this.setState('auth', error); return }
    this.attempt++
    this.setState(this.attempt >= OFFLINE_AFTER ? 'offline' : 'reconnecting', error ?? (status ? new ApiError('E_NETWORK', `hub unreachable (${String(status)})`, status) : undefined))
    const delay = immediate ? 0 : backoffMs(this.attempt - 1, Math.random, 400, MAX_BACKOFF_MS)
    this.timer = setTimeout(() => { this.timer = null; void this.connect() }, delay)
    ;(this.timer as unknown as { unref?: () => void }).unref?.()
  }
}

/* ---------------- singleton + browser wiring ---------------- */

let singleton: ClientEventStream | null = null
let visibilityBound = false

function bindVisibility(): void {
  if (visibilityBound || typeof document === 'undefined') return
  visibilityBound = true
  let bgTimer: ReturnType<typeof setTimeout> | null = null
  const schedulePause = (): void => {
    if (bgTimer !== null) return
    bgTimer = setTimeout(() => {
      bgTimer = null
      singleton?.pause()
    }, BACKGROUND_PAUSE_GRACE_MS)
  }
  const resumeNow = (): void => {
    if (bgTimer !== null) {
      clearTimeout(bgTimer)
      bgTimer = null
    }
    singleton?.resume()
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
    window.addEventListener('pagehide', () => { singleton?.flushPersistedCursor() })
    window.addEventListener('online', () => {
      if (bgTimer !== null) { clearTimeout(bgTimer); bgTimer = null }
      singleton?.kick()
    })
    window.addEventListener('focus', resumeNow)
    window.addEventListener('pageshow', resumeNow)
  }
  onNativeAppState((active) => { if (active) resumeNow(); else schedulePause() })
  // PWA Service Worker push notification wakeup: immediately sync deltas when a push arrives for an open window.
  const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined
  if (sw && typeof sw.addEventListener === 'function') {
    sw.addEventListener('message', (ev: MessageEvent) => {
      const data = ev.data as { type?: string } | null
      if (data?.type === 'aa:sync') resumeNow()
    })
  }
  // Android Chromium WebView: `navigator.connection` fires `change` on Wi-Fi <-> 5G and VPN toggles even when `online` does not.
  const conn = typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: EventTarget }).connection : undefined
  if (conn && typeof conn.addEventListener === 'function') {
    let netTimer: ReturnType<typeof setTimeout> | null = null
    conn.addEventListener('change', () => {
      if (netTimer !== null) clearTimeout(netTimer)
      netTimer = setTimeout(() => { netTimer = null; singleton?.onNetworkChange() }, 350)
    })
  }
  hubClient.onReachable(() => singleton?.notifyReachable())
}

/**
 * The tab-wide mux. Callers must not create more than one: the whole point is a single connection whose state every
 * session view shares (`clientStream().state`), so switching sessions never changes the connection state.
 */
export function clientStream(): ClientEventStream {
  if (!singleton) {
    singleton = new ClientEventStream()
    bindVisibility()
    // A credentials change invalidates the old connection generation; rebuild instead of re-authorizing it.
    onHubChange(() => singleton?.restart())
  }
  return singleton
}

/** Test seam: forget the singleton (the next `clientStream()` is a new, stopped generation). */
export function __resetClientStream(): void {
  singleton?.stop()
  singleton = null
}
