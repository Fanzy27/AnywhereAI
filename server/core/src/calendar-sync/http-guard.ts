/**
 * SSRF, embedded-credential, redirect, and response-size guard for external calendar sync HTTP calls. Own work.
 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { ProtocolError } from '@anywhereai/protocol'
import { safeErrMsg } from '../sources/connectors/types.ts'

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '')
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]' || h.endsWith('.localhost')
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function isPrivateOrMetadataIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (
    !Number.isInteger(a) || a < 0 || a > 255 ||
    !Number.isInteger(b) || b < 0 || b > 255 ||
    !Number.isInteger(c) || c < 0 || c > 255 ||
    !Number.isInteger(d) || d < 0 || d > 255
  ) {
    return true
  }
  if (a === 0) return true                          // 0.0.0.0/8
  if (a === 10) return true                         // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true                        // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true           // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true  // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true  // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true  // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true           // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true  // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true   // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true                         // multicast / reserved
  return false
}

function parseIpv6Hextets(ip: string): number[] | null {
  let normalized = ip
  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':')
    if (lastColon < 0) return null
    const ipv4Part = normalized.slice(lastColon + 1)
    if (isIP(ipv4Part) !== 4) return null
    const octets = ipv4Part.split('.').map(Number)
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
    const [a, b, c, d] = octets as [number, number, number, number]
    const hA = ((a << 8) | b).toString(16)
    const hB = ((c << 8) | d).toString(16)
    normalized = normalized.slice(0, lastColon + 1) + `${hA}:${hB}`
  }

  const dblIdx = normalized.indexOf('::')
  let parts: string[]
  if (dblIdx >= 0) {
    if (normalized.indexOf('::', dblIdx + 2) >= 0) return null
    const left = normalized.slice(0, dblIdx)
    const right = normalized.slice(dblIdx + 2)
    const leftParts = left ? left.split(':') : []
    const rightParts = right ? right.split(':') : []
    const missing = 8 - (leftParts.length + rightParts.length)
    if (missing < 0) return null
    parts = [...leftParts, ...Array<string>(missing).fill('0'), ...rightParts]
  } else {
    parts = normalized.split(':')
  }

  if (parts.length !== 8) return null
  const hextets: number[] = []
  for (const p of parts) {
    if (!/^[0-9a-f]{1,4}$/i.test(p)) return null
    hextets.push(parseInt(p, 16))
  }
  return hextets
}

export function isPrivateOrMetadataIp(rawIp: string): boolean {
  const ip = stripBrackets(rawIp).toLowerCase().split('%')[0] ?? ''
  const kind = isIP(ip)
  if (kind === 4) {
    const parts = ip.split('.').map(Number)
    if (parts.length !== 4) return true
    const [a, b, c, d] = parts as [number, number, number, number]
    return isPrivateOrMetadataIpv4Octets(a, b, c, d)
  }
  if (kind === 6) {
    const h = parseIpv6Hextets(ip)
    if (!h) return true
    const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number]

    // Unspecified (::/128) & Loopback (::1/128)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 <= 1) {
      return true
    }
    // IPv4-mapped IPv6 (::ffff:0:0/96) — block unconditionally as non-public (covers hex & dotted forms)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
      return true
    }
    // IPv4-compatible IPv6 (::/96) & SIIT IPv4-translated (::ffff:0:0:0/96) & NAT64 (64:ff9b::/96)
    const isIpv4Compatible = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0
    const isSiit = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0
    const isNat64 = h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0
    if (isIpv4Compatible || isSiit || isNat64) {
      return isPrivateOrMetadataIpv4Octets((h6 >> 8) & 0xff, h6 & 0xff, (h7 >> 8) & 0xff, h7 & 0xff)
    }
    // RFC 8215 local-use NAT64 (64:ff9b:1::/48)
    if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) return true
    // Teredo tunneling (2001:0000::/32) — non-public / obfuscated IPv4 encapsulation
    if (h0 === 0x2001 && h1 === 0x0000) return true
    // Discard-only (100::/64)
    if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true
    // 6to4 (2002::/16) embedded IPv4
    if (h0 === 0x2002) {
      return isPrivateOrMetadataIpv4Octets((h1 >> 8) & 0xff, h1 & 0xff, (h2 >> 8) & 0xff, h2 & 0xff)
    }
    // fc00::/7 ULA, fe80::/10 link-local, fec0::/10 deprecated site-local, ff00::/8 multicast
    if ((h0 & 0xfe00) === 0xfc00) return true
    if ((h0 & 0xffc0) === 0xfe80) return true
    if ((h0 & 0xffc0) === 0xfec0) return true
    if ((h0 & 0xff00) === 0xff00) return true
    return false
  }
  return false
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
