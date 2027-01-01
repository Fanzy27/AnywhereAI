/**
 * Personal-edition connection codes (2026-11-23): one short code + hub URL replaces the client-token / pairing-code
 * fields. Formats accepted (installer card, QR payload, one-line copy):
 *   - `anywhereai://connect?url=https%3A%2F%2Fhub.example.com&code=ABCD-EFGH`
 *   - `https://hub.example.com|ABCD-EFGH`
 *   - `https://hub.example.com` newline `ABCD-EFGH`
 *   - `ABCD-EFGH` when the current page already knows the server URL (same-origin web deployment)
 * The exchange is `POST <hub>/api/v1/join`; the server decides device vs client from the code itself.
 */
import { ApiError } from './client'
import { normalizeHubUrl } from './hub'
import { getAppVersion } from '../appVersion'

export interface ConnectionCode { url: string; code: string }
export interface JoinResult {
  deviceId: string
  deviceToken: string
  /** Present for a `device` code: the UI needs a client token; the node uses deviceToken. */
  clientToken?: string
  role: 'device' | 'client'
  scope: string
}

const CODE_RE = /^[A-Za-z0-9-]{4,64}$/
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g
const OUTER_WRAP_PAIRS: ReadonlyArray<[string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
  ['『', '』'],
  ['<', '>'],
  ['(', ')'],
  ['（', '）'],
  ['[', ']'],
  ['【', '】'],
]

