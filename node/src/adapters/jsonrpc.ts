/**
 * Newline-delimited JSON-RPC peer over a child's stdio (requests we send, answers and server-initiated requests we receive).
 * Ported (TypeScript) from DS-Bot ds-bot/src/host/local-agents/jsonrpc.js — Apache-2.0, see NOTICE.
 * Changes: typed, request ids per peer, `onRequest` returns a promise, `feed()` for line input.
 */
import type { ChildProcess } from 'node:child_process'

export interface RpcErrorShape { code?: number; message?: string; data?: unknown }
type Pending = { resolve: (v: unknown) => void; reject: (e: unknown) => void }

/**
 * Raised when a single incoming JSON-RPC NDJSON line exceeds the bounded line limit (default 32 MiB).
 * Preserves the matching request ID so callers (e.g. paginated history/turns reads) can immediately
 * fail or halve their page size instead of hanging forever.
 */
export class JsonRpcFrameSizeError extends Error {
  readonly code = 'E_PAYLOAD_TOO_LARGE' as const
  readonly maxLineChars: number
  readonly rpcId?: number | string | undefined
  constructor(maxLineChars: number, rpcId?: number | string) {
    super(`JSON-RPC frame exceeded maximum size (${maxLineChars} chars)`)
    this.name = 'JsonRpcFrameSizeError'
    this.maxLineChars = maxLineChars
    if (rpcId !== undefined) this.rpcId = rpcId
  }
}

export interface OversizedFrameInfo {
  readonly prefix: string
  readonly maxLineChars: number
  /** Top-level metadata recovered in O(n) streaming depth-1 scan over the full oversized line (immune to chunk-boundary loss and nested-string spoofing). */
  readonly scanned?: TopLevelJsonRpcPrefix | undefined
}

export interface OversizedFrameReport extends OversizedFrameInfo {
  readonly kind: 'response' | 'request' | 'notification' | 'unknown'
  readonly id?: number | string | undefined
  readonly method?: string | undefined
}

export interface TopLevelJsonRpcPrefix {
  readonly id?: number | string | undefined
  readonly method?: string | undefined
  readonly hasMethod?: boolean | undefined
  readonly hasId?: boolean | undefined
  readonly hasResultOrError: boolean
}

/**
 * O(n) zero-buffer streaming depth-1 JSON-RPC top-level scanner for oversized frames.
 * Scans every character of an oversized NDJSON line while discarding the body, tracking
 * exact string/escape/brace depth so top-level `"id"`, `"method"`, `"result"`, and `"error"`
 * are recovered accurately in ANY key order (including trailing `"id"` after a 50 MiB `"result"`
 * or `"params"`) while remaining 100% immune to spoofed keys inside nested strings/objects!
 */
export class StreamingOversizedJsonRpcScanner {
  private started = false
  private broken = false
  private depth = 0
  private inString = false
  private escape = false
  // Depth-1 object parser phase:
  // 'expect_key' -> 'reading_key' -> 'expect_colon' -> 'expect_val' -> 'reading_val_str' | 'reading_val_prim' | 'skipping_nested'
  private phase: 'expect_key' | 'reading_key' | 'expect_colon' | 'expect_val' | 'reading_val_str' | 'reading_val_prim' | 'skipping_nested' = 'expect_key'
  private currentKey = ''
  private currentKeyTruncated = false
  private valBuf = ''
  private valTruncated = false
  private unicodeDigitsLeft = 0
  private unicodeHex = ''
  private id: number | string | undefined
  private method: string | undefined
  private hasMethod = false
  private hasId = false
  private hasResultOrError = false

  feed(chunk: string): void {
    if (this.broken) return
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]!
      if (!this.started) {
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') continue
        if (ch !== '{') { this.broken = true; return }
        this.started = true
        this.depth = 1
        this.phase = 'expect_key'
        continue
      }
      if (this.depth === 0) continue

      if (this.phase === 'skipping_nested') {
        if (this.inString) {
          if (this.escape) { this.escape = false; continue }
          if (ch === '\\') { this.escape = true; continue }
          if (ch === '"') this.inString = false
          continue
        }
        if (ch === '"') { this.inString = true; continue }
        if (ch === '{' || ch === '[') { this.depth++; continue }
        if (ch === '}' || ch === ']') {
          this.depth--
          if (this.depth === 1) this.phase = 'expect_key'
          else if (this.depth <= 0) this.depth = 0
        }
        continue
      }

