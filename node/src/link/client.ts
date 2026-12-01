/**
 * Hub link: ONE WebSocket per device, token auth, bidirectional RPC + events (architecture §3 decision 1). Own work.
 *
 *  - pairing: `pair(code)` -> `core.pair` -> device token stored via TokenStore (never logged)
 *  - connect: `core.hello` with the NodeHello declaration; resume cursors come back and prune the outbox
 *  - events: `emit(draft)` -> disk outbox -> `core.events.append` batches; re-sent idempotently via `source` after a reconnect
 *  - reconnect: exponential backoff with full jitter; token revoked / pairing invalid stop the loop
 *  - hub -> node requests: ONLY methods catalogued as hub_to_device AND registered via `handle()`. `node.tool.call` is further
 *    restricted to tools declared in the current NodeHello. The node never executes a command line sent by the hub.
 *  - side-effecting calls: results are kept in a ledger keyed by idempotencyKey / request id; a replayed request is answered
 *    from the ledger (executed once) and results of calls whose connection dropped are re-announced after the next hello
 *    (`core.call.settled` notification, an additive method receivers may ignore) -> hub resolves E_OUTCOME_UNKNOWN.
 */
import { WebSocket } from 'ws'
import {
  PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS, METHODS, NOTIFICATIONS, LIMITS, FEATURES,
  decodeFrame, encodeFrame, parseRequest, parseResult, makeError, ProtocolError, describeFrame,
  type Frame, type NodeHello, type SessionEventDraft, type ErrorObject, type HelloResult, type PairResult, type DeviceInfo, type MethodName, type NotificationName,
} from '@anywhereai/protocol'
import { Outbox, outboxEventKey } from './outbox.ts'
import { backoffDelay } from './backoff.ts'
import { sanitizeSessionEventDraft } from './sanitize.ts'
import type { TokenStore } from './token-store.ts'

export type LinkState = 'idle' | 'connecting' | 'online' | 'backoff' | 'revoked' | 'stopped'
export type Handler = (params: never, ctx: { requestId: string; idempotencyKey?: string | undefined }) => Promise<unknown> | unknown

export interface HubLinkOptions {
  url: string
  store: TokenStore
  device: DeviceInfo
  /** Builds the declaration for each hello (so capability changes are picked up on reconnect). */
  hello: () => NodeHello
  outbox?: Outbox
  clientVersion?: string
  /** Structured, secret-free logging. */
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void
  random?: () => number
  backoff?: { baseMs?: number; capMs?: number }
  /** Called after each successful hello with the resume cursors. */
  onCursors?: (cursors: HelloResult['cursors']) => void
  /** Called after each successful hello with the whole result (used to adopt the hub's node-revision watermark). */
  onHello?: (result: HelloResult) => void
  /** Called after `flush()` delivers queued outbox batches and empties the outbox. */
  onOutboxDrained?: (sessionIds: string[]) => void
  onState?: (s: LinkState) => void
  onRevoked?: () => void
  /** Test hook: extra WebSocket options. */
  wsOptions?: ConstructorParameters<typeof WebSocket>[2]
  requestTimeoutMs?: number
}

interface Pending { method: string; resolve: (v: unknown) => void; reject: (e: unknown) => void; timer: NodeJS.Timeout | undefined; sideEffects: boolean }
interface Settled { id: string; method: string; idempotencyKey?: string | undefined; ok: boolean; result?: unknown; error?: ErrorObject; at: number }

const LEDGER_MAX = 500
const OUTBOX_BATCH_MAX_BYTES = 768 * 1024

