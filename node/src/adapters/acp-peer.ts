/**
 * Production JSON-RPC 2.0 NDJSON peer for Agent Client Protocol (ACP) agents.
 * Adapted from Orca's `src/main/acp/transport/{acp-json-rpc-peer,acp-write-queue,acp-oversized-lines}.ts`
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 *
 * Key guarantees over the naive readline JsonRpcPeer:
 *  - Incremental UTF-8 line framer with configurable `maxLineBytes` (default 16 MiB); an oversized JSON-RPC
 *    line settles/rejects ONLY that request id instead of crashing the stream or stalling forever.
 *  - Backpressure-aware `AcpWriteQueue` capped at `maxQueuedWriteBytes` (default 32 MiB).
 *  - Per-request deadlines send `$/cancel_request` notification on timeout (no mid-frame corruption).
 *  - Incoming server requests receive an `AbortSignal` cancelled when the agent sends `$/cancel_request` or closes.
 */
import type { Readable, Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { StreamingOversizedJsonRpcScanner, parseTopLevelJsonRpcPrefix } from './jsonrpc.ts'

export const ACP_DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024
export const ACP_DEFAULT_MAX_QUEUED_WRITE_BYTES = 32 * 1024 * 1024
export const ACP_DEFAULT_REQUEST_TIMEOUT_MS = 60_000
export const ACP_DEFAULT_MAX_PENDING_REQUESTS = 512

export class AcpConnectionClosedError extends Error {
  constructor(message = 'ACP connection closed') {
    super(message)
    this.name = 'AcpConnectionClosedError'
  }
}

export class AcpRequestTimeoutError extends Error {
  readonly method: string
  readonly timeoutMs: number
  constructor(method: string, timeoutMs: number) {
    super(`ACP request "${method}" timed out after ${String(timeoutMs)} ms`)
    this.name = 'AcpRequestTimeoutError'
    this.method = method
    this.timeoutMs = timeoutMs
  }
}

export class AcpRpcError extends Error {
  readonly code: number
  readonly data: unknown
  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'AcpRpcError'
    this.code = code
    this.data = data
  }
}

export interface AcpRequestContext {
  readonly id: string | number
  readonly signal: AbortSignal
}

export interface AcpPeerHandlers {
  onRequest?: (method: string, params: unknown, ctx: AcpRequestContext) => Promise<unknown> | unknown
  onNotification?: (method: string, params: unknown) => void
  onOtherLine?: (line: string, truncated?: boolean) => void
  onClose?: (error: Error) => void
}

export interface AcpPeerOptions {
  maxLineBytes?: number
  maxQueuedWriteBytes?: number
  requestTimeoutMs?: number
  maxPendingRequests?: number
  /**
   * Optional hook invoked when `stdout`/`stdin` closes or errors before an explicit `close()`.
   * Lets a process host wait briefly for child `close`/`exit` + stderr drain and flush microtasks
   * so pending requests and `onClose` receive the authoritative exit code, signal, and stderr
   * instead of a racing generic `"ACP stdout closed"`.
   */
  resolveCloseError?: (streamError: Error) => Promise<Error>
}

interface PendingOutgoing {
  method: string
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

export class AcpJsonRpcPeer {
  private readonly input: Readable
  private readonly output: Writable
  private readonly handlers: AcpPeerHandlers
  private readonly maxLineBytes: number
  private readonly maxQueuedWriteBytes: number
  private readonly defaultTimeoutMs: number
  private readonly maxPendingRequests: number
  private readonly resolveCloseError: ((streamError: Error) => Promise<Error>) | undefined

  private readonly pending = new Map<number, PendingOutgoing>()
  private readonly incomingControllers = new Map<string | number, AbortController>()
  private nextId = 1
  private terminalError: Error | undefined
  private closing = false
  private closingError: Error | undefined
  private settledInTick = false

  // Incremental line framer state
  private lineChunks: Buffer[] = []
  private lineBytes = 0
  private droppingOversized = false
  private oversizedPrefix = ''
  private oversizedScanner: StreamingOversizedJsonRpcScanner | undefined
  private oversizedDecoder: StringDecoder | undefined

  // Backpressure write queue
  private readonly writeQueue: string[] = []
  private queuedBytes = 0
  private waitingDrain = false

