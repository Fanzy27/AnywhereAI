/**
 * Structured logger (pino). Own work. dev-standards §4.5: no tokens/secrets in logs.
 * Two layers: pino `redact` paths for known fields and a `formatters.log` hook that runs the protocol `redact()`
 * (key-based + token-shaped strings) over every logged object. Frames are never logged, only `describeFrame()`.
 */
import { pino, type Logger, type LoggerOptions } from 'pino'
import { redact } from '@anywhereai/protocol'

export type Log = Logger

/** Cycle-safe, bounded wrapper around the protocol `redact` (log objects may carry request/socket graphs; the protocol helper has no cycle guard). */
export function safeRedact(obj: object): unknown {
  const seen = new WeakSet<object>()
  const flat = (v: unknown, depth: number): unknown => {
    if (v === null || typeof v !== 'object') return typeof v === 'string' && v.length > 4_000 ? v.slice(0, 4_000) + '...' : v
    if (v instanceof Error) return { type: v.name, message: v.message, stack: v.stack }
    if (seen.has(v) || depth > 6) return '[truncated]'
    seen.add(v)
    if (Array.isArray(v)) return v.slice(0, 50).map((x) => flat(x, depth + 1))
    const out: Record<string, unknown> = {}
    let n = 0
    for (const [k, x] of Object.entries(v)) { if (++n > 60) break; out[k] = flat(x, depth + 1) }
    return out
  }
  return redact(flat(obj, 0))
}

export function createRootLogger(opts: { level?: string; destination?: NodeJS.WritableStream } = {}): Log {
  const o: LoggerOptions = {
    level: opts.level ?? process.env['AA_LOG_LEVEL'] ?? 'info',
    base: { svc: 'aa-core' },
    redact: { paths: ['req.headers.authorization', 'req.headers.cookie', 'headers.authorization', '*.deviceToken', '*.pairingCode', '*.token'], censor: '[redacted]' },
    formatters: { log: (obj) => safeRedact(obj) as Record<string, unknown> },
  }
  return opts.destination ? pino(o, opts.destination) : pino(o)
}