export class HubLink {
  private ws: WebSocket | undefined
  private st: LinkState = 'idle'
  private attempt = 0
  private reconnectTimer: NodeJS.Timeout | undefined
  private hbTimer: NodeJS.Timeout | undefined
  private flushRetryTimer: NodeJS.Timeout | undefined
  private flushAttempt = 0
  private nextId = 0
  private readonly pending = new Map<string, Pending>()
  private readonly handlers = new Map<string, Handler>()
  private readonly notifHandlers = new Map<string, (params: unknown) => void>()
  private readonly ledger = new Map<string, Settled>()
  private readonly socketIds = new WeakMap<WebSocket, number>()
  private nextSocketId = 0
  private inflight = new Set<string>()
  private unsent: Settled[] = []
  private flushPromise: Promise<void> | undefined
  private notFoundAttempts = new Map<string, { count: number; firstAt: number }>()
  private internalErrors = new Map<string, { count: number; firstAt: number; ackSeq: number; probedBisect: boolean }>()
  private singleInternalErrors = new Map<string, { count: number; firstAt: number; ackSeq: number; provenHealthy: boolean }>()
  private sessionStalledSince = new Map<string, number>()
  private appendAckSeq = 0
  private hello_: HelloResult | undefined
  private helloRevision = 0
  private stopped = false
  readonly outbox: Outbox
  private readonly o: HubLinkOptions

  constructor(o: HubLinkOptions) {
    this.o = o
    this.outbox = o.outbox ?? new Outbox()
  }

  state(): LinkState { return this.st }
  helloResult(): HelloResult | undefined { return this.hello_ }
  private setState(s: LinkState): void { if (this.st !== s) { this.st = s; this.o.onState?.(s) } }
  private log(level: 'debug' | 'info' | 'warn' | 'error', msg: string, f?: Record<string, unknown>): void { this.o.log?.(level, msg, f) }

  /** Register a handler for a hub -> device method. Only catalogued `node.*` methods are accepted. */
  handle<M extends MethodName>(method: M, fn: Handler): void {
    if (METHODS[method].direction !== 'hub_to_device') throw new Error(`${method} is not a hub->device method`)
    this.handlers.set(method, fn)
  }

  /** Register a handler for a hub -> device notification (fire-and-forget). */
  onNotification<N extends NotificationName>(method: N, fn: (params: unknown) => void): void {
    if (NOTIFICATIONS[method].direction !== 'hub_to_device') throw new Error(`${method} is not a hub->device notification`)
    this.notifHandlers.set(method, fn)
  }

