/**
 * Live session stream over SSE. Own work; protocol: packages/protocol/src/stream.ts + server/core/src/http/server.ts (GET /sessions/:id/stream).
 *
 *  - Auth: POST /stream-ticket (Bearer) -> one-shot ticket -> `EventSource(<base>/api/v1/sessions/:id/stream?ticket=…&after=seq:N)`.
 *    The long-lived token never appears in a URL. A ticket is single use, so a dropped connection is NOT left to EventSource's own
 *    auto-reconnect (it would replay the dead URL): on any error we close it and run our own loop with a fresh ticket.
 *  - Cursor: `after=seq:<last seen seq>`; the server replays the gap then goes live. Events with seq <= cursor are dropped (dedupe).
 *  - Reconnect: exponential backoff with jitter; the counter resets once the server says `subscribed`.
 *  - `snapshot_required` (cursor unrecoverable): close, ask the owner to refetch the snapshot (`onSnapshotRequired` -> new cursor), then resume.
 *  - Every frame is validated with the protocol StreamMsg schema (`validate`); invalid frames are counted and dropped.
 *  - Connection state: connecting | live | reconnecting | offline (offline = 3+ consecutive failures, or fatal auth/not-found; keeps trying unless fatal).
 */
import type { HubClient } from './client'
import { ApiError, backoffMs, AUTH_CODES, isApiError } from './client'
import type { StreamMsg } from './protocol'

export type ConnState = 'connecting' | 'live' | 'reconnecting' | 'offline' | 'auth'
export interface SseSource {
  addEventListener(type: string, cb: (ev: { data?: string; lastEventId?: string }) => void): void
  onopen: ((ev: unknown) => void) | null
  onerror: ((ev: unknown) => void) | null
  close(): void
}
export const STREAM_TYPES = ['event', 'meta', 'queue', 'reset', 'subscribed', 'snapshot_required', 'closing'] as const

export interface StreamOptions {
  client: Pick<HubClient, 'post' | 'urlOf'>
  sessionId: string
  /** Last seq already applied by the owner (from the snapshot / previous events). */
  after: number
  validate: (raw: unknown) => StreamMsg | null
  onMessage: (m: StreamMsg) => void
  onState?: (s: ConnState, info?: { error?: ApiError; attempt: number; lastLiveAt?: number }) => void
  /** Refetch the snapshot; resolve with the seq to resume from. */
  onSnapshotRequired: (reason: string, asOfSeq: number) => Promise<number>
  makeSource?: (url: string) => SseSource
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (h: unknown) => void
  random?: () => number
  /** After this many consecutive failures the state is `offline` (default 3). */
  offlineAfter?: number
}

const asApiError = (e: unknown): ApiError => (isApiError(e) ? e : new ApiError('E_NETWORK', 'hub unreachable'))

export class SessionStream {
  private readonly o: StreamOptions
  private cursor: number
  private attempt = 0
  private src: SseSource | null = null
  private timer: unknown = null
  private stopped = false
  private everLive = false
  private epoch = 0
  private lastLiveAt: number | null = null
  state: ConnState = 'connecting'
  invalid = 0
  constructor(o: StreamOptions) { this.o = o; this.cursor = o.after }

  get after(): number { return this.cursor }
  /** Owner applied events out of band (e.g. a refetched snapshot). */
  setCursor(seq: number): void { if (seq > this.cursor) this.cursor = seq }

  start(): void { this.stopped = false; void this.connect() }
  /** Resume a paused owner without opening a second stream when already active. */
  resume(): void { if (this.stopped) this.start(); else this.kick() }
  stop(): void {
    this.stopped = true; this.epoch++
    this.closeSource()
    this.clearTimer()
  }
  /** Reconnect now (e.g. the tab became visible again or the network is back). Resets backoff counter. */
  kick(): void {
    if (this.stopped || this.state === 'live') return
    this.attempt = 0
    this.clearTimer()
    void this.connect()
  }

  private clearTimer(): void {
    if (this.timer !== null) { (this.o.clearTimer ?? clearTimeout as (h: unknown) => void)(this.timer); this.timer = null }
  }
  private set(s: ConnState, error?: ApiError): void {
    if (this.state === s && !error) return
    this.state = s
    this.o.onState?.(s, { ...(error ? { error } : {}), attempt: this.attempt, ...(this.lastLiveAt !== null ? { lastLiveAt: this.lastLiveAt } : {}) })
  }
  private closeSource(): void { const s = this.src; this.src = null; if (s) { s.onopen = null; s.onerror = null; try { s.close() } catch { /* already closed */ } } }

