/** Whole-library SSE client; transport reused from the session SSE client.
 *  Liveness: the hub sends `event: ping` every 15s. A stream that stays silent for STALL_MS
 *  is treated as dead (mobile sleep / network switch leave sockets open but mute) and reopened from the cursor.
 *  Coming back online or to the foreground reconnects at once instead of waiting out the backoff. */
import { AUTH_CODES, isApiError, type HubClient } from './client'
import { fetchSseSource, type SseSource } from './stream'
import { onNativeAppState, onNativeNetworkChange, onSystemResume } from '../native'
import { createSleepClock, type SleepClock } from './streamClock'
export interface LibraryChange { seq: number; path: string; revision: number; body: string | null; lang: 'zh' | 'en'; updatedAt: number; changesetId: string; change: 'create' | 'update' | 'delete' | 'revert' }
export interface LibrarySnapshot { asOfSeq: number; docs: { path: string; revision: number; body: string; lang: 'zh' | 'en'; updatedAt: number }[]; folders?: string[]; redirects?: Record<string, string>; feature_disabled?: boolean }
export interface LibraryStreamOptions {
  client: HubClient
  after: number
  onChange: (change: LibraryChange) => void | Promise<void>
  onFolders?: (folders: string[]) => void
  onReset?: () => void | Promise<void>
  onLive?: (resumed: boolean) => void
  source?: (url: string) => SseSource
  onError?: () => void
  staleTimeoutMs?: number
  idleProbeMs?: number
  decisiveProbeTimeoutMs?: number
  connectTimeoutMs?: number
  sleepClock?: SleepClock
}
/** Silence after which a stream is reopened (hub pings every 12-15s). */
export const STALL_MS = 40_000
/** Active end-to-end probe threshold before falling back to hard STALL_MS. */
const IDLE_PROBE_MS = 22_000
const DECISIVE_PROBE_TIMEOUT_MS = 5_000
const NETWORK_SWITCH_PROBE_TIMEOUT_MS = 4_500
const WAKE_RECENT_ACTIVITY_MS = 3_000
const FALLBACK_POST_WAKE_DEADLINE_MS = 15_000
const SLEEP_GAP_THRESHOLD_MS = 1_000
/** Foreground return after this long without traffic reopens the stream right away. */
const RESUME_MS = 35_000
const NET_SWITCH_STALE_MS = 12_000
const NET_UNKNOWN_STALE_MS = 25_000
const MAX_BACKOFF_MS = 6_000
const BROWSER_OFFLINE_RETRY_MS = 8_000
const RESUME_INFLIGHT_COALESCE_MS = 500
const NET_INFLIGHT_COALESCE_MS = 500
function parseChange(value: unknown): LibraryChange {
  if (!value || typeof value !== 'object') throw Error('E_DOCUMENT_EVENT')
  const c = value as LibraryChange
  if (!Number.isSafeInteger(c.seq) || c.seq < 1 || typeof c.path !== 'string' || !c.path || !Number.isSafeInteger(c.revision) || c.revision < 1 ||
      (c.body !== null && typeof c.body !== 'string') || !['zh', 'en'].includes(c.lang) || typeof c.changesetId !== 'string' ||
      !['create', 'update', 'delete', 'revert'].includes(c.change) || !Number.isFinite(c.updatedAt)) throw Error('E_DOCUMENT_EVENT')
  return c
}
export class DocumentStream {
  private source: SseSource | undefined
  private streamId: string | undefined
  private probeUnsupported = false
  private connectCtl: AbortController | undefined
  private probeCtl: AbortController | undefined
  private probeTimer: ReturnType<typeof setTimeout> | undefined
  private probeSeq = 0
  private activeProbeNonce: string | undefined
  private activeProbeStartedAt = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private watchdog: ReturnType<typeof setTimeout> | undefined
  private stopped = true
  private live = false
  private everLive = false
  private lastActivityAt = 0
  private connectStartedAt = 0
  private cursor: number
  private attempt = 0
  private generation = 0
  private lane = Promise.resolve()
  private offAppState: (() => void) | undefined
  private offSystemResume: (() => void) | undefined
  private offNativeNet: (() => void) | undefined
  private netTimer: ReturnType<typeof setTimeout> | undefined
  private lastConnType: string | undefined
  private readonly sleepClock: SleepClock
  private readonly onOnline = (): void => { this.kick(true) }
  private readonly onOffline = (): void => {
    const isElectronDesktop = typeof window !== 'undefined' && Boolean((window as unknown as { aaNative?: unknown }).aaNative)
    if (isElectronDesktop && this.live) {
      this.probeNow('network_switch', 2_000, true)
      return
    }
    this.markNetworkOffline()
  }
  private readonly onVisible = (): void => {
    if (typeof document === 'undefined') return
    if (document.visibilityState === 'hidden') this.sleepClock.markBackground()
    else if (document.visibilityState === 'visible') this.resumeFromForeground(false)
  }
  private resumeFromForeground(fromSystemWake: boolean): void {
    if (this.stopped) return
    const wallJumpMs = this.sleepClock.sampleWallJumpMs()
    const fgGapMs = this.sleepClock.consumeForegroundSleepGapMs()
    const sleepGapMs = Math.max(wallJumpMs, fgGapMs)
    const wokeFromSleep = fromSystemWake || sleepGapMs >= SLEEP_GAP_THRESHOLD_MS
    const inFlight = !wokeFromSleep && !this.live && !this.timer && Date.now() - this.connectStartedAt < RESUME_INFLIGHT_COALESCE_MS
    if (inFlight) return
    if (!this.live) { this.kick(true); return }
    const quietMs = Date.now() - this.lastActivityAt
    if (quietMs > RESUME_MS) { this.kick(true); return }
    if (wokeFromSleep || quietMs >= WAKE_RECENT_ACTIVITY_MS) {
      this.probeNow('resume', this.o.decisiveProbeTimeoutMs ?? DECISIVE_PROBE_TIMEOUT_MS, wokeFromSleep)
    }
  }
  private handleNetworkTransition(explicitType?: string): void {
    const conn = typeof navigator !== 'undefined'
      ? (navigator as Navigator & { connection?: { type?: string } }).connection
      : undefined
    const nextType = explicitType ?? (typeof conn?.type === 'string' && conn.type ? conn.type : undefined)
    const prevType = this.lastConnType
    if (nextType) this.lastConnType = nextType
    if (this.stopped) return
    const interfaceChanged = Boolean(nextType && prevType && nextType !== prevType)
    if (!this.live) {
      const inFlight = !interfaceChanged && !this.timer && Date.now() - this.connectStartedAt < NET_INFLIGHT_COALESCE_MS
      if (!inFlight) this.kick(true)
      return
    }
    const quietMs = Date.now() - this.lastActivityAt
    if (nextType && prevType && nextType === prevType) return
    if (interfaceChanged) {
      if (quietMs > NET_SWITCH_STALE_MS) {
        this.kick(true)
      } else {
        this.probeNow('network_switch', Math.min(this.o.decisiveProbeTimeoutMs ?? DECISIVE_PROBE_TIMEOUT_MS, NETWORK_SWITCH_PROBE_TIMEOUT_MS), true)
      }
      return
    }
    if (quietMs > NET_UNKNOWN_STALE_MS) this.kick(true)
  }
  private readonly onNetChange = (): void => {
    if (this.netTimer) clearTimeout(this.netTimer)
    this.netTimer = setTimeout(() => {
      this.netTimer = undefined
      this.handleNetworkTransition()
    }, 350)
  }
  constructor(private o: LibraryStreamOptions) {
    this.cursor = o.after
    this.sleepClock = o.sleepClock ?? createSleepClock()
  }
  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.lastActivityAt = Date.now()
    this.sleepClock.reset()
    const conn = typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection : undefined
    if (typeof conn?.type === 'string' && conn.type) this.lastConnType = conn.type
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', this.onOnline)
      window.addEventListener('offline', this.onOffline)
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisible)
    this.offAppState = onNativeAppState((active) => {
      if (active) this.resumeFromForeground(false)
      else this.sleepClock.markBackground()
    })
    this.offSystemResume = onSystemResume(() => { this.resumeFromForeground(true) })
    this.offNativeNet = onNativeNetworkChange((status) => {
      if (status.connected) this.handleNetworkTransition(status.connectionType)
      else this.markNetworkOffline()
    })
    if (conn && typeof conn.addEventListener === 'function') conn.addEventListener('change', this.onNetChange)
    void this.connect()
  }
  setCursor(seq: number, allowReset = false): void {
    if (allowReset || seq > this.cursor) this.cursor = seq
  }
  get isLive(): boolean { return this.live }
  get lastActivity(): number { return this.lastActivityAt }
  private abortConnect(): void {
    if (this.connectCtl) {
      try { this.connectCtl.abort() } catch { /* ignore */ }
      this.connectCtl = undefined
    }
  }
  private clearProbe(): void {
    if (this.probeTimer) { clearTimeout(this.probeTimer); this.probeTimer = undefined }
    if (this.probeCtl) {
      try { this.probeCtl.abort() } catch { /* ignore */ }
      this.probeCtl = undefined
    }
    this.activeProbeNonce = undefined
    this.activeProbeStartedAt = 0
  }
  probeNow(reason: 'resume' | 'network_switch' | 'idle_silence', timeoutMs = this.o.decisiveProbeTimeoutMs ?? DECISIVE_PROBE_TIMEOUT_MS, forceFallbackTighten = false): void {
    if (this.stopped || !this.live || this.probeTimer) return
    const gen = this.generation
    const now = Date.now()
    const streamId = this.streamId
    if (!streamId || this.probeUnsupported) {
      if (forceFallbackTighten) {
        const quietMs = now - this.lastActivityAt
        if (quietMs >= FALLBACK_POST_WAKE_DEADLINE_MS) {
          this.kick(true)
        } else {
          this.tightenWatchdog(gen, FALLBACK_POST_WAKE_DEADLINE_MS - quietMs)
        }
      }
      return
    }
    const boundedTimeout = Math.max(150, timeoutMs)
    const nonce = `dp_${++this.probeSeq}_${now.toString(36)}`
    const ctl = new AbortController()
    this.probeCtl = ctl
    this.activeProbeNonce = nonce
    this.activeProbeStartedAt = now
    this.probeTimer = setTimeout(() => {
      this.probeTimer = undefined
      if (this.stopped || gen !== this.generation || this.activeProbeNonce !== nonce) return
      const fresh = this.lastActivityAt >= this.activeProbeStartedAt
      this.clearProbe()
      if (!fresh) this.kick(true)
      else if (!this.watchdog) this.armWatchdog(gen)
    }, boundedTimeout)
    ;(this.probeTimer as unknown as { unref?: () => void }).unref?.()
    void this.o.client.post<{ delivered?: boolean }>('/api/v1/docs/stream/probe', { streamId, nonce }, { timeoutMs: boundedTimeout, signal: ctl.signal }).then(
      (res) => {
        if (this.stopped || gen !== this.generation || this.activeProbeNonce !== nonce) return
        if (res?.delivered !== true) {
          this.clearProbe()
          this.kick(true)
        }
      },
      (err: unknown) => {
        if (this.stopped || gen !== this.generation || this.activeProbeNonce !== nonce) return
        if (isApiError(err) && (AUTH_CODES.has(err.code) || err.code === 'E_PLUGIN_DISABLED')) {
          this.stopOnAuthError()
          return
        }
        if (isApiError(err) && (err.status === 404 || err.status === 405)) {
          this.probeUnsupported = true
          this.clearProbe()
          if (forceFallbackTighten) {
            const quietMs = Date.now() - this.lastActivityAt
            if (quietMs >= FALLBACK_POST_WAKE_DEADLINE_MS) this.kick(true)
            else this.tightenWatchdog(gen, FALLBACK_POST_WAKE_DEADLINE_MS - quietMs)
          } else if (!this.watchdog) {
            this.armWatchdog(gen)
          }
          return
        }
        const fresh = this.lastActivityAt >= this.activeProbeStartedAt
        this.clearProbe()
        if (!fresh && reason !== 'idle_silence') this.kick(true)
        else if (!fresh) this.reconnect(true)
        else if (!this.watchdog) this.armWatchdog(gen)
      },
    )
  }
  markNetworkOffline(): void {
    if (this.stopped) return
    this.generation++
    this.live = false
    this.streamId = undefined
    this.clearWatchdog()
    this.clearProbe()
    this.abortConnect()
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    this.source?.close()
    this.source = undefined
    this.o.onError?.()
    this.timer = setTimeout(() => { this.timer = undefined; if (!this.stopped) void this.connect() }, BROWSER_OFFLINE_RETRY_MS)
    ;(this.timer as unknown as { unref?: () => void }).unref?.()
  }
  kick(force = false): void {
    if (this.stopped) return
    const fresh = this.live && Date.now() - this.lastActivityAt < RESUME_MS
    if (!force && fresh) return
    this.attempt = 0
    this.probeUnsupported = false
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    this.clearWatchdog()
    this.clearProbe()
    this.live = false
    this.streamId = undefined
    this.abortConnect()
    this.source?.close(); this.source = undefined
    void this.connect()
  }
  private clearWatchdog(): void {
    if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = undefined }
  }
  private tightenWatchdog(gen: number, delayMs: number): void {
    const ms = this.o.staleTimeoutMs ?? STALL_MS
    if (this.stopped || gen !== this.generation || ms <= 0) return
    this.clearWatchdog()
    const armedAt = Date.now()
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined
      if (this.stopped || gen !== this.generation) return
      if (this.lastActivityAt >= armedAt) {
        this.armWatchdog(gen)
        return
      }
      this.kick(true)
    }, Math.max(50, delayMs))
    ;(this.watchdog as unknown as { unref?: () => void }).unref?.()
  }
  private armWatchdog(gen: number): void {
    if (this.watchdog) return
    const ms = this.o.staleTimeoutMs ?? STALL_MS
    if (this.stopped || gen !== this.generation || ms <= 0) return
    const idleProbeMs = this.o.idleProbeMs ?? IDLE_PROBE_MS
    const canProbe = Boolean(this.streamId) && !this.probeUnsupported && idleProbeMs > 0 && idleProbeMs < ms
    const elapsed = Date.now() - this.lastActivityAt
    const nextThreshold = canProbe && elapsed < idleProbeMs ? idleProbeMs : ms
    let delay = Math.max(50, nextThreshold - elapsed)
    if (this.probeTimer && this.activeProbeStartedAt > 0) {
      delay = Math.max(delay, (this.activeProbeStartedAt + (this.o.decisiveProbeTimeoutMs ?? DECISIVE_PROBE_TIMEOUT_MS) + 250) - Date.now())
    }
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined
      if (this.stopped || gen !== this.generation) return
      if (this.sleepClock.sampleWallJumpMs() >= SLEEP_GAP_THRESHOLD_MS) {
        this.probeNow('resume', this.o.decisiveProbeTimeoutMs ?? DECISIVE_PROBE_TIMEOUT_MS, true)
        if (!this.probeTimer && !this.watchdog) this.armWatchdog(gen)
        return
      }
      const silentMs = Date.now() - this.lastActivityAt
      if (silentMs >= ms) {
        this.reconnect(true)
        return
      }
      if (canProbe && silentMs >= idleProbeMs) {
        this.probeNow('idle_silence', this.o.decisiveProbeTimeoutMs ?? DECISIVE_PROBE_TIMEOUT_MS, false)
      }
      if (!this.probeTimer && !this.watchdog) this.armWatchdog(gen)
    }, delay)
    ;(this.watchdog as unknown as { unref?: () => void }).unref?.()
  }
  private touch(gen: number): void {
    if (this.stopped || gen !== this.generation) return
    const now = Date.now()
    this.lastActivityAt = now
    if (this.activeProbeNonce !== undefined && now >= this.activeProbeStartedAt) {
      this.clearProbe()
    }
    if (!this.watchdog) this.armWatchdog(gen)
  }
  private handleReset(gen: number): void {
    if (!this.o.onReset || this.stopped || gen !== this.generation) return
    this.lane = this.lane.then(async () => {
      if (this.stopped || gen !== this.generation) return
      await this.o.onReset?.()
    }).catch(() => { if (gen === this.generation) this.reconnect() })
  }
  private async connect(): Promise<void> {
    const gen = ++this.generation
    this.live = false
    this.streamId = undefined
    this.connectStartedAt = Date.now()
    this.lastActivityAt = Date.now()
    this.clearWatchdog()
    this.clearProbe()
    this.abortConnect()
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    const ctl = new AbortController()
    this.connectCtl = ctl
    try {
      const ticket = await this.o.client.post<{ ticket: string }>('/api/v1/docs/sync-ticket', {}, { signal: ctl.signal, timeoutMs: this.o.connectTimeoutMs ?? 12_000 })
      if (this.stopped || gen !== this.generation) return
      const url = this.o.client.urlOf('/api/v1/docs/stream', { ticket: ticket.ticket, after: this.cursor })
      const source = this.o.source
        ? this.o.source(url)
        : fetchSseSource(url, undefined, {
            signal: ctl.signal,
            onActivity: () => this.touch(gen),
            onOpen: (info) => {
              if (gen === this.generation && info.streamId) {
                this.streamId = info.streamId
                this.clearWatchdog()
                this.armWatchdog(gen)
              }
            },
            connectTimeoutMs: this.o.connectTimeoutMs ?? 12_000,
          })
      this.source = source
      this.armWatchdog(gen)
      source.addEventListener('subscribed', event => {
        if (gen !== this.generation || this.stopped) return
        this.attempt = 0
        this.touch(gen)
        let latestSeq: number | undefined
        try {
          const parsed = JSON.parse(event.data ?? '{}') as { latestSeq?: unknown; streamId?: unknown }
          if (typeof parsed.latestSeq === 'number' && Number.isFinite(parsed.latestSeq)) latestSeq = parsed.latestSeq
          if (typeof parsed.streamId === 'string' && parsed.streamId) {
            this.streamId = parsed.streamId
            this.clearWatchdog()
            this.armWatchdog(gen)
          }
        } catch { /* older servers send { cursor } only */ }
        const resumed = this.everLive
        this.everLive = true
        this.live = true
        if (latestSeq !== undefined && latestSeq < this.cursor) {
          this.cursor = latestSeq
          this.handleReset(gen)
          return
        }
        this.o.onLive?.(resumed)
      })
      source.addEventListener('ping', () => { this.touch(gen) })
      source.addEventListener('pong', () => { this.touch(gen) })
      source.addEventListener('folders', event => {
        if (gen !== this.generation || this.stopped) return
        this.touch(gen)
        try {
          const parsed = JSON.parse(event.data ?? '{}') as { folders?: unknown }
          if (Array.isArray(parsed.folders)) this.o.onFolders?.(parsed.folders.filter((x): x is string => typeof x === 'string'))
        } catch { /* ignore malformed folder event */ }
      })
      source.addEventListener('reset', event => {
        if (gen !== this.generation || this.stopped) return
        this.touch(gen)
        try {
          const parsed = JSON.parse(event.data ?? '{}') as { asOfSeq?: unknown; resetSeq?: unknown }
          const next = typeof parsed.asOfSeq === 'number' ? parsed.asOfSeq : typeof parsed.resetSeq === 'number' ? parsed.resetSeq : undefined
          if (next !== undefined && Number.isSafeInteger(next) && next >= 0) this.cursor = next
        } catch { /* older servers send empty or non-JSON reset payload */ }
        this.handleReset(gen)
      })
      source.addEventListener('change', event => {
        if (gen !== this.generation || this.stopped) return
        this.touch(gen)
        try {
          const change = parseChange(JSON.parse(event.data ?? ''))
          this.lane = this.lane.then(async () => {
            if (this.stopped || gen !== this.generation || change.seq <= this.cursor) return
            await this.o.onChange(change)
            this.cursor = change.seq
          }).catch(() => { if (gen === this.generation) this.reconnect() })
        } catch { this.reconnect() }
      })
      source.onerror = () => { if (gen === this.generation) this.reconnect() }
    } catch (err: unknown) {
      if (!this.stopped && gen === this.generation) {
        if (isApiError(err) && (AUTH_CODES.has(err.code) || err.code === 'E_PLUGIN_DISABLED')) {
          this.stopOnAuthError()
        } else {
          this.reconnect()
        }
      }
    }
  }
  private stopOnAuthError(): void {
    this.generation++
    this.live = false
    this.streamId = undefined
    this.clearWatchdog()
    this.clearProbe()
    this.abortConnect()
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    this.source?.close()
    this.source = undefined
    this.o.onError?.()
  }
  private reconnect(immediate = false): void {
    this.generation++; this.live = false; this.streamId = undefined; this.clearWatchdog(); this.clearProbe(); this.abortConnect(); this.source?.close(); this.source = undefined; this.o.onError?.()
    if (this.stopped || this.timer) return
    if (immediate) this.attempt = 0
    const browserOffline = typeof navigator !== 'undefined' && navigator.onLine === false
    const delay = immediate
      ? 0
      : browserOffline
        ? BROWSER_OFFLINE_RETRY_MS
        : Math.min(MAX_BACKOFF_MS, 250 * 2 ** this.attempt++)
    this.timer = setTimeout(() => { this.timer = undefined; if (!this.stopped) void this.connect() }, delay)
    ;(this.timer as unknown as { unref?: () => void }).unref?.()
  }
  stop(): void {
    this.stopped = true; this.live = false; this.streamId = undefined; this.generation++; this.clearWatchdog(); this.clearProbe(); this.abortConnect(); this.source?.close(); this.source = undefined
    this.sleepClock.reset()
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (this.netTimer) clearTimeout(this.netTimer)
    this.netTimer = undefined
    this.offAppState?.(); this.offAppState = undefined
    this.offSystemResume?.(); this.offSystemResume = undefined
    this.offNativeNet?.(); this.offNativeNet = undefined
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('online', this.onOnline)
      window.removeEventListener('offline', this.onOffline)
    }
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisible)
    const conn = typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: EventTarget }).connection : undefined
    if (conn && typeof conn.removeEventListener === 'function') conn.removeEventListener('change', this.onNetChange)
  }
  get after(): number { return this.cursor }
}