      if (this.phase === 'reading_key' || this.phase === 'reading_val_str') {
        const isKey = this.phase === 'reading_key'
        const maxLen = isKey ? 32 : 160
        const append = (s: string): void => {
          if (isKey) {
            if (this.currentKey.length < maxLen) this.currentKey += s
            else this.currentKeyTruncated = true
          } else {
            if (this.valBuf.length < maxLen) this.valBuf += s
            else this.valTruncated = true
          }
        }
        if (this.unicodeDigitsLeft > 0) {
          if (/^[0-9a-fA-F]$/.test(ch)) {
            this.unicodeHex += ch
            this.unicodeDigitsLeft--
            if (this.unicodeDigitsLeft === 0) {
              append(String.fromCharCode(Number.parseInt(this.unicodeHex, 16)))
              this.unicodeHex = ''
            }
            continue
          }
          this.broken = true
          return
        }
        if (this.escape) {
          this.escape = false
          switch (ch) {
            case '"': append('"'); break
            case '\\': append('\\'); break
            case '/': append('/'); break
            case 'b': append('\b'); break
            case 'f': append('\f'); break
            case 'n': append('\n'); break
            case 'r': append('\r'); break
            case 't': append('\t'); break
            case 'u': this.unicodeDigitsLeft = 4; this.unicodeHex = ''; break
            default: append(ch); break
          }
          continue
        }
        if (ch === '\\') { this.escape = true; continue }
        if (ch === '"') {
          if (isKey) {
            this.phase = 'expect_colon'
          } else {
            if (!this.currentKeyTruncated) {
              if (this.currentKey === 'method') {
                this.hasMethod = true
                if (this.valBuf.length > 0) this.method = this.valBuf
              } else if (this.currentKey === 'id') {
                this.hasId = true
                if (!this.valTruncated && this.valBuf.length > 0 && this.valBuf.length <= 128) {
                  this.id = this.valBuf
                }
              }
            }
            this.phase = 'expect_key'
          }
          continue
        }
        append(ch)
        continue
      }

      if (this.phase === 'reading_val_prim') {
        if (ch === ',' || ch === '}' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
          this.commitPrimValue()
          if (ch === '}') { this.depth = 0; continue }
          this.phase = 'expect_key'
          continue
        }
        if (this.valBuf.length < 64) this.valBuf += ch
        else this.valTruncated = true
        continue
      }

      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') continue

      if (this.phase === 'expect_key') {
        if (ch === ',') continue
        if (ch === '}') { this.depth = 0; continue }
        if (ch === '"') {
          this.currentKey = ''
          this.currentKeyTruncated = false
          this.phase = 'reading_key'
          continue
        }
        this.broken = true
        return
      }

      if (this.phase === 'expect_colon') {
        if (ch === ':') {
          this.phase = 'expect_val'
          continue
        }
        this.broken = true
        return
      }

      // phase === 'expect_val'
      if (!this.currentKeyTruncated) {
        if (this.currentKey === 'result' || this.currentKey === 'error') {
          this.hasResultOrError = true
        } else if (this.currentKey === 'method' && ch === '"') {
          this.hasMethod = true
        } else if (this.currentKey === 'id' && (ch === '"' || ch === '{' || ch === '[')) {
          this.hasId = true
        }
      }
      if (ch === '"') {
        this.valBuf = ''
        this.valTruncated = false
        this.phase = 'reading_val_str'
      } else if (ch === '{' || ch === '[') {
        this.depth = 2
        this.inString = false
        this.escape = false
        this.phase = 'skipping_nested'
      } else {
        this.valBuf = ch
        this.valTruncated = false
        this.phase = 'reading_val_prim'
      }
    }
  }

  private commitPrimValue(): void {
    if (!this.currentKeyTruncated && this.currentKey === 'id') {
      if (this.valBuf !== 'null') this.hasId = true
      if (!this.valTruncated && /^-?\d+$/.test(this.valBuf)) {
        const n = Number(this.valBuf)
        if (Number.isSafeInteger(n)) this.id = n
      }
    }
    this.valBuf = ''
    this.valTruncated = false
  }

  result(): TopLevelJsonRpcPrefix {
    if (this.phase === 'reading_val_prim') this.commitPrimValue()
    return {
      ...(this.id !== undefined ? { id: this.id } : {}),
      ...(this.method !== undefined ? { method: this.method } : {}),
      ...(this.hasMethod && this.method === undefined ? { hasMethod: true } : {}),
      ...(this.hasId && this.id === undefined ? { hasId: true } : {}),
      hasResultOrError: this.hasResultOrError,
    }
  }
}

/**
 * Depth-1 JSON prefix scanner for oversized JSON-RPC frames.
 * Only reads top-level `"id"`, `"method"`, `"result"`, and `"error"` at object depth === 1,
 * respecting string literals and backslash escapes so nested keys inside `params` or `result`
 * can never spoof a top-level request/response classification.
 */
export function parseTopLevelJsonRpcPrefix(prefix: string): TopLevelJsonRpcPrefix {
  const scanner = new StreamingOversizedJsonRpcScanner()
  scanner.feed(prefix)
  return scanner.result()
}