  private schedule(delay: number): void {
    if (this.stopped) return
    this.clearTimer()
    this.timer = (this.o.setTimer ?? ((fn, ms) => setTimeout(fn, ms)))(() => { this.timer = null; void this.connect() }, delay)
  }
  private fail(error?: ApiError, immediate = false): void {
    if (this.stopped) return
    this.epoch++
    this.clearTimer()
    this.closeSource()
    // Fatal auth: stop retrying; go to dedicated 'auth' state so the UI can show a re-pair prompt.
    if (error && AUTH_CODES.has(error.code)) { this.set('auth', error); return }
    // Other fatal (session not found): stay offline and do not retry.
    if (error && (error.code === 'E_NOT_FOUND' || error.code === 'E_SESSION_NOT_FOUND')) { this.set('offline', error); return }
    this.attempt++
    this.set(this.attempt >= (this.o.offlineAfter ?? 3) ? 'offline' : 'reconnecting', error)
    this.schedule(immediate ? 0 : backoffMs(this.attempt - 1, this.o.random ?? Math.random, 500, 30_000))
  }

  private async connect(): Promise<void> {
    if (this.stopped) return
    const epoch = ++this.epoch
    this.clearTimer()
    this.closeSource()
    this.set(this.everLive || this.attempt > 0 ? 'reconnecting' : 'connecting')
    let ticket: string
    try {
      const r = await this.o.client.post<{ ticket: string }>('/api/v1/stream-ticket', { sessionId: this.o.sessionId })
      ticket = r.ticket
    } catch (e) { if (epoch === this.epoch) this.fail(asApiError(e)); return }
    if (this.stopped || epoch !== this.epoch) return
    const url = this.o.client.urlOf(`/api/v1/sessions/${encodeURIComponent(this.o.sessionId)}/stream`, { ticket, after: `seq:${this.cursor}` })
    const src = (this.o.makeSource ?? ((u) => new EventSource(u) as unknown as SseSource))(url)
    this.src = src
    src.onerror = () => { if (epoch === this.epoch) this.fail() }
    for (const type of STREAM_TYPES) {
      src.addEventListener(type, (ev) => { if (epoch === this.epoch && !this.stopped) void this.handle(ev.data, epoch) })
    }
  }

  private async handle(data: string | undefined, epoch: number): Promise<void> {
    let raw: unknown
    try { raw = JSON.parse(data ?? '') } catch { this.invalid++; return }
    const m = this.o.validate(raw)
    if (!m) { this.invalid++; return }
    switch (m.type) {
      case 'event':
        if (m.event.seq <= this.cursor) return              // dedupe (replay overlap)
        this.cursor = m.event.seq
        this.o.onMessage(m); return
      case 'subscribed':
        this.attempt = 0; this.everLive = true; this.lastLiveAt = Date.now(); this.set('live'); this.o.onMessage(m); return
      case 'snapshot_required': {
        if (epoch !== this.epoch) return
        const recoveryEpoch = ++this.epoch
        this.clearTimer()
        this.closeSource()
        try {
          const seq = await this.o.onSnapshotRequired(m.reason, m.asOfSeq)
          if (this.stopped || recoveryEpoch !== this.epoch) return
          this.cursor = seq
          this.attempt = Math.min(this.attempt, 1)
          void this.connect()
        } catch (e) { if (recoveryEpoch === this.epoch) this.fail(isApiError(e) ? e : undefined) }
        return
      }
      case 'closing':
        if (epoch !== this.epoch) return
        this.o.onMessage(m)
        if (epoch === this.epoch) this.fail(undefined, m.reason === 'client_gone')
        return
      case 'reset': {
        if (epoch !== this.epoch) return
        const recoveryEpoch = ++this.epoch
        this.clearTimer()
        this.closeSource()
        try {
          const seq = await this.o.onSnapshotRequired('reset', m.resetSeq)
          if (this.stopped || recoveryEpoch !== this.epoch) return
          this.cursor = seq
          this.attempt = Math.min(this.attempt, 1)
          this.o.onMessage(m)
          void this.connect()
        } catch (e) { if (recoveryEpoch === this.epoch) this.fail(isApiError(e) ? e : undefined) }
        return
      }
      default:
        this.o.onMessage(m)
    }
  }
}