  constructor(input: Readable, output: Writable, handlers: AcpPeerHandlers = {}, opts: AcpPeerOptions = {}) {
    this.input = input
    this.output = output
    this.handlers = handlers
    this.maxLineBytes = opts.maxLineBytes ?? ACP_DEFAULT_MAX_LINE_BYTES
    this.maxQueuedWriteBytes = opts.maxQueuedWriteBytes ?? ACP_DEFAULT_MAX_QUEUED_WRITE_BYTES
    this.defaultTimeoutMs = opts.requestTimeoutMs ?? ACP_DEFAULT_REQUEST_TIMEOUT_MS
    this.maxPendingRequests = opts.maxPendingRequests ?? ACP_DEFAULT_MAX_PENDING_REQUESTS
    this.resolveCloseError = opts.resolveCloseError

    input.on('data', this.onData)
    input.on('end', this.onInputEnd)
    input.on('close', this.onInputEnd)
    input.on('error', this.onInputError)
    output.on('drain', this.onDrain)
    output.on('error', this.onOutputError)
    output.on('close', this.onOutputClose)
  }

  get closed(): boolean {
    return this.terminalError !== undefined || this.closing
  }

  request<T = unknown>(method: string, params?: unknown, opts: { timeoutMs?: number | null; sendCancelOnTimeout?: boolean } = {}): Promise<T> {
    if (this.terminalError || this.closing) {
      return Promise.reject(this.terminalError ?? this.closingError ?? new AcpConnectionClosedError())
    }
    if (this.pending.size >= this.maxPendingRequests) {
      return Promise.reject(new Error('ACP pending request capacity exceeded'))
    }
    const id = this.nextId++
    const timeoutMs = opts.timeoutMs === undefined ? this.defaultTimeoutMs : opts.timeoutMs
    return new Promise<T>((resolve, reject) => {
      const entry: PendingOutgoing = {
        method,
        resolve: (v) => resolve(v as T),
        reject,
      }
      if (timeoutMs !== null && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id)
          if (opts.sendCancelOnTimeout !== false && !this.closed) {
            this.notify('$/cancel_request', { requestId: id })
          }
          reject(new AcpRequestTimeoutError(method, timeoutMs))
        }, timeoutMs)
        entry.timer.unref?.()
      }
      this.pending.set(id, entry)
      this.enqueueWrite({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.terminalError || this.closing) return
    this.enqueueWrite({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })
  }

  private detachInput(): void {
    this.input.off('data', this.onData)
    this.input.off('end', this.onInputEnd)
    this.input.off('close', this.onInputEnd)
    this.input.off('error', this.onInputError)
  }

  private detachOutput(): void {
    this.output.off('drain', this.onDrain)
    this.output.off('error', this.onOutputError)
    this.output.off('close', this.onOutputClose)
    this.writeQueue.length = 0
    this.queuedBytes = 0
    this.waitingDrain = false
  }

  private beginStreamClose(err: Error, opts: { keepInputOpen?: boolean; deferMicrotask?: boolean } = {}): void {
    if (this.terminalError || this.closing) return
    if (this.resolveCloseError) {
      this.closing = true
      this.closingError = err
      this.detachOutput()
      if (!opts.keepInputOpen) this.detachInput()
      void Promise.resolve(this.resolveCloseError(err)).then(
        (finalErr) => this.close(finalErr ?? err),
        () => this.close(err),
      )
      return
    }
    if (opts.deferMicrotask) {
      this.closing = true
      this.closingError = err
      this.detachOutput()
      if (!opts.keepInputOpen) this.detachInput()
      queueMicrotask(() => this.close(err))
      return
    }
    this.close(err)
  }

  close(reason?: Error): void {
    if (this.terminalError) return
    const err = reason ?? new AcpConnectionClosedError()
    this.terminalError = err
    this.closing = false
    this.closingError = undefined
    this.detachInput()
    this.detachOutput()

    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(err)
    }
    this.pending.clear()
    for (const ac of this.incomingControllers.values()) ac.abort(err)
    this.incomingControllers.clear()
    this.handlers.onClose?.(err)
  }

  private enqueueWrite(msg: Record<string, unknown>): void {
    if (this.terminalError || this.closing) return
    const line = `${JSON.stringify(msg)}\n`
    const bytes = Buffer.byteLength(line, 'utf8')
    if (this.queuedBytes + bytes > this.maxQueuedWriteBytes) {
      this.close(new Error('ACP write queue limit exceeded'))
      return
    }
    if (!this.waitingDrain && this.writeQueue.length === 0) {
      try {
        const ok = this.output.write(line, 'utf8')
        if (!ok) this.waitingDrain = true
      } catch (err) {
        this.beginStreamClose(err instanceof Error ? err : new Error(String(err)), { keepInputOpen: true })
      }
      return
    }
    this.writeQueue.push(line)
    this.queuedBytes += bytes
  }

