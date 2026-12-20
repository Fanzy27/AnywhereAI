/**
 * Log hygiene: tokens never reach logs (dev-standards §3/§4). Own work.
 * `redact` deep-copies a value masking secret-looking keys and token-looking strings; `describeFrame` gives a log-safe
 * one-line summary that never includes params/results at all (preferred for routine logging).
 */
import type { Frame } from './frames.ts'

const SECRET_KEY = /^(device_?token|pairing_?code|token|access_?token|auth_?token|user_?access_?token|refresh_?token|id_?token|bot_?token|callback_?token|app_?token|user_?token|api_?token|weflow_?token|oauth_?token|oauth_?claim_?token|clawbot_?claim_?token|claim_?token|authorization|cookie|set-cookie|password|passwd|imap_?password|app_?password|secret|app_?secret|client_?secret|connector_?secret|webhook_?secret|trigger_?secret|api_?key|x-api-key|private_?key|ticket)$/i
const SECRET_VALUE: readonly RegExp[] = [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, /\bsk-[A-Za-z0-9._-]{8,}/g, /\bgh[pousr]_[A-Za-z0-9]{20,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g, /\bglpat-[A-Za-z0-9_-]{16,}/g, /\bxox[bpa]-[A-Za-z0-9-]{10,}/g, /\bxapp-[A-Za-z0-9-]{10,}/g, /\bya29\.[A-Za-z0-9._-]{15,}/g]
export const REDACTED = '[redacted]'

function scrubString(s: string): string {
  let out = s
  for (const re of SECRET_VALUE) out = out.replace(re, REDACTED)
  return out
}

export const REDACT_MAX_DEPTH = 32
export const CYCLE = '[circular]'

/** Deep copy with secrets masked. Cycles are replaced by '[circular]' (tracked per path via a WeakSet, so shared acyclic references are copied normally); depth is capped. */
export function redact(value: unknown, depth = 0): unknown {
  return walk(value, depth, new WeakSet<object>())
}
function walk(value: unknown, depth: number, path: WeakSet<object>): unknown {
  if (depth > REDACT_MAX_DEPTH) return REDACTED
  if (typeof value === 'string') return scrubString(value)
  if (value === null || typeof value !== 'object') return value
  if (path.has(value)) return CYCLE
  path.add(value)
  try {
    if (Array.isArray(value)) return value.map((v) => walk(v, depth + 1, path))
    const out: Record<string, unknown> = {}
    for (const [key, v] of Object.entries(value)) out[key] = SECRET_KEY.test(key) ? REDACTED : walk(v, depth + 1, path)
    return out
  } finally { path.delete(value) }
}

export interface FrameSummary { type: Frame['type']; id?: string; method?: string; ok?: boolean; errorCode?: string; hasIdempotencyKey?: boolean }
/** Log-safe summary: identifiers and outcome only, never payloads. */
export function describeFrame(f: Frame): FrameSummary {
  switch (f.type) {
    case 'request': return { type: 'request', id: f.id, method: f.method, hasIdempotencyKey: f.idempotencyKey !== undefined }
    case 'response': return f.ok ? { type: 'response', id: f.id, ok: true } : { type: 'response', id: f.id, ok: false, errorCode: f.error.code }
    case 'notification': return f.id === undefined ? { type: 'notification', method: f.method } : { type: 'notification', id: f.id, method: f.method }
  }
}