export interface FetchSseOptions {
  fetchFn?: typeof fetch
  /** Extra request headers (the whole-shell mux authenticates with `Authorization`, not a URL ticket). */
  headers?: Record<string, string>
  /** Caller abort (unmount / page hidden). */
  signal?: AbortSignal
  /** Called on open and on every incoming chunk (including SSE comments/heartbeats) for liveness watchdogs. */
  onActivity?: () => void
  /** Called once HTTP 200 headers arrive (exposes optional server replay cursor and active stream id for probing). */
  onOpen?: (info: { cursor?: string; streamId?: string }) => void
  /** Called if the server also delivers `streamId` / `cursor` in SSE comment lines (fallback when reverse proxies strip custom response headers). */
  onStreamMeta?: (info: { cursor?: string; streamId?: string }) => void
  /** Abort the initial HTTP handshake if response headers do not arrive within this many ms. */
  connectTimeoutMs?: number
}

export interface FetchSseHandle {
  /** false = the request itself failed (status 0 = transport error); `source` then already fired `onerror`. */
  ok: boolean
  status: number
  /** Optional server-provided replay cursor header (`x-sse-cursor`) from the initial handshake. */
  cursor?: string
  /** Optional server-provided stream id header (`x-sse-stream-id`) used for active end-to-end probes. */
  streamId?: string
  source: SseSource
  close(): void
}

interface SourceBase {
  source: SseSource
  listeners: Map<string, ((ev: { data?: string; lastEventId?: string }) => void)[]>
  ctl: AbortController
  release: () => void
  setReader: (reader: ReadableStreamDefaultReader<Uint8Array> | undefined) => void
}

const YIELD_EVERY_FRAMES = 48
const yieldToMain = (): Promise<void> => new Promise((resolve) => {
  const t = setTimeout(resolve, 0)
  ;(t as unknown as { unref?: () => void }).unref?.()
})

/** A ready-to-use source: listeners can be attached synchronously, before the HTTP request resolves. */
function makeSource(signal?: AbortSignal): SourceBase {
  const ctl = new AbortController()
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const cancelReader = (): void => {
    const r = activeReader
    activeReader = undefined
    if (r && typeof r.cancel === 'function') {
      try { void r.cancel().catch(() => {}) } catch { /* ignore */ }
    }
  }
  const onAbort = (): void => { cancelReader(); ctl.abort() }
  signal?.addEventListener('abort', onAbort, { once: true })
  const listeners = new Map<string, ((ev: { data?: string; lastEventId?: string }) => void)[]>()
  const release = (): void => { activeReader = undefined; signal?.removeEventListener('abort', onAbort) }
  const source: SseSource = {
    onopen: null, onerror: null,
    addEventListener: (t, cb) => { listeners.set(t, [...(listeners.get(t) ?? []), cb]) },
    close: () => { cancelReader(); release(); ctl.abort() },
  }
  return {
    source,
    listeners,
    ctl,
    release,
    setReader: (r) => {
      activeReader = r
      if (r && ctl.signal.aborted) cancelReader()
    },
  }
}

