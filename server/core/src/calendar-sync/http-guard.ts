/**
 * SSRF, embedded-credential, redirect, and response-size guard for external calendar sync HTTP calls. Own work.
 * Core IP/loopback SSRF primitives live in `../util/ssrf.ts`; error redaction lives in `../util/http.ts`.
 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { ProtocolError } from '@anywhereai/protocol'
import { safeErrMsg } from '../util/http.ts'
import { isLoopbackHost, isPrivateOrMetadataIp } from '../util/ssrf.ts'

export { isLoopbackHost, isPrivateOrMetadataIp }

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

export function normalizeCalendarUrl(raw: string): string {
  const trimmed = raw.trim()
  if (/^webcals?:\/\//i.test(trimmed)) return 'https://' + trimmed.replace(/^webcals?:\/\//i, '')
  return trimmed
}

export interface CalendarUrlOpts {
  allowInsecureHttp?: boolean | undefined
  allowPrivate?: boolean | undefined
  allowLoopback?: boolean | undefined
}

export function validateCalendarUrl(raw: string, opts: CalendarUrlOpts = {}): URL {
  const normalized = normalizeCalendarUrl(raw)
  let u: URL
  try {
    u = new URL(normalized)
  } catch {
    throw new ProtocolError('E_VALIDATION', 'invalid calendar URL')
  }
  if (u.username || u.password) {
    throw new ProtocolError('E_VALIDATION', 'calendar URL must not embed credentials')
  }
  const loopback = opts.allowLoopback === true && isLoopbackHost(u.hostname)
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (loopback || opts.allowInsecureHttp === true))) {
    throw new ProtocolError(
      'E_VALIDATION',
      opts.allowLoopback === true
        ? 'calendar URL must use https:// (or http://localhost / http://127.0.0.1)'
        : 'calendar URL must use https://',
    )
  }
  const bareHost = stripBrackets(u.hostname)
  if (!loopback && !opts.allowPrivate && (isLoopbackHost(u.hostname) || (isIP(bareHost) !== 0 && isPrivateOrMetadataIp(bareHost)))) {
    throw new ProtocolError('E_VALIDATION', 'calendar URL points to a blocked private or metadata address')
  }
  return u
}

export async function assertResolvedHostSafe(u: URL, opts: CalendarUrlOpts = {}): Promise<void> {
  const loopback = opts.allowLoopback === true && isLoopbackHost(u.hostname)
  if (loopback || opts.allowPrivate) return
  const bareHost = stripBrackets(u.hostname)
  if (isIP(bareHost) !== 0) {
    if (isPrivateOrMetadataIp(bareHost)) {
      throw new ProtocolError('E_VALIDATION', 'calendar URL points to a blocked private or metadata address')
    }
    return
  }
  let addrs: Array<{ address: string }>
  try {
    addrs = await lookup(bareHost, { all: true })
  } catch {
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `calendar host DNS lookup failed (${u.hostname})`)
  }
  for (const a of addrs) {
    if (isPrivateOrMetadataIp(a.address)) {
      throw new ProtocolError('E_VALIDATION', 'calendar URL resolved to a blocked private or metadata address')
    }
  }
}

export interface SafeCalendarFetchOpts extends CalendarUrlOpts {
  method?: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  maxBytes?: number
  signal?: AbortSignal | undefined
  fetchFn?: typeof fetch
}

export async function safeCalendarFetch(
  rawUrl: string,
  opts: SafeCalendarFetchOpts = {},
): Promise<{ status: number; headers: Headers; text: string; url: string }> {
  const u = validateCalendarUrl(rawUrl, opts)
  await assertResolvedHostSafe(u, opts)
  const fetchFn = opts.fetchFn ?? fetch
  const timeoutMs = opts.timeoutMs ?? 15_000
  const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024
  const timeoutSig = AbortSignal.timeout(timeoutMs)
  const sig = opts.signal ? AbortSignal.any([opts.signal, timeoutSig]) : timeoutSig

  let res: Response
  try {
    res = await fetchFn(u.toString(), {
      method: opts.method ?? 'GET',
      ...(opts.headers ? { headers: opts.headers } : {}),
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      redirect: 'error',
      signal: sig,
    })
  } catch (err) {
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `calendar fetch failed: ${safeErrMsg(err)}`)
  }

  if (res.status >= 300 && res.status < 400 && res.status !== 304) {
    await res.body?.cancel().catch(() => {})
    throw new ProtocolError('E_VALIDATION', `calendar fetch redirects are blocked (HTTP ${String(res.status)})`)
  }

  const lenHeader = res.headers.get('content-length')
  if (lenHeader !== null && Number(lenHeader) > maxBytes) {
    await res.body?.cancel().catch(() => {})
    throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `calendar response exceeds ${String(maxBytes)} bytes`)
  }

  let text = ''
  try {
    if (res.body) {
      const reader = res.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) {
            total += value.byteLength
            if (total > maxBytes) {
              await reader.cancel().catch(() => {})
              throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `calendar response exceeds ${String(maxBytes)} bytes`)
            }
            chunks.push(value)
          }
        }
      } catch (err) {
        await reader.cancel().catch(() => {})
        throw err
      }
      const merged = new Uint8Array(total)
      let off = 0
      for (const c of chunks) { merged.set(c, off); off += c.byteLength }
      text = new TextDecoder().decode(merged)
    } else {
      text = await res.text()
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `calendar response exceeds ${String(maxBytes)} bytes`)
      }
    }
  } catch (err) {
    if (err instanceof ProtocolError) throw err
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `calendar fetch failed: ${safeErrMsg(err)}`)
  }

  return { status: res.status, headers: res.headers, text, url: u.toString() }
}
