/**
 * Typed REST client for the hub (`/api/v1`). Own work; pure fetch, no React, no zod (kept out of the main bundle).
 *  - `Authorization: Bearer <token>`; the token is never logged and never part of an error message.
 *  - Errors are mapped to the protocol error object `{code, message, details}` (`ApiError`). Server errors arrive as `{error:{...}}`;
 *    transport failures become `E_NETWORK` (reads) or `E_OUTCOME_UNKNOWN` (writes: the outcome is unknown, never auto-retried);
 *    timeouts `E_TIMEOUT`; caller aborts `E_ABORTED`.
 *  - Only idempotent GETs are retried (network error, 429/502/503/504/500), with bounded exponential backoff.
 */
import { getAppVersion } from '../appVersion'
import { recordApiError } from '../diagnostics'

export type ClientErrorCode = string   // registry codes (`E_*`) + client-side `E_NETWORK` | `E_ABORTED`

export class ApiError extends Error {
  readonly code: ClientErrorCode
  readonly details: unknown
  readonly status: number
  constructor(code: ClientErrorCode, message: string, status = 0, details?: unknown) { super(message); this.name = 'ApiError'; this.code = code; this.status = status; this.details = details }
  toObject(): { code: string; message: string; details?: unknown } { return this.details === undefined ? { code: this.code, message: this.message } : { code: this.code, message: this.message, details: this.details } }
}
/** Duck-typed so it survives duplicated module instances (bundled scripts, HMR). */
export const isApiError = (e: unknown): e is ApiError => e instanceof ApiError || (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'ApiError' && typeof (e as { code?: unknown }).code === 'string')

/** Mirror of ERROR_REGISTRY[*].retryable (packages/protocol/src/errors.ts); scripts/live-api.mjs cross-checks it against the registry. */
export const RETRYABLE_CODES: ReadonlySet<string> = new Set(['E_RATE_LIMITED', 'E_DEVICE_OFFLINE', 'E_INTERNAL', 'E_TIMEOUT', 'E_AGENT_UNAVAILABLE', 'E_ASK_TIMEOUT', 'E_APPROVAL_REQUIRED', 'E_ANALYSIS_UNAVAILABLE', 'E_CONNECTOR_UNAVAILABLE', 'E_EXTERNAL_WAKE_FAILED', 'E_EXTERNAL_WAKE_TIMEOUT', 'E_NETWORK'])
/**
 * Protocol error codes safe for automatic retry on an idempotent write (`idempotentRetry`).
 * Explicitly excludes `E_OUTCOME_UNKNOWN` (HTTP 502, `retryable: false`), all non-retryable
 * protocol error codes (e.g. `E_SUBAGENT_UNAVAILABLE`, `E_BROWSER_UNAVAILABLE`, business/unknown codes),
 * `E_INTERNAL` (may have partially applied), and `E_APPROVAL_REQUIRED` (needs caller-supplied approval).
 */
export const IDEMPOTENT_WRITE_RETRYABLE_CODES: ReadonlySet<string> = new Set([
  'E_DEVICE_OFFLINE',
  'E_AGENT_UNAVAILABLE',
  'E_TIMEOUT',
  'E_ASK_TIMEOUT',
  'E_ANALYSIS_UNAVAILABLE',
  'E_CONNECTOR_UNAVAILABLE',
])
/** Codes after which retrying with the same credentials is pointless: the app should ask the user to reconnect. */
export const AUTH_CODES: ReadonlySet<string> = new Set(['E_UNAUTHENTICATED', 'E_TOKEN_REVOKED', 'E_FORBIDDEN'])

/**
 * Whether an HTTP error response to an idempotent write (`idempotentRetry: true | 'safe_status_only'`) may be retried:
 * - Bare upstream/gateway `502`/`503`/`504` (no structured protocol error code) -> retryable.
 * - Structured protocol error code -> NEVER retry `E_OUTCOME_UNKNOWN` or any non-retryable code; only retry
 *   explicitly safe retryable upstream codes in `IDEMPOTENT_WRITE_RETRYABLE_CODES`.
 */
export function isRetryableIdempotentWriteResponse(status: number, errCode: string | undefined): boolean {
  if (errCode !== undefined) {
    if (errCode === 'E_OUTCOME_UNKNOWN') return false
    if (!RETRYABLE_CODES.has(errCode) || !IDEMPOTENT_WRITE_RETRYABLE_CODES.has(errCode)) return false
    return status === 502 || status === 503 || status === 504 || errCode === 'E_DEVICE_OFFLINE'
  }
  return status === 502 || status === 503 || status === 504
}