export class JsonRpcPeer {
  private nextId = 0
  private readonly pending = new Map<number | string, Pending>()
  private closedError: unknown | undefined
  requestHandler: ((method: string, params: unknown) => Promise<unknown> | undefined) | undefined
  notificationHandler: ((method: string, params: unknown) => void) | undefined
  onOversized: ((report: OversizedFrameReport) => void) | undefined
  private readonly write: (msg: unknown) => void
  constructor(write: (msg: unknown) => void) { this.write = write }

  get closed(): boolean {
    return this.closedError !== undefined
  }

  close(error: unknown = new Error('the connection closed')): void {
    if (this.closedError === undefined) this.closedError = error
    for (const [, p] of this.pending) p.reject(error)
    this.pending.clear()
  }

  /**
   * Handle an oversized incoming frame using its streaming depth-1 top-level scan (or prefix fallback):
   * rejects only the matching pending response waiter with `JsonRpcFrameSizeError`, refuses an oversized
   * server request with `-32001`, and reports oversized requests/notifications via `onOversized` without
   * misclassifying nested keys.
   */
  handleOversizedLine(info: OversizedFrameInfo, onOversized?: (report: OversizedFrameReport) => void): void {
    const notifyOversized = (report: OversizedFrameReport): void => {
      try { onOversized?.(report) } catch { /* ignore */ }
      try { this.onOversized?.(report) } catch { /* ignore */ }
    }
    const parsed = info.scanned ?? parseTopLevelJsonRpcPrefix(info.prefix)
    const { id, method, hasResultOrError } = parsed
    const hasMethod = parsed.hasMethod === true || method !== undefined
    const hasId = parsed.hasId === true || id !== undefined
    if (!hasMethod && hasResultOrError && id !== undefined) {
      const call = this.pending.get(id)
      if (call !== undefined) {
        this.pending.delete(id)
        call.reject(new JsonRpcFrameSizeError(info.maxLineChars, id))
      }
      return
    }
    if (hasMethod && id !== undefined && !hasResultOrError) {
      const methodLabel = method ?? '(oversized method)'
      try {
        this.write({
          jsonrpc: '2.0',
          id,
          error: { code: -32001, message: `Oversized server request (${methodLabel}) exceeded ${info.maxLineChars} chars` },
        })
      } catch { /* stream closed */ }
      notifyOversized({ ...info, kind: 'request', id, ...(method !== undefined ? { method } : {}) })
      return
    }
    notifyOversized({
      ...info,
      kind: hasMethod && !hasId && !hasResultOrError ? 'notification' : 'unknown',
      ...(method !== undefined ? { method } : {}),
    })
  }

  handleLine(line: string): void {
    let m: Record<string, unknown>
    try { const v: unknown = JSON.parse(line); if (v === null || typeof v !== 'object' || Array.isArray(v)) return; m = v as Record<string, unknown> } catch { return }
    const id = m.id as number | string | undefined
    if (id !== undefined && (m.result !== undefined || m.error !== undefined) && typeof m.method !== 'string') {
      const call = this.pending.get(id)
      if (call === undefined) return
      this.pending.delete(id)
      if (m.error !== undefined) {
        const e = m.error as RpcErrorShape
        call.reject(Object.assign(new Error(e.message ?? 'request failed'), { code: e.code, data: e.data }))
      } else call.resolve(m.result)
      return
    }
    if (typeof m.method !== 'string') return
    if (id !== undefined) {
      const respond = (result: unknown): void => { this.write({ jsonrpc: '2.0', id, result: result ?? null }) }
      const refuse = (error: unknown): void => {
        const e = (typeof error === 'object' && error !== null ? error : { message: String(error) }) as RpcErrorShape
        this.write({ jsonrpc: '2.0', id, error: { code: e.code ?? -32603, message: String(e.message ?? error) } })
      }
      try {
        const answer = this.requestHandler?.(m.method, m.params)
        if (answer === undefined) { refuse({ code: -32601, message: `method not found: ${m.method}` }); return }
        void Promise.resolve(answer).then(respond, refuse)
      } catch (e) { refuse(e) }
      return
    }
    try { this.notificationHandler?.(m.method, m.params) } catch { /* one bad notice is dropped */ }
  }

  request(method: string, params?: unknown, opts: { timeout?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    if (this.closedError !== undefined) return Promise.reject(this.closedError)
    const timeout = opts.timeout ?? 120_000
    const signal = opts.signal
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const onAbort = (): void => {
        if (!this.pending.delete(id)) return
        cleanup()
        reject(signal?.reason ?? new Error('aborted'))
      }
      const cleanup = (): void => {
        if (timer) { clearTimeout(timer); timer = undefined }
        signal?.removeEventListener('abort', onAbort)
      }
      const done = (fn: (v: unknown) => void) => (v: unknown): void => { cleanup(); fn(v) }
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) })
      signal?.addEventListener('abort', onAbort, { once: true })
      if (timeout > 0) {
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return
          cleanup()
          reject(new Error(`${method} timed out`))
        }, timeout)
        timer.unref?.()
      }
      try {
        this.write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
      } catch (e) {
        this.pending.delete(id)
        done(reject)(e)
      }
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.closedError !== undefined) return
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }
}

