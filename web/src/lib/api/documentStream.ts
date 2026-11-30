/** Whole-library SSE client; transport reused from the session SSE client.
 *  Liveness: the hub sends `event: ping` every 15s. A stream that stays silent for STALL_MS
 *  is treated as dead (mobile sleep / network switch leave sockets open but mute) and reopened from the cursor.
 *  Coming back online or to the foreground reconnects at once instead of waiting out the backoff. */
import type { HubClient } from './client'
import { fetchSseSource, type SseSource } from './stream'
import { onNativeAppState } from '../native'
export interface LibraryChange { seq: number; path: string; revision: number; body: string | null; lang: 'zh' | 'en'; updatedAt: number; changesetId: string; change: 'create' | 'update' | 'delete' | 'revert' }
export interface LibrarySnapshot { asOfSeq: number; docs: { path: string; revision: number; body: string; lang: 'zh' | 'en'; updatedAt: number }[]; folders?: string[]; redirects?: Record<string, string> }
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
  connectTimeoutMs?: number
}
/** Silence after which a stream is reopened (hub pings every 15s). */
export const STALL_MS = 40_000
/** Foreground return after this long without traffic reopens the stream right away. */
const RESUME_MS = 20_000
const MAX_BACKOFF_MS = 5_000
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
  private netTimer: ReturnType<typeof setTimeout> | undefined
  private readonly onOnline = (): void => { this.kick(true) }
  private readonly onVisible = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') this.resumeFromForeground()
  }
  private resumeFromForeground(): void {
    if (this.stopped) return
    const inFlight = !this.live && !this.timer && Date.now() - this.connectStartedAt < 4_000
    if (inFlight) return
    if (!this.live || Date.now() - this.lastActivityAt > RESUME_MS) this.kick(true)
  }
  private readonly onNetChange = (): void => {
    if (this.netTimer) clearTimeout(this.netTimer)
    this.netTimer = setTimeout(() => {
      this.netTimer = undefined
      if (!this.stopped && (!this.live || Date.now() - this.lastActivityAt > 5_000)) this.kick(true)
    }, 350)
  }
  constructor(private o: LibraryStreamOptions) { this.cursor = o.after }
  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.lastActivityAt = Date.now()
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('online', this.onOnline)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisible)
    this.offAppState = onNativeAppState((active) => {
      if (active) this.resumeFromForeground()
    })
    const conn = typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: EventTarget }).connection : undefined
    if (conn && typeof conn.addEventListener === 'function') conn.addEventListener('change', this.onNetChange)
    void this.connect()
  }
  setCursor(seq: number, allowReset = false): void {
    if (allowReset || seq > this.cursor) this.cursor = seq
  }
  get isLive(): boolean { return this.live }
  get lastActivity(): number { return this.lastActivityAt }
  kick(force = false): void {
    if (this.stopped) return
    const fresh = this.live && Date.now() - this.lastActivityAt < RESUME_MS
    if (!force && fresh) return
    this.attempt = 0
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    this.clearWatchdog()
    this.live = false
    this.source?.close(); this.source = undefined
    void this.connect()
  }
  private clearWatchdog(): void {
    if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = undefined }
  }
  private armWatchdog(gen: number): void {
    this.clearWatchdog()
    const ms = this.o.staleTimeoutMs ?? STALL_MS
    if (this.stopped || gen !== this.generation || ms <= 0) return
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined
      if (!this.stopped && gen === this.generation) this.reconnect(true)
    }, ms)
    ;(this.watchdog as unknown as { unref?: () => void }).unref?.()
  }
  private touch(gen: number): void {
    if (this.stopped || gen !== this.generation) return
    this.lastActivityAt = Date.now()
    this.armWatchdog(gen)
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
    this.connectStartedAt = Date.now()
    this.lastActivityAt = Date.now()
    this.clearWatchdog()
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    try {
      const ticket = await this.o.client.post<{ ticket: string }>('/api/v1/docs/sync-ticket', {})
      if (this.stopped || gen !== this.generation) return
      const url = this.o.client.urlOf('/api/v1/docs/stream', { ticket: ticket.ticket, after: this.cursor })
      const source = this.o.source
        ? this.o.source(url)
        : fetchSseSource(url, undefined, { onActivity: () => this.touch(gen), connectTimeoutMs: this.o.connectTimeoutMs ?? 12_000 })
      this.source = source
      this.armWatchdog(gen)
      source.addEventListener('subscribed', event => {
        if (gen !== this.generation || this.stopped) return
        this.attempt = 0
        this.touch(gen)
        let latestSeq: number | undefined
        try {
          const parsed = JSON.parse(event.data ?? '{}') as { latestSeq?: unknown }
          if (typeof parsed.latestSeq === 'number' && Number.isFinite(parsed.latestSeq)) latestSeq = parsed.latestSeq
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
    } catch { if (!this.stopped && gen === this.generation) this.reconnect() }
  }
  private reconnect(immediate = false): void {
    this.generation++; this.live = false; this.clearWatchdog(); this.source?.close(); this.source = undefined; this.o.onError?.()
    if (this.stopped || this.timer) return
    if (immediate) this.attempt = 0
    const delay = immediate ? 0 : Math.min(MAX_BACKOFF_MS, 250 * 2 ** this.attempt++)
    this.timer = setTimeout(() => { this.timer = undefined; if (!this.stopped) void this.connect() }, delay)
    ;(this.timer as unknown as { unref?: () => void }).unref?.()
  }
  stop(): void {
    this.stopped = true; this.live = false; this.generation++; this.clearWatchdog(); this.source?.close(); this.source = undefined
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (this.netTimer) clearTimeout(this.netTimer)
    this.netTimer = undefined
    this.offAppState?.(); this.offAppState = undefined
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('online', this.onOnline)
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisible)
    const conn = typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: EventTarget }).connection : undefined
    if (conn && typeof conn.removeEventListener === 'function') conn.removeEventListener('change', this.onNetChange)
  }
  get after(): number { return this.cursor }
}