async function pump(base: SourceBase, url: string, f: typeof fetch, headers: Record<string, string> | undefined, o: Pick<FetchSseOptions, 'onActivity' | 'onOpen' | 'onStreamMeta' | 'connectTimeoutMs'> = {}): Promise<{ ok: boolean; status: number; cursor?: string; streamId?: string }> {
  let res: Response
  let connectTimer: ReturnType<typeof setTimeout> | undefined
  if (o.connectTimeoutMs && o.connectTimeoutMs > 0) {
    connectTimer = setTimeout(() => base.ctl.abort(), o.connectTimeoutMs)
    ;(connectTimer as unknown as { unref?: () => void }).unref?.()
  }
  try {
    res = await f(url, { headers: { accept: 'text/event-stream', ...(headers ?? {}) }, signal: base.ctl.signal, cache: 'no-store' })
  } catch {
    if (connectTimer) clearTimeout(connectTimer)
    base.release()
    base.source.onerror?.({})
    return { ok: false, status: 0 }
  }   // transport failure: no status; source reports the error
  if (connectTimer) clearTimeout(connectTimer)
  if (!res.ok || !res.body) {
    if (res.body && typeof res.body.cancel === 'function') {
      try { void res.body.cancel().catch(() => {}) } catch { /* ignore */ }
    }
    base.release()
    base.source.onerror?.({})
    return { ok: false, status: res.status }
  }
  const cursorHeader = res.headers?.get?.('x-sse-cursor')?.trim() || undefined
  const streamIdHeader = res.headers?.get?.('x-sse-stream-id')?.trim() || undefined
  o.onOpen?.({ ...(cursorHeader ? { cursor: cursorHeader } : {}), ...(streamIdHeader ? { streamId: streamIdHeader } : {}) })
  o.onActivity?.()
  void (async () => {
    // Yield to the next macrotask so all async callers awaiting `openFetchSse` finish attaching `onerror` and event listeners before reading begins.
    await new Promise<void>((resolve) => {
      if (base.ctl.signal.aborted) { resolve(); return }
      const onDone = () => { clearTimeout(t); resolve() }
      const t = setTimeout(() => { base.ctl.signal.removeEventListener('abort', onDone); resolve() }, 0)
      ;(t as unknown as { unref?: () => void }).unref?.()
      base.ctl.signal.addEventListener('abort', onDone, { once: true })
    })
    if (base.ctl.signal.aborted) {
      if (res.body && typeof res.body.cancel === 'function') {
        try { void res.body.cancel().catch(() => {}) } catch { /* ignore */ }
      }
      base.release()
      return
    }
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      base.source.onopen?.({})
      const dec = new TextDecoder(); let buf = ''
      const feed = async (chunk: Uint8Array): Promise<void> => {
        o.onActivity?.()
        buf += dec.decode(chunk, { stream: true })
        if (buf.includes('\r')) buf = buf.replace(/\r\n/g, '\n')
        let i: number
        let dispatched = 0
        while ((i = buf.indexOf('\n\n')) >= 0) {
          if (base.ctl.signal.aborted) return
          const frame = buf.slice(0, i); buf = buf.slice(i + 2)
          let type = 'message', id = '', data = ''
          for (const line of frame.split('\n')) {
            if (line.startsWith(':')) {
              const comment = line.slice(1).trim()
              if (comment.startsWith('stream-id ')) {
                const sid = comment.slice('stream-id '.length).trim()
                if (sid) o.onStreamMeta?.({ streamId: sid })
              } else if (comment.startsWith('cursor ')) {
                const cur = comment.slice('cursor '.length).trim()
                if (cur) o.onStreamMeta?.({ cursor: cur })
              }
              continue
            }
            if (line.startsWith('event:')) type = line.slice(6).trim()
            else if (line.startsWith('id:')) id = line.slice(3).trim()
            else if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).replace(/^ /, '')
          }
          for (const cb of base.listeners.get(type) ?? []) cb({ data, lastEventId: id })
          dispatched++
          if (dispatched >= YIELD_EVERY_FRAMES && buf.includes('\n\n')) {
            dispatched = 0
            await yieldToMain()
            if (base.ctl.signal.aborted) return
          }
        }
      }
      const body = res.body as ReadableStream<Uint8Array> & Partial<AsyncIterable<Uint8Array>>
      if (typeof body.getReader === 'function') {
        reader = body.getReader()
        base.setReader(reader)
        for (;;) {
          const { value, done } = await reader.read()
          if (done || base.ctl.signal.aborted) break
          if (value) await feed(value)
        }
      } else {
        for await (const chunk of body as AsyncIterable<Uint8Array>) {
          if (base.ctl.signal.aborted) break
          await feed(chunk)
        }
      }
      if (!base.ctl.signal.aborted) base.source.onerror?.({})
    } catch { if (!base.ctl.signal.aborted) base.source.onerror?.({}) }
    finally {
      base.setReader(undefined)
      if (reader) {
        if (base.ctl.signal.aborted && typeof reader.cancel === 'function') {
          try { void reader.cancel().catch(() => {}) } catch { /* ignore */ }
        }
        try { reader.releaseLock() } catch { /* already released */ }
      }
      base.release()
    }
  })()
  return { ok: true, status: res.status, ...(cursorHeader ? { cursor: cursorHeader } : {}), ...(streamIdHeader ? { streamId: streamIdHeader } : {}) }
}

/** One fetch-based SSE exchange for callers that need the HTTP status (auth detection) before reading frames. */
export async function openFetchSse(url: string, o: FetchSseOptions = {}): Promise<FetchSseHandle> {
  const base = makeSource(o.signal)
  const { ok, status, cursor, streamId } = await pump(base, url, o.fetchFn ?? fetch, o.headers, o)
  if (!ok) base.source.close()
  return { ok, status, ...(cursor ? { cursor } : {}), ...(streamId ? { streamId } : {}), source: base.source, close: () => base.source.close() }
}

/** Minimal fetch-based SSE source (EventSource replacement). Listeners may be attached synchronously. */
export function fetchSseSource(url: string, fetchFn: typeof fetch = fetch, o: Omit<FetchSseOptions, 'fetchFn'> = {}): SseSource {
  const base = makeSource(o.signal)
  void pump(base, url, fetchFn, o.headers, o)
  return base.source
}