  private readonly onDrain = (): void => {
    this.waitingDrain = false
    while (this.writeQueue.length > 0 && !this.terminalError && !this.closing) {
      const next = this.writeQueue.shift()!
      this.queuedBytes -= Buffer.byteLength(next, 'utf8')
      try {
        const ok = this.output.write(next, 'utf8')
        if (!ok) {
          this.waitingDrain = true
          return
        }
      } catch (err) {
        this.beginStreamClose(err instanceof Error ? err : new Error(String(err)), { keepInputOpen: true })
        return
      }
    }
  }

  private readonly onData = (chunk: Buffer | string): void => {
    if (this.terminalError) return
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    let offset = 0
    while (offset < buf.byteLength) {
      const nl = buf.indexOf(0x0a, offset)
      if (nl === -1) {
        this.appendLineFragment(buf.subarray(offset))
        return
      }
      const segment = buf.subarray(offset, nl)
      offset = nl + 1
      if (this.droppingOversized) {
        if (segment.byteLength > 0) this.feedOversizedChunk(segment)
        this.handleOversizedComplete()
        continue
      }
      this.appendLineFragment(segment)
      if (this.droppingOversized) {
        this.handleOversizedComplete()
        continue
      }
      const raw = this.lineChunks.length === 0 ? '' : Buffer.concat(this.lineChunks).toString('utf8').replace(/\r$/, '').trim()
      this.lineChunks = []
      this.lineBytes = 0
      if (raw) this.handleLine(raw)
    }
  }

  private feedOversizedChunk(frag: Buffer): void {
    if (!this.oversizedScanner || !this.oversizedDecoder || frag.byteLength === 0) return
    const decoded = this.oversizedDecoder.write(frag)
    if (decoded) this.oversizedScanner.feed(decoded)
  }

  private appendLineFragment(frag: Buffer): void {
    if (frag.byteLength === 0) return
    if (this.droppingOversized) {
      this.feedOversizedChunk(frag)
      return
    }
    if (this.lineBytes + frag.byteLength > this.maxLineBytes) {
      this.droppingOversized = true
      const headParts: Buffer[] = []
      let collected = 0
      const scanner = new StreamingOversizedJsonRpcScanner()
      const decoder = new StringDecoder('utf8')
      for (const chunk of this.lineChunks) {
        const decoded = decoder.write(chunk)
        if (decoded) scanner.feed(decoded)
        if (collected < 512) {
          const slice = chunk.subarray(0, 512 - collected)
          headParts.push(slice)
          collected += slice.byteLength
        }
      }
      const fragDecoded = decoder.write(frag)
      if (fragDecoded) scanner.feed(fragDecoded)
      if (collected < 512) {
        const take = Math.min(frag.byteLength, 512 - collected)
        headParts.push(frag.subarray(0, take))
        collected += take
      }
      this.oversizedPrefix = Buffer.concat(headParts).toString('utf8')
      this.oversizedScanner = scanner
      this.oversizedDecoder = decoder
      this.lineChunks = []
      this.lineBytes = 0
      return
    }
    this.lineChunks.push(frag)
    this.lineBytes += frag.byteLength
  }

