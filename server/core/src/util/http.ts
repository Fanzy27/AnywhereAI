/**
 * Shared HTTP error redaction and transient-retry utilities.
 * Zero dependency on any domain/plugin module (sources, calendar-sync, mcp, etc.).
 */
import { ProtocolError } from '@anywhereai/protocol'

export async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return
  await new Promise<void>((resolve) => {
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    t.unref?.()
    const onAbort = () => {
      clearTimeout(t)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Combine a caller AbortSignal with a per-request timeout. */
export function fetchSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!parent) return timeout
  return AbortSignal.any([parent, timeout])
}

/** Parse HTTP Retry-After header (seconds or HTTP-date) or JSON retry_after seconds, clamped to [0, maxMs]. */
export function parseRetryAfterMs(
  headers: Headers | null | undefined,
  bodyRetryAfterSec?: number,
  maxMs = 60_000,
): number | null {
  if (typeof bodyRetryAfterSec === 'number' && Number.isFinite(bodyRetryAfterSec) && bodyRetryAfterSec >= 0) {
    return Math.min(Math.round(bodyRetryAfterSec * 1000), maxMs)
  }
  const raw = headers?.get('retry-after')?.trim()
  if (!raw) return null
  const asNum = Number(raw)
  if (Number.isFinite(asNum) && asNum >= 0) {
    return Math.min(Math.round(asNum * 1000), maxMs)
  }
  const parsedDate = Date.parse(raw)
  if (Number.isFinite(parsedDate)) {
    return Math.min(Math.max(0, parsedDate - Date.now()), maxMs)
  }
  return null
}

/** Extract `retryAfterMs` hint from a ProtocolError if present. */
export function retryAfterOf(err: unknown): number | null {
  if (!(err instanceof ProtocolError)) return null
  const d = err.details as { retryAfterMs?: unknown } | undefined
  return typeof d?.retryAfterMs === 'number' && Number.isFinite(d.retryAfterMs) && d.retryAfterMs >= 0
    ? d.retryAfterMs
    : null
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599)
}

/** Sleep for an in-call transient retry if delay fits within maxImmediateMs; returns false if caller should surface error. */
export async function waitTransientRetry(
  attempt: number,
  retryAfterMs: number | null,
  signal: AbortSignal | undefined,
  maxImmediateMs = 5_000,
): Promise<boolean> {
  if (signal?.aborted) return false
  const waitMs = retryAfterMs !== null ? retryAfterMs : Math.min(200 * 2 ** attempt, 2_000)
  if (waitMs > maxImmediateMs) return false
  if (waitMs > 0) {
    if (signal) {
      await sleepAbortable(waitMs, signal)
    } else {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, waitMs)
        t.unref?.()
      })
    }
  }
  return !signal?.aborted
}

/** Strip anything resembling a bearer/bot/OAuth/query token from error text before returning to UI. */
export function safeErrMsg(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'unknown error')
  return raw
    .replace(/\b(Bearer|Bot|Basic)\s+\S+/gi, '$1 [redacted]')
    .replace(/\bbot[0-9]{5,}:[A-Za-z0-9_-]{10,}/g, 'bot[redacted]')
    .replace(/\bxox[a-z]+-[A-Za-z0-9-]+/gi, '[redacted]')
    .replace(/\bxapp-[A-Za-z0-9-]+/gi, '[redacted]')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '[redacted]')
    .replace(/([?&](?:access_token|refresh_token|client_secret|token|password|key)=)[^&\s]+/gi, '$1[redacted]')
    .slice(0, 300)
}