export interface ClientOptions {
  /** Called per request so a changed Settings entry applies immediately. */
  hub: () => { url: string; token: string } | null
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  random?: () => number
  /** Extra attempts for idempotent GETs (default 2). */
  retries?: number
  timeoutMs?: number
  /** Optional version getter reported on `/api/v1/server/version` and `/api/v1/update/manifest` (defaults to `getAppVersion`). */
  appVersion?: () => string | undefined
}
export interface ReqOptions {
  query?: Record<string, string | number | boolean | undefined>
  headers?: Record<string, string>
  body?: unknown
  signal?: AbortSignal
  retries?: number
  timeoutMs?: number
  auth?: boolean
  /**
   * Opt-in retry for write requests carrying a server-enforced idempotency key (e.g. `clientMessageId`, `sessionId`, `idempotencyKey`).
   * Never retries `E_OUTCOME_UNKNOWN` (HTTP 502, `retryable: false`) or any non-retryable protocol error code.
   * - `true`: retry bare gateway `502`/`503`/`504`, explicitly retryable upstream protocol codes (`E_DEVICE_OFFLINE`, etc.), and pre-response transport drops.
   * - `'safe_status_only'`: retry only bare gateway `502`/`503`/`504` or explicitly retryable upstream protocol codes (`E_DEVICE_OFFLINE`, etc.), never transport drops.
   */
  idempotentRetry?: boolean | 'safe_status_only'
}
export interface RawResponse { status: number; ok: boolean; json: unknown }

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const ZERO_PLACEHOLDER_VERSION_RE = /^0+(?:\.0+)*(?:[-+].*)?$/

export function backoffMs(attempt: number, random: () => number, base = 250, cap = 4_000): number {
  const d = Math.min(cap, base * 2 ** attempt)
  return Math.round(d / 2 + random() * (d / 2))
}

export class HubClient {
  private readonly o: Required<Pick<ClientOptions, 'retries' | 'timeoutMs'>> & ClientOptions
  private readonly reachableListeners = new Set<() => void>()
  constructor(o: ClientOptions) { this.o = { retries: 2, timeoutMs: 15_000, ...o } }

  /** Subscribe to successful HTTP responses from the hub (proves transport reachability so an offline SSE mux can wake immediately). */
  onReachable(fn: () => void): () => void {
    this.reachableListeners.add(fn)
    return () => { this.reachableListeners.delete(fn) }
  }
  private emitReachable(): void {
    for (const fn of this.reachableListeners) { try { fn() } catch { /* isolate listener */ } }
  }

  /** Base URL + token of the current config, or throws E_UNAUTHENTICATED when none is set. */
  private cfg(): { url: string; token: string } {
    const h = this.o.hub()
    if (!h) throw new ApiError('E_UNAUTHENTICATED', 'no hub configured', 0)
    return h
  }
  /** Current base URL + token, for transports that cannot go through `request` (SSE mux with an Authorization header). */
  connection(): { url: string; token: string } { return this.cfg() }
  urlOf(path: string, query?: ReqOptions['query']): string {
    const { url } = this.cfg()
    const qs = query ? Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&') : ''
    if (!qs) return `${url}${path}`
    return `${url}${path}${path.includes('?') ? '&' : '?'}${qs}`
  }