/** Feed a child's stdout into line-based handlers. Stdin errors (EPIPE on a dying child) are swallowed: exit handles them. */
export function wireLines(
  child: ChildProcess,
  onLine: (line: string) => void,
  opts?: { onOversized?: (info: OversizedFrameInfo) => void; maxLineChars?: number },
): void {
  child.stdin?.on('error', () => {})
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', lineSplitter(onLine, opts?.maxLineChars ?? MAX_PENDING_LINE_CHARS, opts?.onOversized))
}

const MAX_PENDING_LINE_CHARS = 32 * 1024 * 1024
const OVERSIZED_PREFIX_CHARS = 512

/**
 * Chunk → trimmed non-empty lines. Only the new chunk is searched for newlines and a partial line is kept as a list
 * of pieces, so a single multi-megabyte line arriving in 64 KB chunks costs O(n), not O(n²) rescans/copies.
 * Oversized unterminated lines beyond `maxLineChars` capture a small 512-char prefix for JSON-RPC id/method
 * classification (`onOversized`) and discard the remaining body until the next newline to prevent unbounded RAM growth.
 */
export function lineSplitter(
  onLine: (line: string) => void,
  maxLineChars = MAX_PENDING_LINE_CHARS,
  onOversized?: (info: OversizedFrameInfo) => void,
): (chunk: string) => void {
  let pending: string[] = []
  let pendingChars = 0
  let droppingOversized = false
  let oversizedPrefix = ''
  let oversizedScanner: StreamingOversizedJsonRpcScanner | undefined
  const capturePrefixSlice = (chunk: string, start: number, end: number): string => {
    let out = ''
    for (const p of pending) {
      const rem = OVERSIZED_PREFIX_CHARS - out.length
      if (rem <= 0) return out
      out += p.length > rem ? p.slice(0, rem) : p
    }
    const rem = OVERSIZED_PREFIX_CHARS - out.length
    if (rem > 0 && end > start) {
      out += chunk.slice(start, Math.min(end, start + rem))
    }
    return out
  }
  const initScanner = (tailSlice: string): StreamingOversizedJsonRpcScanner => {
    const s = new StreamingOversizedJsonRpcScanner()
    for (const p of pending) s.feed(p)
    if (tailSlice) s.feed(tailSlice)
    return s
  }
  return (chunk: string) => {
    let start = 0
    let at: number
    while ((at = chunk.indexOf('\n', start)) !== -1) {
      if (droppingOversized) {
        if (at > start) oversizedScanner?.feed(chunk.slice(start, at))
        const prefix = oversizedPrefix
        const scanned = oversizedScanner?.result()
        droppingOversized = false
        oversizedPrefix = ''
        oversizedScanner = undefined
        pending = []
        pendingChars = 0
        start = at + 1
        if (onOversized) {
          try { onOversized({ prefix, ...(scanned ? { scanned } : {}), maxLineChars }) } catch { /* ignore */ }
        }
        continue
      }
      const pieceLen = at - start
      if (maxLineChars > 0 && pendingChars + pieceLen > maxLineChars) {
        const prefix = capturePrefixSlice(chunk, start, at)
        const scanner = initScanner(chunk.slice(start, at))
        pending = []
        pendingChars = 0
        start = at + 1
        if (onOversized) {
          try { onOversized({ prefix, scanned: scanner.result(), maxLineChars }) } catch { /* ignore */ }
        }
        continue
      }
      const piece = chunk.slice(start, at)
      const line = (pending.length > 0 ? pending.join('') + piece : piece).trim()
      pending = []
      pendingChars = 0
      start = at + 1
      if (line !== '') onLine(line)
    }
    if (start < chunk.length) {
      if (droppingOversized) {
        oversizedScanner?.feed(chunk.slice(start))
      } else {
        const tailLen = chunk.length - start
        if (maxLineChars > 0 && pendingChars + tailLen > maxLineChars) {
          oversizedPrefix = capturePrefixSlice(chunk, start, chunk.length)
          oversizedScanner = initScanner(chunk.slice(start))
          pending = []
          pendingChars = 0
          droppingOversized = true
        } else {
          const tail = start === 0 ? chunk : chunk.slice(start)
          pendingChars += tailLen
          pending.push(tail)
        }
      }
    }
  }
}