  // ── pairing ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Exchange a one-time pairing code for a device token and store it. Opens its own short-lived socket. */
  async pair(pairingCode: string): Promise<PairResult> {
    const ws = await this.open()
    ws.on('message', (data) => { this.onMessage(ws, typeof data === 'string' ? data : (data as Buffer).toString('utf8')) })
    try {
      const res = await this.rawRequest(ws, 'core.pair', { protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS], pairingCode, device: this.o.device, client: { kind: 'node', name: 'anywhereai-node', version: this.o.clientVersion ?? '0.1.0' } })
      const parsed = parseResult('core.pair', res)
      if (!parsed.ok) throw new ProtocolError('E_VALIDATION', 'invalid pair result')
      this.o.store.save({ deviceId: parsed.value.deviceId, deviceToken: parsed.value.deviceToken, tokenId: parsed.value.tokenId, hubUrl: this.o.url })
      return parsed.value
    } finally { ws.close() }
  }

  // ── lifecycle ────────────────────────────────────────────────────────────────────────────────────────────────────
  start(): void {
    if (this.stopped) return
    if (this.st === 'connecting' || this.st === 'online') return
    void this.connectOnce()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.setState('stopped')
    clearTimeout(this.reconnectTimer); clearInterval(this.hbTimer); clearTimeout(this.flushRetryTimer)
    this.flushRetryTimer = undefined
    this.flushAttempt = 0
    this.sessionStalledSince.clear()
    this.failPending(new ProtocolError('E_DEVICE_OFFLINE', 'link stopped'))
    const ws = this.ws
    this.ws = undefined
    if (ws && ws.readyState === WebSocket.OPEN) await new Promise<void>((r) => { ws.once('close', () => { r() }); ws.close(1000, 'bye') })
  }

  /** Test/ops hook: drop the socket without stopping (reconnect logic takes over). */
  forceDisconnect(): void { this.ws?.terminate() }

  private open(): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.o.url, { maxPayload: LIMITS.maxFrameBytes, ...this.o.wsOptions })
      ws.once('open', () => { resolve(ws) })
      ws.once('error', (e) => { reject(e) })
    })
  }

  private async connectOnce(): Promise<void> {
    const creds = this.o.store.load()
    if (creds === undefined) { this.log('warn', 'no device token: pair first'); this.setState('idle'); return }
    this.setState('connecting')
    let ws: WebSocket
    try { ws = await this.open() } catch (e) { this.log('warn', 'connect failed', { error: String((e as Error).message) }); this.scheduleReconnect(); return }
    this.ws = ws
    this.socketIds.set(ws, ++this.nextSocketId)
    ws.on('message', (data) => { this.onMessage(ws, typeof data === 'string' ? data : (data as Buffer).toString('utf8')) })
    ws.on('close', () => { this.onClose(ws) })
    ws.on('error', () => { /* close follows */ })
    try {
      const node = this.o.hello()
      this.helloRevision = node.revision
      const res = await this.rawRequest(ws, 'core.hello', {
        protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS], deviceToken: creds.deviceToken,
        client: { kind: 'node', name: 'anywhereai-node', version: this.o.clientVersion ?? '0.1.0' },
        features: [FEATURES.eventsAfter, FEATURES.lease, FEATURES.deliver, FEATURES.idempotency], node,
      })
      const parsed = parseResult('core.hello', res)
      if (!parsed.ok) throw new ProtocolError('E_VALIDATION', 'invalid hello result')
      this.hello_ = parsed.value
    } catch (e) {
      const code = e instanceof ProtocolError ? e.code : undefined
      if (code === 'E_TOKEN_REVOKED' || code === 'E_UNAUTHENTICATED') { this.revoke(); ws.close(); return }
      this.log('warn', 'hello failed', { code })
      ws.terminate()
      return
    }
    this.attempt = 0
    this.flushAttempt = 0
    this.notFoundAttempts.clear()
    this.internalErrors.clear()
    this.singleInternalErrors.clear()
    this.sessionStalledSince.clear()
    clearTimeout(this.flushRetryTimer)
    this.flushRetryTimer = undefined
    this.setState('online')
    this.o.onHello?.(this.hello_)
    this.o.onCursors?.(this.hello_.cursors)
    for (const c of this.hello_.cursors) if (c.lastSource) this.outbox.pruneToCursor(c.sessionId, c.lastSource)
    clearInterval(this.hbTimer)
    const hb = Math.max(1_000, this.hello_.heartbeatMs)
    let missed = 0
    this.hbTimer = setInterval(() => {
      if (ws !== this.ws) return
      if (missed >= 2) { this.log('warn', 'heartbeat lost'); ws.terminate(); return }
      missed++
      void this.request('core.ping', { t: Date.now() }, { timeoutMs: hb }).then(() => { missed = 0 }, () => { /* counted */ })
    }, hb)
    this.hbTimer.unref()
    void this.announceSettled(ws)
    void this.flush()
  }

  private onClose(ws: WebSocket): void {
    if (ws !== this.ws) return
    this.ws = undefined
    clearInterval(this.hbTimer)
    clearTimeout(this.flushRetryTimer)
    this.flushRetryTimer = undefined
    this.sessionStalledSince.clear()
    this.failPending(new ProtocolError('E_OUTCOME_UNKNOWN', 'connection lost; outcome must be verified'))
    if (this.stopped || this.st === 'revoked') return
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.stopped) return
    this.setState('backoff')
    const d = backoffDelay(this.attempt++, { ...this.o.backoff, ...(this.o.random ? { random: this.o.random } : {}) })
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => { void this.connectOnce() }, d)
    this.reconnectTimer.unref()
  }

  private revoke(): void {
    this.o.store.clear()
    this.setState('revoked')
    this.stopped = true
    this.o.onRevoked?.()
  }

  // ── requests (device -> hub) ─────────────────────────────────────────────────────────────────────────────────────
  private rawRequest(ws: WebSocket, method: MethodName, params: unknown, idempotencyKey?: string, timeoutMs?: number): Promise<unknown> {
    const id = `n${String(++this.nextId)}`
    return new Promise((resolve, reject) => {
      const sideEffects = METHODS[method].sideEffects
      const timer = setTimeout(() => { this.pending.delete(id); reject(new ProtocolError(sideEffects ? 'E_OUTCOME_UNKNOWN' : 'E_TIMEOUT', `${method} timed out`)) }, timeoutMs ?? this.o.requestTimeoutMs ?? 30_000)
      timer.unref()
      this.pending.set(id, { method, resolve, reject, timer, sideEffects })
      try {
        ws.send(encodeFrame({ type: 'request', id, method, params: params as never, ...(idempotencyKey ? { idempotencyKey } : {}) }))
      } catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e) }
    })
  }

  /** Call a hub method on the live connection. Rejects with E_DEVICE_OFFLINE when not connected, E_OUTCOME_UNKNOWN for side effects lost mid-flight. */
  request(method: MethodName, params: unknown, opts: { timeoutMs?: number; idempotencyKey?: string } = {}): Promise<unknown> {
    const ws = this.ws
    if (ws === undefined || ws.readyState !== WebSocket.OPEN || this.st !== 'online') return Promise.reject(new ProtocolError('E_DEVICE_OFFLINE', 'not connected to the hub'))
    return this.rawRequest(ws, method, params, opts.idempotencyKey, opts.timeoutMs)
  }

  private failPending(err: ProtocolError): void {
    for (const [id, p] of [...this.pending]) {
      clearTimeout(p.timer)
      this.pending.delete(id)
      p.reject(p.sideEffects ? new ProtocolError('E_OUTCOME_UNKNOWN', `${p.method}: connection lost; outcome must be verified, not retried`) : err)
    }
  }

  /** Fire-and-forget notification to the hub; silently dropped while offline (state notifications are re-sent in full on reconnect). */
  notify(method: string, params: unknown): boolean {
    const ws = this.ws
    if (ws === undefined || ws.readyState !== WebSocket.OPEN || this.st !== 'online') return false
    try { ws.send(encodeFrame({ type: 'notification', method, params: params as never })); return true } catch { return false }
  }

  // ── events ───────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Queue an event for the hub. Durable on disk (when the outbox has a file) before this returns. */
  emit(draft: SessionEventDraft): void {
    this.outbox.add(sanitizeSessionEventDraft(draft))
    void this.flush()
  }

  private scheduleFlushRetry(): void {
    if (this.stopped || this.st !== 'online' || this.flushRetryTimer !== undefined || this.outbox.size() === 0) return
    const delay = backoffDelay(this.flushAttempt++, {
      baseMs: 250,
      capMs: 10_000,
      minMs: 100,
      ...(this.o.random ? { random: this.o.random } : {}),
    })
    this.flushRetryTimer = setTimeout(() => {
      this.flushRetryTimer = undefined
      void this.flush()
    }, delay)
    this.flushRetryTimer.unref()
  }

  /** Re-run the outbox against the hub (also called after hello). Concurrent callers await the in-flight pass. */
  async flush(): Promise<void> {
    if (this.flushPromise !== undefined) return this.flushPromise
    if (this.st !== 'online') return
    const p = this.runFlush().finally(() => {
      if (this.flushPromise === p) this.flushPromise = undefined
      if (!this.stopped && this.st === 'online' && this.outbox.size() > 0 && this.flushRetryTimer === undefined) {
        void this.flush()
      }
    })
    this.flushPromise = p
    return p
  }

  /** Milliseconds a session's outbox flush has been stalled while online (0 when healthy/draining). */
  outboxStalledMs(sessionId: string, now = Date.now()): number {
    if (this.st !== 'online' || !this.outbox.hasSession(sessionId)) return 0
    const since = this.sessionStalledSince.get(sessionId)
    return since === undefined ? 0 : Math.max(0, now - since)
  }

  private markSessionStalled(sessionId: string, now: number): void {
    if (!this.sessionStalledSince.has(sessionId)) this.sessionStalledSince.set(sessionId, now)
  }

  private async runFlush(): Promise<void> {
    if (this.st !== 'online') return
    clearTimeout(this.flushRetryTimer)
    this.flushRetryTimer = undefined
    let batchMax: number = LIMITS.maxBatchEvents
    let batchBytes: number = OUTBOX_BATCH_MAX_BYTES
    let retryNeeded = false
    const drainedSessions = new Set<string>()
    const deferredSessions = new Set<string>()
    try {
      for (;;) {
        const rawBatch = this.outbox.nextBatch(batchMax, batchBytes, deferredSessions)
        if (rawBatch === undefined) {
          if (!retryNeeded) this.flushAttempt = 0
          break
        }
        // If the head draft already failed individually with E_INTERNAL, probe it alone first rather than re-bisecting.
        const headDraft = rawBatch.drafts[0]!
        const batch = rawBatch.drafts.length > 1 && this.singleInternalErrors.has(outboxEventKey(headDraft))
          ? { sessionId: rawBatch.sessionId, drafts: [headDraft] }
          : rawBatch
        try {
          await this.request('core.events.append', { sessionId: batch.sessionId, events: batch.drafts })
          this.outbox.ack(batch.drafts)
          this.appendAckSeq += 1
          this.notFoundAttempts.delete(batch.sessionId)
          this.internalErrors.delete(batch.sessionId)
          this.sessionStalledSince.delete(batch.sessionId)
          for (const d of batch.drafts) this.singleInternalErrors.delete(outboxEventKey(d))
          drainedSessions.add(batch.sessionId)
          this.flushAttempt = 0
          batchMax = LIMITS.maxBatchEvents
          batchBytes = OUTBOX_BATCH_MAX_BYTES
        } catch (e) {
          if (e instanceof ProtocolError && e.code === 'E_FORBIDDEN') {
            // Permanent per-session authorization rejection: drop only this session's drafts so sibling sessions flush.
            const removed = this.outbox.dropSession(batch.sessionId)
            this.notFoundAttempts.delete(batch.sessionId)
            this.internalErrors.delete(batch.sessionId)
            this.sessionStalledSince.delete(batch.sessionId)
            this.log('error', 'hub permanently rejected outbox session; dropped to unblock outbox', {
              sessionId: batch.sessionId,
              code: e.code,
              dropped: removed,
              message: e.message,
            })
            batchMax = LIMITS.maxBatchEvents
            batchBytes = OUTBOX_BATCH_MAX_BYTES
            continue
          }
          if (e instanceof ProtocolError && e.code === 'E_SESSION_NOT_FOUND') {
            // A brand-new session can emit early adapter events (e.g. `commands_updated`/`mode_changed`) milliseconds
            // BEFORE Hub finishes `store.upsertSession` after `node.session.open`. Defer this session within the
            // current pass (so sibling sessions STILL flush immediately with ZERO head-of-line blocking!), retry over
            // a short grace window, and only drop once repeated attempts confirm the session is truly gone.
            const now = Date.now()
            const prev = this.notFoundAttempts.get(batch.sessionId) ?? { count: 0, firstAt: now }
            const next = { count: prev.count + 1, firstAt: prev.firstAt }
            this.notFoundAttempts.set(batch.sessionId, next)
            if ((next.count >= 4 && now - next.firstAt >= 3_000) || next.count >= 6) {
              const removed = this.outbox.dropSession(batch.sessionId)
              this.notFoundAttempts.delete(batch.sessionId)
              this.internalErrors.delete(batch.sessionId)
              this.sessionStalledSince.delete(batch.sessionId)
              this.log('error', 'hub permanently rejected missing outbox session; dropped to unblock outbox', {
                sessionId: batch.sessionId,
                code: e.code,
                attempts: next.count,
                dropped: removed,
                message: e.message,
              })
            } else {
              this.markSessionStalled(batch.sessionId, now)
              deferredSessions.add(batch.sessionId)
              retryNeeded = true
            }
            batchMax = LIMITS.maxBatchEvents
            batchBytes = OUTBOX_BATCH_MAX_BYTES
            continue
          }
          if (e instanceof ProtocolError && e.code === 'E_VALIDATION') {
            // Never drop valid sibling events (e.g. tool_call_input / app_request) when one draft in the batch is invalid:
            // bisect down to the single offending draft so only that record is dropped and logged with full diagnostics.
            if (batch.drafts.length > 1) {
              batchMax = Math.max(1, Math.floor(batch.drafts.length / 2))
              continue
            }
            const bad = batch.drafts[0]
            this.log('error', 'hub rejected an outbox event; dropped', {
              sessionId: batch.sessionId,
              kind: bad?.kind,
              source: bad?.source,
              message: e.message,
              ...(e.details !== undefined ? { details: e.details } : {}),
            })
            this.outbox.ack(batch.drafts)
            if (bad) this.singleInternalErrors.delete(outboxEventKey(bad))
            this.internalErrors.delete(batch.sessionId)
            this.sessionStalledSince.delete(batch.sessionId)
            drainedSessions.add(batch.sessionId)
            batchMax = LIMITS.maxBatchEvents
            batchBytes = OUTBOX_BATCH_MAX_BYTES
            continue
          }
          const payloadTooLarge =
            (e instanceof RangeError && e.message === 'E_PAYLOAD_TOO_LARGE') ||
            (e instanceof ProtocolError && e.code === 'E_PAYLOAD_TOO_LARGE')
          if (payloadTooLarge) {
            if (batch.drafts.length > 1) {
              batchBytes = Math.max(1, Math.floor(batchBytes / 2))
              batchMax = Math.max(1, Math.floor(batch.drafts.length / 2))
              continue
            }
            const bad = batch.drafts[0]
            this.log('error', 'oversized outbox event exceeds maxFrameBytes; dropped', {
              sessionId: batch.sessionId,
              kind: bad?.kind,
            })
            this.outbox.ack(batch.drafts)
            if (bad) this.singleInternalErrors.delete(outboxEventKey(bad))
            this.internalErrors.delete(batch.sessionId)
            this.sessionStalledSince.delete(batch.sessionId)
            drainedSessions.add(batch.sessionId)
            batchMax = LIMITS.maxBatchEvents
            batchBytes = OUTBOX_BATCH_MAX_BYTES
            continue
          }
          if (e instanceof ProtocolError && e.code === 'E_INTERNAL' && this.st === 'online') {
            // Isolate per-session E_INTERNAL failures so one poisoned event/session can never head-of-line block
            // sibling sessions on the same device. Never drop during a hub-wide DB outage: only quarantine a single
            // isolated event after repeated failures when another append succeeded strictly after it started failing.
            const now = Date.now()
            const prev = this.internalErrors.get(batch.sessionId) ?? { count: 0, firstAt: now, ackSeq: this.appendAckSeq, probedBisect: false }
            const next = { count: prev.count + 1, firstAt: prev.firstAt, ackSeq: prev.ackSeq, probedBisect: prev.probedBisect }
            this.internalErrors.set(batch.sessionId, next)
            this.markSessionStalled(batch.sessionId, now)
            const hubHealthySinceFail = this.appendAckSeq > next.ackSeq

            if (batch.drafts.length > 1 && (hubHealthySinceFail || (next.count >= 2 && !next.probedBisect))) {
              batchMax = Math.max(1, Math.floor(batch.drafts.length / 2))
              continue
            }

            if (batch.drafts.length === 1) {
              next.probedBisect = true
              const bad = batch.drafts[0]!
              const badKey = outboxEventKey(bad)
              const prevSingle = this.singleInternalErrors.get(badKey) ?? { count: 0, firstAt: now, ackSeq: this.appendAckSeq, provenHealthy: false }
              const provenHealthy = prevSingle.provenHealthy
                || this.appendAckSeq > prevSingle.ackSeq
                || this.appendAckSeq > next.ackSeq
              const nextSingle = { count: prevSingle.count + 1, firstAt: prevSingle.firstAt, ackSeq: prevSingle.ackSeq, provenHealthy }
              this.singleInternalErrors.set(badKey, nextSingle)
              if (nextSingle.provenHealthy && nextSingle.count >= 3) {
                this.outbox.quarantine(batch.drafts, {
                  reason: 'repeated_internal_error_while_hub_healthy',
                  code: e.code,
                  message: e.message,
                })
                this.singleInternalErrors.delete(badKey)
                this.internalErrors.delete(batch.sessionId)
                this.sessionStalledSince.delete(batch.sessionId)
                drainedSessions.add(batch.sessionId)
                this.log('error', 'hub repeatedly failed with E_INTERNAL on single outbox event while healthy; quarantined to unblock outbox', {
                  sessionId: batch.sessionId,
                  kind: bad.kind,
                  source: bad.source,
                  attempts: nextSingle.count,
                  message: e.message,
                })
                batchMax = LIMITS.maxBatchEvents
                batchBytes = OUTBOX_BATCH_MAX_BYTES
                continue
              }
            }

            if (next.count === 1 || next.count % 5 === 0) {
              this.log('warn', 'hub returned E_INTERNAL for outbox batch; deferring session to avoid blocking siblings', {
                sessionId: batch.sessionId,
                attempts: next.count,
                batchSize: batch.drafts.length,
                firstKind: batch.drafts[0]?.kind,
                firstSource: batch.drafts[0]?.source,
                message: e.message,
              })
            }
            deferredSessions.add(batch.sessionId)
            retryNeeded = true
            batchMax = LIMITS.maxBatchEvents
            batchBytes = OUTBOX_BATCH_MAX_BYTES
            continue
          }
          // Transient error (e.g. E_TIMEOUT while link is still online): keep events in outbox and retry with backoff.
          if (this.st === 'online') {
            this.markSessionStalled(batch.sessionId, Date.now())
            if (this.flushAttempt === 0 || this.flushAttempt % 5 === 0) {
              this.log('warn', 'outbox append failed; will retry', {
                sessionId: batch.sessionId,
                code: e instanceof ProtocolError ? e.code : 'UNKNOWN',
                message: e instanceof Error ? e.message : String(e),
                batchSize: batch.drafts.length,
                firstKind: batch.drafts[0]?.kind,
                firstSource: batch.drafts[0]?.source,
              })
            }
          }
          retryNeeded = true
          break
        }
      }
    } finally {
      if (this.st === 'online' && drainedSessions.size > 0) {
        const fullyDrained = [...drainedSessions].filter((sid) => !this.outbox.hasSession(sid))
        if (fullyDrained.length > 0) {
          try { this.o.onOutboxDrained?.(fullyDrained) } catch { /* ignore */ }
        }
      }
      if (retryNeeded && this.st === 'online' && this.outbox.size() > 0) {
        this.scheduleFlushRetry()
      }
    }
  }

  // ── requests (hub -> device) ─────────────────────────────────────────────────────────────────────────────────────
  private onMessage(ws: WebSocket, text: string): void {
    const d = decodeFrame(text)
    if (!d.ok) { this.log('warn', 'bad frame', { code: d.error.code }); return }
    const f: Frame = d.value
    if (f.type === 'response') {
      const p = this.pending.get(f.id)
      if (p === undefined) return
      clearTimeout(p.timer); this.pending.delete(f.id)
      if (f.ok) p.resolve(f.result)
      else p.reject(new ProtocolError(f.error.code as never, f.error.message, f.error.details as never))
      return
    }
    if (f.type === 'notification') {
      if (f.method === 'node.auth.revoked') { this.log('warn', 'token revoked by hub'); this.revoke(); ws.close() }
      else if (f.method === 'node.hub.closing') { this.log('info', 'hub closing') }
      else {
        const nh = this.notifHandlers.get(f.method)
        if (nh) {
          try { nh(f.params) } catch (e) { this.log('warn', 'notification handler failed', { method: f.method, error: String((e as Error).message) }) }
        }
      }
      return
    }
    void this.handleRequest(ws, f)
  }

  private respond(ws: WebSocket, id: string, ok: true, result: unknown): void
  private respond(ws: WebSocket, id: string, ok: false, error: ErrorObject): void
  private respond(ws: WebSocket, id: string, ok: boolean, payload: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(encodeFrame(ok ? { type: 'response', id, ok: true, result: payload as never } : { type: 'response', id, ok: false, error: payload as ErrorObject }))
    } catch (e) {
      const errMsg = String((e as Error).message)
      this.log('error', 'respond failed', { id, ok, error: errMsg })
      if (ok && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(encodeFrame({ type: 'response', id, ok: false, error: makeError('E_INTERNAL', `response encode failed: ${errMsg}`) }))
        } catch { /* ignore secondary failure */ }
      }
    }
  }

  private async handleRequest(ws: WebSocket, f: Extract<Frame, { type: 'request' }>): Promise<void> {
    const parsed = parseRequest(f, 'hub_to_device')
    if (!parsed.ok) { this.respond(ws, f.id, false, parsed.error); return }
    const method = parsed.value.method
    const handler = this.handlers.get(method)
    // Only registered handlers run. A catalogued but unregistered method is refused; nothing is ever executed generically.
    if (handler === undefined) { this.respond(ws, f.id, false, makeError('E_UNSUPPORTED_METHOD', 'not handled by this node', { method })); return }
    const params = parsed.value.params as { tool?: string }
    if (method === 'node.tool.call') {
      const declared = new Set(this.o.hello().tools.map((t) => t.name))
      if (typeof params.tool !== 'string' || !declared.has(params.tool)) { this.respond(ws, f.id, false, makeError('E_TOOL_NOT_DECLARED' as never, 'tool not declared in node.hello', { tool: String(params.tool) })); return }
    }
    // Request ids belong to one socket; explicit keys survive reconnection.
    const key = f.idempotencyKey !== undefined ? `idem:${f.idempotencyKey}` : (METHODS[method].sideEffects ? `req:${this.socketIds.get(ws)}:${f.id}` : undefined)
    if (key !== undefined && METHODS[method].sideEffects) {
      const done = this.ledger.get(key)
      if (done !== undefined) { done.ok ? this.respond(ws, f.id, true, done.result) : this.respond(ws, f.id, false, done.error!); return }
      if (this.inflight.has(key)) { this.respond(ws, f.id, false, makeError('E_CONFLICT', 'same call already in progress')); return }
      this.inflight.add(key)
    }
    let settled: Settled
    try {
      const result = await handler(params as never, { requestId: f.id, idempotencyKey: f.idempotencyKey })
      settled = { id: f.id, method, idempotencyKey: f.idempotencyKey, ok: true, result: result ?? {}, at: Date.now() }
    } catch (e) {
      const err = e instanceof ProtocolError ? e.toObject() : makeError('E_INTERNAL', e instanceof Error ? e.message : 'handler failed')
      settled = { id: f.id, method, idempotencyKey: f.idempotencyKey, ok: false, error: err, at: Date.now() }
    }
    if (key !== undefined && METHODS[method].sideEffects) {
      this.inflight.delete(key)
      this.ledger.set(key, settled)
      while (this.ledger.size > LEDGER_MAX) this.ledger.delete(this.ledger.keys().next().value as string)
    }
    if (ws.readyState === WebSocket.OPEN && ws === this.ws) { if (settled.ok) this.respond(ws, f.id, true, settled.result); else this.respond(ws, f.id, false, settled.error!) }
    else if (METHODS[method].sideEffects) { // connection died while we worked: report the REAL result on the (re)connected socket
      this.unsent.push(settled)
      if (this.ws !== undefined && this.st === 'online') void this.announceSettled(this.ws)
    }
  }

  /** After a reconnect, tell the hub what actually happened to calls whose response could not be delivered. */
  private async announceSettled(ws: WebSocket): Promise<void> {
    if (this.unsent.length === 0 || ws.readyState !== WebSocket.OPEN) return
    const batch = this.unsent.splice(0)
    try {
      ws.send(encodeFrame({ type: 'notification', method: 'core.call.settled', params: { revision: this.helloRevision, calls: batch.map((s) => ({ requestId: s.id, method: s.method, idempotencyKey: s.idempotencyKey ?? null, ok: s.ok, ...(s.ok ? { result: s.result ?? null } : { error: s.error ?? null }), at: s.at })) } as never }))
    } catch { this.unsent.unshift(...batch) }
  }

  /** Test hook: how many settled-but-unannounced results are waiting. */
  unsentCount(): number { return this.unsent.length }
  describe(f: Frame): ReturnType<typeof describeFrame> { return describeFrame(f) }
  version(): string { return PROTOCOL_VERSION }
}