  /** One HTTP exchange without error mapping of the body (used by endpoints whose failure body is a result, e.g. docs/commit). */
  async raw(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, o: ReqOptions = {}): Promise<RawResponse> {
    const f = this.o.fetch ?? fetch
    const sleep = this.o.sleep ?? defaultSleep
    const random = this.o.random ?? Math.random
    const idempotent = method === 'GET'
    const idempotentWrite = o.idempotentRetry === true || o.idempotentRetry === 'safe_status_only'
    const maxAttempts = 1 + (idempotent || idempotentWrite ? (o.retries ?? this.o.retries) : 0)
    // Pass clientVersion via query param (never a custom header) on version/manifest checks so upgraded
    // mobile/web clients refresh their version in Hub without risking CORS preflight failures on older servers.
    const basePath = path.split('?')[0]
    let effectiveQuery = o.query
    if (
      method === 'GET'
      && o.auth !== false
      && (basePath === '/api/v1/server/version' || basePath === '/api/v1/update/manifest')
      && !/[?&]clientVersion=/.test(path)
      && effectiveQuery?.clientVersion === undefined
    ) {
      const rawVer = (this.o.appVersion ? this.o.appVersion() : getAppVersion())?.trim() ?? ''
      const ver = rawVer.replace(/^v(?=\d)/i, '')
      if (ver && !ZERO_PLACEHOLDER_VERSION_RE.test(ver)) {
        effectiveQuery = { ...effectiveQuery, clientVersion: ver }
      }
    }
    let last: ApiError | undefined
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (o.signal?.aborted) throw new ApiError('E_ABORTED', 'request aborted')
      const { token } = this.cfg()
      const ctl = new AbortController()
      const onAbort = () => ctl.abort()
      o.signal?.addEventListener('abort', onAbort, { once: true })
      let timedOut = false
      const timer = setTimeout(() => { timedOut = true; ctl.abort() }, o.timeoutMs ?? this.o.timeoutMs)
      try {
        const headers: Record<string, string> = {}
        if (o.headers) {
          for (const [hk, hv] of Object.entries(o.headers)) {
            const lower = hk.toLowerCase()
            if (lower === 'authorization' || lower === 'host' || lower === 'cookie') continue
            if (/[\r\n\x00]/.test(hk) || /[\r\n\x00]/.test(hv)) continue
            headers[hk] = hv
          }
        }
        headers.accept = 'application/json'
        if (o.auth !== false) headers.authorization = `Bearer ${token}`
        if (o.body !== undefined) headers['content-type'] = 'application/json'
        const res = await f(this.urlOf(path, effectiveQuery), { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body), signal: ctl.signal, cache: 'no-store' })
        if (res.status > 0 && res.status < 500) this.emitReachable()
        let json: unknown = null
        const text = await res.text()
        if (text) { try { json = JSON.parse(text) } catch { json = null } }
        const errCode = isObj(json) && isObj(json.error) && typeof json.error.code === 'string'
          ? json.error.code
          : (isObj(json) && json.ok === false && typeof json.code === 'string' ? json.code : undefined)
        const retryable = idempotent
          ? (res.status === 429 || res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504)
          : (idempotentWrite && !res.ok && isRetryableIdempotentWriteResponse(res.status, errCode))
        if (retryable && attempt + 1 < maxAttempts) {
          const wait = res.status === 429 && isObj(json) && isObj(json.error) && isObj(json.error.details) && typeof json.error.details.retryAfterMs === 'number'
            ? Math.min(5_000, json.error.details.retryAfterMs)
            : idempotentWrite
              ? (attempt === 0 ? 600 : 1_500)
              : backoffMs(attempt, random)
          await sleep(wait); continue
        }
        return { status: res.status, ok: res.ok, json }
      } catch (e) {
        if (isApiError(e)) throw e
        if (o.signal?.aborted) throw new ApiError('E_ABORTED', 'request aborted')
        last = timedOut ? new ApiError('E_TIMEOUT', 'request timed out') : idempotent ? new ApiError('E_NETWORK', 'hub unreachable') : new ApiError('E_OUTCOME_UNKNOWN', 'connection lost; the request may or may not have been applied')
        const retryTransport = idempotent || (o.idempotentRetry === true && !timedOut)
        if (retryTransport && attempt + 1 < maxAttempts) {
          await sleep(o.idempotentRetry === true ? (attempt === 0 ? 600 : 1_500) : backoffMs(attempt, random))
          continue
        }
        recordApiError({ method, path: basePath, status: last.status, code: last.code, message: last.message })
        throw last
      } finally { clearTimeout(timer); o.signal?.removeEventListener('abort', onAbort) }
    }
    throw last ?? new ApiError('E_NETWORK', 'hub unreachable')
  }

  /** Parsed JSON on success; throws `ApiError` mapped from `{error:{code,message,details}}` otherwise. */
  async request<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, o: ReqOptions = {}): Promise<T> {
    const r = await this.raw(method, path, o)
    if (r.ok) return r.json as T
    const err = errorFromResponse(r.status, r.json)
    recordApiError({ method, path, status: err.status, code: err.code, message: err.message })
    throw err
  }
  get<T>(path: string, o?: ReqOptions): Promise<T> { return this.request<T>('GET', path, o) }
  post<T>(path: string, body?: unknown, o?: ReqOptions): Promise<T> { return this.request<T>('POST', path, { ...o, body: body ?? {} }) }
  put<T>(path: string, body: unknown, o?: ReqOptions): Promise<T> { return this.request<T>('PUT', path, { ...o, body }) }
  patch<T>(path: string, body: unknown, o?: ReqOptions): Promise<T> { return this.request<T>('PATCH', path, { ...o, body }) }
  delete<T>(path: string, o?: ReqOptions): Promise<T> { return this.request<T>('DELETE', path, o) }

  /** `/healthz` (unauthenticated). Resolves true when the hub answers `{ok:true}`. */
  async health(signal?: AbortSignal): Promise<boolean> {
    const r = await this.raw('GET', '/healthz', { auth: false, retries: 0, timeoutMs: 6_000, ...(signal ? { signal } : {}) })
    return r.ok && isObj(r.json) && r.json.ok === true
  }
}

export function errorFromResponse(status: number, json: unknown): ApiError {
  if (isObj(json) && isObj(json.error) && typeof json.error.code === 'string') {
    return new ApiError(json.error.code, typeof json.error.message === 'string' ? json.error.message : json.error.code, status, json.error.details)
  }
  // A result-shaped failure ({ok:false, code, ...}) or a bare proxy error page.
  if (isObj(json) && json.ok === false && typeof json.code === 'string') return new ApiError(json.code, typeof json.message === 'string' ? json.message : json.code, status, json)
  const code = status === 401 ? 'E_UNAUTHENTICATED' : status === 403 ? 'E_FORBIDDEN' : status === 404 ? 'E_NOT_FOUND' : status === 429 ? 'E_RATE_LIMITED' : status === 413 ? 'E_PAYLOAD_TOO_LARGE' : status >= 500 ? 'E_INTERNAL' : 'E_VALIDATION'
  return new ApiError(code, `HTTP ${status}`, status)
}

/** Token-free UI text for any error: `error.<code>` i18n key with the server message as fallback. */
export const errorKey = (code: string): string => `error.${code}`
