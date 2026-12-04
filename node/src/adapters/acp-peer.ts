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

/**
 * Depth-1 top-level scanner over the prefix of an oversized JSON-RPC line.
 * Distinguishes top-level `id`, `method`, and `result`/`error` so nested keys inside
 * `params` (e.g. `{"method":"session/update","params":{"id":1,...}}`) or inside
 * `result`/`error` (e.g. `{"id":1,"result":{"method":"GET",...}}`) are never misclassified.
 */
function parseTopLevelJsonRpcPrefix(prefix: string): {
  id?: string | number
  hasMethod: boolean
  hasResultOrError: boolean
} {
  let id: string | number | undefined
  let hasMethod = false
  let hasResultOrError = false
  const start = prefix.indexOf('{')
  if (start === -1) return { hasMethod, hasResultOrError }

  let i = start + 1
  const len = prefix.length
  const skipWs = (): void => { while (i < len && /\s/.test(prefix[i]!)) i++ }
  const readString = (): string | undefined => {
    if (prefix[i] !== '"') return undefined
    i++
    let out = ''
    while (i < len) {
      const ch = prefix[i++]!
      if (ch === '\\') {
        if (i >= len) return undefined
        out += prefix[i++]!
      } else if (ch === '"') {
        return out
      } else {
        out += ch
      }
    }
    return undefined
  }
  const skipValue = (): boolean => {
    skipWs()
    if (i >= len) return false
    const ch = prefix[i]!
    if (ch === '"') return readString() !== undefined
    if (ch === '{' || ch === '[') {
      let depth = 0
      let inStr = false
      while (i < len) {
        const c = prefix[i++]!
        if (inStr) {
          if (c === '\\') { i++; continue }
          if (c === '"') inStr = false
        } else {
          if (c === '"') inStr = true
          else if (c === '{' || c === '[') depth++
          else if (c === '}' || c === ']') {
            depth--
            if (depth === 0) return true
          }
        }
      }
      return false
    }
    while (i < len && !/[\s,}\]]/.test(prefix[i]!)) i++
    return true
  }

  while (i < len) {
    skipWs()
    if (i >= len || prefix[i] === '}') break
    if (prefix[i] === ',') { i++; continue }
    const key = readString()
    if (key === undefined) break
    skipWs()
    if (prefix[i] !== ':') break
    i++
    skipWs()
    if (key === 'method') {
      hasMethod = true
      if (!skipValue()) break
    } else if (key === 'result' || key === 'error') {
      hasResultOrError = true
      if (!skipValue()) break
    } else if (key === 'id') {
      if (prefix[i] === '"') {
        const s = readString()
        if (s !== undefined && s.length > 0 && s.length <= 128) id = s
        else break
      } else {
        const numStart = i
        while (i < len && !/[\s,}\]]/.test(prefix[i]!)) i++
        const rawNum = prefix.slice(numStart, i)
        if (/^\d+$/.test(rawNum)) {
          const n = Number(rawNum)
          if (Number.isSafeInteger(n)) id = n
        }
      }
    } else {
      if (!skipValue()) break
    }
  }
  return { ...(id !== undefined ? { id } : {}), hasMethod, hasResultOrError }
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
          reject(new Error(`ACP request "${method}" timed out after ${String(timeoutMs)} ms`))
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

  private appendLineFragment(frag: Buffer): void {
    if (frag.byteLength === 0) return
    if (this.droppingOversized) {
      if (this.oversizedPrefix.length < 512) {
        this.oversizedPrefix += frag.subarray(0, 512).toString('utf8')
      }
      return
    }
    if (this.lineBytes + frag.byteLength > this.maxLineBytes) {
      this.droppingOversized = true
      const headParts: Buffer[] = []
      let collected = 0
      for (const chunk of this.lineChunks) {
        if (collected >= 512) break
        const slice = chunk.subarray(0, 512 - collected)
        headParts.push(slice)
        collected += slice.byteLength
      }
      if (collected < 512) {
        headParts.push(frag.subarray(0, 512 - collected))
      }
      this.oversizedPrefix = Buffer.concat(headParts).toString('utf8')
      this.lineChunks = []
      this.lineBytes = 0
      return
    }
    this.lineChunks.push(frag)
    this.lineBytes += frag.byteLength
  }

  private handleOversizedComplete(): void {
    const prefix = this.oversizedPrefix
    this.droppingOversized = false
    this.oversizedPrefix = ''
    this.handlers.onOtherLine?.(prefix, true)
    const parsed = parseTopLevelJsonRpcPrefix(prefix)
    if (!parsed.hasMethod && typeof parsed.id === 'number') {
      const pending = this.pending.get(parsed.id)
      if (pending) {
        this.pending.delete(parsed.id)
        if (pending.timer) clearTimeout(pending.timer)
        pending.reject(new Error(`ACP response exceeded max line size (${String(this.maxLineBytes)} bytes)`))
        return
      }
    }
    if (parsed.hasMethod && !parsed.hasResultOrError && parsed.id !== undefined) {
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
        this.handleOversizedComplete()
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