function stripOuterWrappers(raw: string): string {
  let s = raw.trim()
  let changed = true
  while (changed && s.length > 0) {
    changed = false
    for (const [open, close] of OUTER_WRAP_PAIRS) {
      if (s.startsWith(open) && s.endsWith(close) && s.length >= open.length + close.length) {
        s = s.slice(open.length, s.length - close.length).trim()
        changed = true
      }
    }
    const trimmed = s.replace(/^[`"'“‘「『<]+/, '').replace(/[`"'”’」』>。,，;；]+$/, '').trim()
    if (trimmed !== s) {
      s = trimmed
      changed = true
    }
  }
  return s
}

function stripLabelPrefix(line: string): string {
  const s = stripOuterWrappers(line)
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(s)) return s
  // Strip common list markers / markdown bold / short label prefixes like "URL: " or "电脑连接码："
  // Negative lookahead `(?!\/\/)` guarantees URL schemes (`http://`, `ftp://`, etc.) are never stripped as labels.
  const m = /^(?:[-*•]\s*)?(?:\*{1,2})?[^:：/\n]{1,28}(?:\*{1,2})?\s*(?::(?!\/\/)|：)\s*(.+)$/.exec(s)
  return m ? m[1].trim() : s
}

/** True when a URL points to a loopback / local-only host (127.x.x.x, localhost, ::1, 0.0.0.0) unreachable from another device or phone. */
export function isLoopbackUrl(rawUrl: string | null | undefined): boolean {
  const s = String(rawUrl ?? '').trim()
  if (!s) return false
  try {
    const host = new URL(s).hostname.toLowerCase().replace(/^\[|\]$/g, '')
    return host === 'localhost' || host === '::1' || host === '0.0.0.0' || host.startsWith('127.')
  } catch {
    return /^https?:\/\/(127\.\d+\.\d+\.\d+|localhost|\[::1\]|0\.0\.0\.0)(?::|\/|$)/i.test(s)
  }
}

/** True when a URL uses cleartext `http://` (blocked on native iOS/Android mobile apps by ATS / cleartext policy). */
export function isPlainHttpUrl(rawUrl: string | null | undefined): boolean {
  const s = String(rawUrl ?? '').trim()
  if (!s) return false
  try {
    return new URL(s).protocol === 'http:'
  } catch {
    return /^http:\/\//i.test(s)
  }
}

export function parseConnectionCode(raw: string, fallbackUrl?: string): ConnectionCode | null {
  const cleaned = String(raw ?? '').replace(ZERO_WIDTH_RE, '').replace(/\r\n?/g, '\n').trim()
  if (cleaned === '') return null

  const normalizedPipe = cleaned.replace(/｜/g, '|')
  const unwrapped = stripOuterWrappers(normalizedPipe)
  let url = ''
  let code = ''

  const embeddedDeepLink = /(anywhereai:\/\/[^\s"'`<>“”‘’「」『』]+)/i.exec(normalizedPipe)?.[1]
  if (/^anywhereai:\/\//i.test(unwrapped) || embeddedDeepLink) {
    const target = /^anywhereai:\/\//i.test(unwrapped) ? unwrapped : stripOuterWrappers(embeddedDeepLink!)
    try {
      const u = new URL(target)
      url = u.searchParams.get('url') ?? u.searchParams.get('hub') ?? ''
      code = u.searchParams.get('code') ?? u.searchParams.get('join') ?? ''
    } catch { return null }
  } else if (normalizedPipe.includes('|')) {
    const firstPipe = normalizedPipe.indexOf('|')
    const leftRaw = stripLabelPrefix(normalizedPipe.slice(0, firstPipe))
    const rightRaw = normalizedPipe.slice(firstPipe + 1)
    const left = stripOuterWrappers(leftRaw)
    const right = stripOuterWrappers(rightRaw)
    if (/^https?:\/\//i.test(left)) {
      url = left
      code = right
    } else if (/^https?:\/\//i.test(right)) {
      code = left
      url = right
    } else {
      // Preserve non-http scheme (e.g. ftp://) so normalizeHubUrl rejects it cleanly.
      url = left
      code = right
    }
  } else if (normalizedPipe.includes('\n')) {
    const lines = normalizedPipe.split('\n').map((x) => x.trim()).filter(Boolean)
    for (const line of lines) {
      const candidate = stripOuterWrappers(stripLabelPrefix(line))
      if (!candidate) continue
      if (!url && /^https?:\/\//i.test(candidate)) {
        url = candidate
      } else if (!code && CODE_RE.test(candidate) && !/^https?:\/\//i.test(candidate)) {
        code = candidate
      }
    }
  } else {
    const labeled = stripOuterWrappers(stripLabelPrefix(unwrapped))
    const wsParts = labeled.split(/\s+/).filter(Boolean)
    if (wsParts.length === 2) {
      const a = stripOuterWrappers(wsParts[0])
      const b = stripOuterWrappers(wsParts[1])
      if (/^https?:\/\//i.test(a) && CODE_RE.test(b)) {
        url = a
        code = b
      } else if (/^https?:\/\//i.test(b) && CODE_RE.test(a)) {
        code = a
        url = b
      } else {
        return null
      }
    } else if (CODE_RE.test(labeled)) {
      code = labeled
    } else {
      return null
    }
  }

  url = (url || fallbackUrl || '').trim()
  const normalized = normalizeHubUrl(url)
  code = code.trim().toUpperCase()
  if (!normalized || !CODE_RE.test(code)) return null
  return { url: normalized, code }
}

/** Serialize the installer card / QR payload (URL and code survive clipboard and camera alike). */
export function formatConnectionCode(value: ConnectionCode): string {
  return `${value.url}|${value.code}`
}

export function connectionCodeFromParts(url: string, code: string): string {
  return formatConnectionCode({ url, code })
}

/** Extract a connection code or `anywhereai://connect?...` deep link from a page URL, hash, or appUrlOpen payload. */
export function extractConnectCodeFromUrl(rawUrl: string): string | null {
  const s = String(rawUrl ?? '').trim()
  if (!s) return null
  if (/^anywhereai:\/\//i.test(s)) {
    return parseConnectionCode(s) ? s : null
  }
  try {
    const u = new URL(s, 'http://localhost')
    const fromSearch = u.searchParams.get('connect')
    if (fromSearch && fromSearch.trim()) return fromSearch.trim()
    if (u.hash.includes('?')) {
      const q = u.hash.slice(u.hash.indexOf('?') + 1)
      const fromHash = new URLSearchParams(q).get('connect')
      if (fromHash && fromHash.trim()) return fromHash.trim()
    }
  } catch { /* ignore malformed URL */ }
  return null
}

/** Remove consumed `connect` query param while preserving unrelated query params and hash. Returns relative URL or null if unchanged. */
export function stripConnectParamFromUrl(rawUrl: string): string | null {
  const s = String(rawUrl ?? '').trim()
  if (!s || /^anywhereai:\/\//i.test(s)) return null
  try {
    const u = new URL(s, 'http://localhost')
    let changed = false
    if (u.searchParams.has('connect')) {
      u.searchParams.delete('connect')
      changed = true
    }
    const qIdx = u.hash.indexOf('?')
    if (qIdx >= 0) {
      const hp = new URLSearchParams(u.hash.slice(qIdx + 1))
      if (hp.has('connect')) {
        hp.delete('connect')
        const qs = hp.toString()
        u.hash = u.hash.slice(0, qIdx) + (qs ? `?${qs}` : '')
        changed = true
      }
    }
    return changed ? `${u.pathname}${u.search}${u.hash}` : null
  } catch {
    return null
  }
}

let pendingConnectCode: string | null = null
const connectListeners = new Set<(code: string) => void>()

export function setPendingConnectCode(code: string): void {
  const trimmed = code.trim()
  if (!trimmed) return
  pendingConnectCode = trimmed
  for (const fn of connectListeners) fn(trimmed)
}

export function consumePendingConnectCode(): string | null {
  const cur = pendingConnectCode
  pendingConnectCode = null
  return cur
}

export function subscribePendingConnectCode(fn: (code: string) => void): () => void {
  connectListeners.add(fn)
  return () => { connectListeners.delete(fn) }
}

/** Exchange a connection code for a token. Public route: no existing hub config required. */
export async function exchangeConnectionCode(value: ConnectionCode, info: { deviceName?: string; platform?: string; appVersion?: string } = {}): Promise<JoinResult> {
  const platform = info.platform ?? (typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ? (/Android/i.test(navigator.userAgent) ? 'android' : 'ios') : 'web')
  const appVersion = (typeof info.appVersion === 'string' && info.appVersion.trim()) || getAppVersion()
  let response: Response
  const ctl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; ctl.abort() }, 15_000)
  ;(timer as unknown as { unref?: () => void }).unref?.()
  try {
    response = await fetch(`${value.url}/api/v1/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ code: value.code, deviceName: info.deviceName ?? 'AnywhereAI', platform, appVersion }),
      signal: ctl.signal,
    })
  } catch {
    throw timedOut ? new ApiError('E_TIMEOUT', 'server request timed out') : new ApiError('E_NETWORK', 'server unreachable')
  } finally {
    clearTimeout(timer)
  }
  const body = await response.json().catch(() => null) as { error?: { code?: string; message?: string }; deviceToken?: string; clientToken?: string; role?: 'device' | 'client'; scope?: string; deviceId?: string } | null
  if (!response.ok) {
    if (body?.error?.code) {
      throw new ApiError(body.error.code, body.error.message ?? 'connection code exchange failed', response.status)
    }
    if (response.status >= 500 || response.status === 404 || !body) {
      throw new ApiError('E_NETWORK', `HTTP ${response.status}: server unreachable or reverse proxy misconfigured`, response.status)
    }
    const code = response.status === 401 ? 'E_PAIRING_INVALID' : 'E_VALIDATION'
    throw new ApiError(code, 'connection code exchange failed', response.status)
  }
  if (!body || typeof body.deviceToken !== 'string' || (body.role !== 'device' && body.role !== 'client')) {
    throw new ApiError('E_NETWORK', 'unexpected response from server /api/v1/join', response.status)
  }
  return { deviceId: String(body.deviceId ?? ''), deviceToken: body.deviceToken, ...(body.clientToken ? { clientToken: body.clientToken } : {}), role: body.role, scope: body.scope ?? 'write' }
}