  private handleOversizedComplete(): void {
    const prefix = this.oversizedPrefix
    const decoder = this.oversizedDecoder
    const scanner = this.oversizedScanner
    this.droppingOversized = false
    this.oversizedPrefix = ''
    this.oversizedScanner = undefined
    this.oversizedDecoder = undefined
    const tailFlush = decoder?.end()
    if (tailFlush && scanner) scanner.feed(tailFlush)
    this.handlers.onOtherLine?.(prefix, true)
    const parsed = scanner ? scanner.result() : parseTopLevelJsonRpcPrefix(prefix)
    const hasMethod = parsed.hasMethod === true || parsed.method !== undefined
    const numericId = typeof parsed.id === 'number'
      ? parsed.id
      : (typeof parsed.id === 'string' && /^\d+$/.test(parsed.id) ? Number(parsed.id) : undefined)
    if (!hasMethod && parsed.hasResultOrError && numericId !== undefined) {
      const pending = this.pending.get(numericId)
      if (pending) {
        this.pending.delete(numericId)
        if (pending.timer) clearTimeout(pending.timer)
        pending.reject(new Error(`ACP response exceeded max line size (${String(this.maxLineBytes)} bytes)`))
        return
      }
    }
    if (hasMethod && !parsed.hasResultOrError && parsed.id !== undefined) {
      this.enqueueWrite({ jsonrpc: '2.0', id: parsed.id, error: { code: -32600, message: 'ACP request exceeded max line size' } })
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      this.handlers.onOtherLine?.(line)
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.handlers.onOtherLine?.(line)
      return
    }
    const msg = parsed as Record<string, unknown>

    // Response to an outgoing request
    if (msg['method'] === undefined && msg['id'] !== undefined) {
      const id = typeof msg['id'] === 'number' ? msg['id'] : Number(msg['id'])
      const entry = this.pending.get(id)
      if (!entry) return
      this.pending.delete(id)
      if (entry.timer) clearTimeout(entry.timer)
      if (!this.settledInTick) {
        this.settledInTick = true
        queueMicrotask(() => { this.settledInTick = false })
      }
      if (msg['error'] !== undefined && msg['error'] !== null) {
        const e = msg['error'] as { code?: unknown; message?: unknown; data?: unknown }
        entry.reject(new AcpRpcError(
          typeof e.code === 'number' ? e.code : -32603,
          typeof e.message === 'string' ? e.message : 'ACP RPC error',
          e.data,
        ))
      } else {
        entry.resolve(msg['result'])
      }
      return
    }

    // Incoming request or notification
    const method = typeof msg['method'] === 'string' ? msg['method'] : undefined
    if (!method) {
      this.handlers.onOtherLine?.(line)
      return
    }

    if (msg['id'] === undefined || msg['id'] === null) {
      if (method === '$/cancel_request') {
        const p = msg['params'] as { requestId?: unknown; id?: unknown } | undefined
        const reqId = (p?.requestId ?? p?.id) as string | number | undefined
        if (reqId !== undefined) {
          this.incomingControllers.get(reqId)?.abort(new Error('Request cancelled by agent'))
        }
        return
      }
      try {
        this.handlers.onNotification?.(method, msg['params'])
      } catch {
        // Isolate malformed agent notification frames so the NDJSON reader loop stays healthy
      }
      return
    }

    const reqId = msg['id'] as string | number
    const handler = this.handlers.onRequest
    if (!handler) {
      this.enqueueWrite({ jsonrpc: '2.0', id: reqId, error: { code: -32601, message: `Method not found: ${method}` } })
      return
    }

    const ac = new AbortController()
    this.incomingControllers.set(reqId, ac)
    Promise.resolve()
      .then(() => handler(method, msg['params'], { id: reqId, signal: ac.signal }))
      .then((result) => {
        this.incomingControllers.delete(reqId)
        if (!this.terminalError && !this.closing) {
          this.enqueueWrite({ jsonrpc: '2.0', id: reqId, result: result === undefined ? null : result })
        }
      })
      .catch((err: unknown) => {
        this.incomingControllers.delete(reqId)
        if (this.terminalError || this.closing) return
        const code = err instanceof AcpRpcError
          ? err.code
          : (err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'number')
            ? (err as { code: number }).code
            : ac.signal.aborted
              ? -32800
              : -32603
        const message = err instanceof Error ? err.message : String(err)
        this.enqueueWrite({ jsonrpc: '2.0', id: reqId, error: { code, message } })
      })
  }

  private readonly onInputEnd = (): void => {
    if (!this.terminalError) {
      if (this.droppingOversized) {
        // Do not recover id from an unterminated/truncated oversized frame at EOF;
        // let `beginStreamClose` reject all pending requests uniformly.
        const prefix = this.oversizedPrefix
        this.droppingOversized = false
        this.oversizedPrefix = ''
        this.oversizedScanner = undefined
        this.oversizedDecoder = undefined
        this.handlers.onOtherLine?.(prefix, true)
      } else if (this.lineChunks.length > 0) {
        const raw = Buffer.concat(this.lineChunks).toString('utf8').replace(/\r$/, '').trim()
        this.lineChunks = []
        this.lineBytes = 0
        if (raw) this.handleLine(raw)
      }
    }
    this.detachInput()
    if (!this.closing) {
      this.beginStreamClose(new AcpConnectionClosedError('ACP stdout closed'), { deferMicrotask: this.settledInTick })
    }
  }

  private readonly onOutputClose = (): void => {
    this.detachOutput()
    this.beginStreamClose(new AcpConnectionClosedError('ACP stdin closed'), { keepInputOpen: true })
  }

  private readonly onInputError = (err: Error): void => {
    this.beginStreamClose(err)
  }

  private readonly onOutputError = (err: Error): void => {
    this.detachOutput()
    this.beginStreamClose(err, { keepInputOpen: true })
  }
}
