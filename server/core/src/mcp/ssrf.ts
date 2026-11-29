/**
 * SSRF-safe HTTP fetch & redirect guard for MCP probing, OAuth 2.0/2.1 flows, and Hub relay.
 * Combines node:net BlockList (all RFC 6890 non-public IPv4/IPv6 ranges) with IPv4-mapped,
 * IPv4-compatible, SIIT, NAT64, and 6to4 embedded IPv4 checks, manual redirect validation,
 * cross-origin credential protection, body-size limits, and streaming support.
 */
import { lookup as dnsLookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'

export type McpSsrfRefusalCode =
  | 'insecure'
  | 'private_endpoint'
  | 'lookup_failed'
  | 'redirect_origin'
  | 'too_many_redirects'
  | 'too_large'
  | 'timeout'
  | 'embedded_credentials'

export class McpSsrfError extends Error {
  readonly code: McpSsrfRefusalCode
  readonly origin: string

  constructor(code: McpSsrfRefusalCode, origin: string, detail?: string) {
    super(detail ? `MCP fetch refused (${code}) for ${origin}: ${detail}` : `MCP fetch refused (${code}) for ${origin}`)
    this.name = 'McpSsrfError'
    this.code = code
    this.origin = origin
  }
}

export type AddressLookup = (hostname: string) => Promise<readonly string[]>

const NOT_PUBLIC = new BlockList()
NOT_PUBLIC.addSubnet('0.0.0.0', 8, 'ipv4')
NOT_PUBLIC.addSubnet('10.0.0.0', 8, 'ipv4')
NOT_PUBLIC.addSubnet('100.64.0.0', 10, 'ipv4')
NOT_PUBLIC.addSubnet('127.0.0.0', 8, 'ipv4')
NOT_PUBLIC.addSubnet('169.254.0.0', 16, 'ipv4')
NOT_PUBLIC.addSubnet('172.16.0.0', 12, 'ipv4')
NOT_PUBLIC.addSubnet('192.0.0.0', 24, 'ipv4')
NOT_PUBLIC.addSubnet('192.0.2.0', 24, 'ipv4')
NOT_PUBLIC.addSubnet('192.168.0.0', 16, 'ipv4')
NOT_PUBLIC.addSubnet('198.18.0.0', 15, 'ipv4')
NOT_PUBLIC.addSubnet('198.51.100.0', 24, 'ipv4')
NOT_PUBLIC.addSubnet('203.0.113.0', 24, 'ipv4')
NOT_PUBLIC.addSubnet('224.0.0.0', 4, 'ipv4')
NOT_PUBLIC.addSubnet('240.0.0.0', 4, 'ipv4')

NOT_PUBLIC.addAddress('::', 'ipv6')
NOT_PUBLIC.addAddress('::1', 'ipv6')
NOT_PUBLIC.addSubnet('64:ff9b:1::', 48, 'ipv6')
NOT_PUBLIC.addSubnet('100::', 64, 'ipv6')
NOT_PUBLIC.addSubnet('2001:db8::', 32, 'ipv6')
NOT_PUBLIC.addSubnet('fc00::', 7, 'ipv6')
NOT_PUBLIC.addSubnet('fe80::', 10, 'ipv6')
NOT_PUBLIC.addSubnet('fec0::', 10, 'ipv6')
NOT_PUBLIC.addSubnet('ff00::', 8, 'ipv6')

const LOOPBACK_IPV4 = new BlockList()
LOOPBACK_IPV4.addSubnet('127.0.0.0', 8, 'ipv4')

const METADATA_IPV4 = new BlockList()
METADATA_IPV4.addSubnet('169.254.0.0', 16, 'ipv4')

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const NO_BODY_STATUSES = new Set([101, 204, 205, 304])

export const DEFAULT_SSRF_MAX_REDIRECTS = 5
export const DEFAULT_SSRF_MAX_BYTES = 1_048_576
export const DEFAULT_SSRF_TIMEOUT_MS = 20_000

function stripBracketsAndZone(raw: string): string {
  const noZone = raw.split('%')[0] ?? ''
  return noZone.startsWith('[') && noZone.endsWith(']') ? noZone.slice(1, -1) : noZone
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

function hextetsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

function extractEncapsulatedIpv4(h: number[]): string | null {
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number]
  // IPv4-mapped (::ffff:0:0/96)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return hextetsToIpv4(h6, h7)
  }
  // IPv4-compatible (::/96, excluding :: and ::1)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && (h6 !== 0 || h7 > 1)) {
    return hextetsToIpv4(h6, h7)
  }
  // SIIT IPv4-translated (::ffff:0:0:0/96)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return hextetsToIpv4(h6, h7)
  }
  // NAT64 (64:ff9b::/96)
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return hextetsToIpv4(h6, h7)
  }
  // 6to4 (2002::/16)
  if (h0 === 0x2002) {
    return hextetsToIpv4(h1, h2)
  }
  return null
}

/** True iff `rawIp` is a globally routable public IPv4 or IPv6 address (blocks all RFC 6890 & encapsulated non-public IPs). */
export function isPublicIp(rawIp: string): boolean {
  const ip = stripBracketsAndZone(rawIp).toLowerCase()
  const kind = isIP(ip)
  if (kind === 4) {
    return !NOT_PUBLIC.check(ip, 'ipv4')
  }
  if (kind === 6) {
    if (NOT_PUBLIC.check(ip, 'ipv6')) return false
    const h = parseIpv6Hextets(ip)
    if (!h) return false
    const [h0, h1, h2, h3, h4, h5] = h as [number, number, number, number, number, number, number, number]
    // Block ::ffff:0:0/96 IPv4-mapped IPv6 unconditionally
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
      return false
    }
    const embedded = extractEncapsulatedIpv4(h)
    if (embedded && NOT_PUBLIC.check(embedded, 'ipv4')) {
      return false
    }
    return true
  }
  return false
}

/** True if IP is a loopback IP (127.0.0.0/8, ::1, or encapsulated 127.0.0.0/8). */
export function isLoopbackIp(rawIp: string): boolean {
  const ip = stripBracketsAndZone(rawIp).toLowerCase()
  const kind = isIP(ip)
  if (kind === 4) return LOOPBACK_IPV4.check(ip, 'ipv4')
  if (kind === 6) {
    const h = parseIpv6Hextets(ip)
    if (!h) return false
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
      return true
    }
    const embedded = extractEncapsulatedIpv4(h)
    return embedded !== null && LOOPBACK_IPV4.check(embedded, 'ipv4')
  }
  return false
}

/** True if IP targets cloud metadata / link-local 169.254.0.0/16 (direct or encapsulated) or AWS EC2 IPv6 metadata. */
export function isMetadataIp(rawIp: string): boolean {
  const ip = stripBracketsAndZone(rawIp).toLowerCase()
  const kind = isIP(ip)
  if (kind === 4) return METADATA_IPV4.check(ip, 'ipv4')
  if (kind === 6) {
    const h = parseIpv6Hextets(ip)
    if (!h) return true
    const embedded = extractEncapsulatedIpv4(h)
    if (embedded && METADATA_IPV4.check(embedded, 'ipv4')) return true
    // AWS EC2 IPv6 IMDS fd00:ec2::254
    if (h[0] === 0xfd00 && h[1] === 0x0ec2 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 0x0254) {
      return true
    }
    return false
  }
  return false
}

export function isLoopbackHost(hostname: string): boolean {
  const h = stripBracketsAndZone(hostname).toLowerCase().replace(/\.$/, '')
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h.endsWith('.localhost')
}

export function isSecureMcpEndpoint(url: URL): boolean {
  if (url.username || url.password) return false
  if (url.protocol === 'https:') return true
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return true
  return false
}

export function assertSecureMcpEndpoint(url: URL): void {
  if (url.username || url.password) {
    throw new McpSsrfError('embedded_credentials', url.origin, 'embedded credentials are not allowed in URL')
  }
  if (!isSecureMcpEndpoint(url)) {
    throw new McpSsrfError('insecure', url.origin, 'URL must use https:// (or http:// on loopback)')
  }
}

export async function defaultAddressLookup(hostname: string): Promise<readonly string[]> {
  const bare = stripBracketsAndZone(hostname)
  if (isIP(bare) !== 0) return [bare]
  const rows = await dnsLookup(bare, { all: true, verbatim: true })
  return rows.map((r) => r.address)
}

async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined, origin: string): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    throw new McpSsrfError('timeout', origin, 'request aborted or timed out')
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new McpSsrfError('timeout', origin, 'request aborted or timed out'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

async function resolveHostAddresses(
  url: URL,
  lookup: AddressLookup,
  signal: AbortSignal | undefined,
): Promise<readonly string[]> {
  const bare = stripBracketsAndZone(url.hostname)
  if (isIP(bare) !== 0) return [bare]
  let addrs: readonly string[]
  try {
    addrs = await untilAborted(lookup(bare), signal, url.origin)
  } catch (err) {
    if (err instanceof McpSsrfError) throw err
    throw new McpSsrfError('lookup_failed', url.origin, 'DNS lookup failed')
  }
  if (!addrs || addrs.length === 0) {
    throw new McpSsrfError('lookup_failed', url.origin, 'DNS returned no addresses')
  }
  return addrs
}

export interface SsrfFetchOptions {
  /** Primary MCP server URL; determines public-resource vs loopback-target policy. */
  resourceUrl?: string | undefined
  /** Whether to follow same-origin / valid redirects (default: true for buffered, configurable for stream). */
  allowRedirects?: boolean | undefined
  /** When true, refuse ALL cross-origin redirects (including http:80 <-> https:443), even without auth/body. */
  blockCrossOriginRedirects?: boolean | undefined
  /** Maximum redirect hops (default: 5). */
  maxRedirects?: number | undefined
  /** Maximum buffered response bytes for `createSsrfGuardedFetch` (default: 1 MiB). */
  maxBytes?: number | undefined
  /** Request timeout in ms (default: 20_000). For streaming mode, bounds header wait only unless keepSignalActive=true. */
  timeoutMs?: number | undefined
  /** Optional external abort signal. */
  signal?: AbortSignal | undefined
  /** Test seam for DNS resolution. */
  lookup?: AddressLookup | undefined
  /** Test seam for underlying fetch implementation. */
  fetchFn?: typeof fetch | undefined
  /** Explicit override allowing private/non-loopback IPs (only for isolated tests; metadata IPs remain blocked). */
  allowPrivateIp?: boolean | undefined
}

function carriesCredential(init?: RequestInit): boolean {
  if (init?.body !== undefined && init.body !== null) return true
  if (!init?.headers) return false
  const headers = new Headers(init.headers)
  return headers.has('authorization') || headers.has('cookie') || headers.has('proxy-authorization')
}

async function assertUrlAllowed(
  url: URL,
  opts: {
    resourceIsLoopbackTarget: boolean | null
    allowPrivateIp: boolean
    lookup: AddressLookup
    signal: AbortSignal | undefined
  },
): Promise<void> {
  assertSecureMcpEndpoint(url)
  const addrs = await resolveHostAddresses(url, opts.lookup, opts.signal)
  for (const addr of addrs) {
    if (isMetadataIp(addr)) {
      throw new McpSsrfError('private_endpoint', url.origin, 'cloud metadata IP is blocked')
    }
  }
  if (opts.allowPrivateIp) return

  if (opts.resourceIsLoopbackTarget === true) {
    // Direct loopback MCP target: allow explicit loopback endpoints resolving to loopback IPs, or public IPs.
    if (isLoopbackHost(url.hostname)) {
      for (const addr of addrs) {
        if (!isLoopbackIp(addr)) {
          throw new McpSsrfError('private_endpoint', url.origin, 'loopback host resolved to non-loopback IP')
        }
      }
      return
    }
    for (const addr of addrs) {
      if (!isPublicIp(addr)) {
        throw new McpSsrfError('private_endpoint', url.origin, 'non-public IP address blocked')
      }
    }
    return
  }

  if (opts.resourceIsLoopbackTarget === null && isLoopbackHost(url.hostname)) {
    for (const addr of addrs) {
      if (!isLoopbackIp(addr)) {
        throw new McpSsrfError('private_endpoint', url.origin, 'loopback host resolved to non-loopback IP')
      }
    }
    return
  }

  // Public resource (or standalone non-loopback target): every hop must resolve strictly to public IPs.
  for (const addr of addrs) {
    if (!isPublicIp(addr)) {
      throw new McpSsrfError('private_endpoint', url.origin, 'non-public IP address blocked')
    }
  }
}

function toUrl(input: string | URL | Request): URL {
  if (typeof input === 'string') return new URL(input)
  if (input instanceof URL) return new URL(input.href)
  return new URL(input.url)
}

async function cancelBodyQuietly(res: Response): Promise<void> {
  try {
    await res.body?.cancel()
  } catch {
    /* ignore */
  }
}

async function readBoundedResponse(res: Response, maxBytes: number, origin: string): Promise<Response> {
  const headers = new Headers(res.headers)
  headers.delete('content-encoding')
  headers.delete('content-length')
  if (NO_BODY_STATUSES.has(res.status) || !res.body) {
    await cancelBodyQuietly(res)
    return new Response(null, { status: res.status, statusText: res.statusText, headers })
  }

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new McpSsrfError('too_large', origin, `response exceeded ${maxBytes} bytes`)
      }
      chunks.push(value)
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined)
    if (err instanceof McpSsrfError) throw err
    throw err
  }

  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new Response(body, { status: res.status, statusText: res.statusText, headers })
}

async function executeGuardedFetch(
  input: string | URL | Request,
  init: RequestInit | undefined,
  opts: SsrfFetchOptions,
  mode: 'buffered' | 'stream',
): Promise<Response> {
  const lookup = opts.lookup ?? defaultAddressLookup
  const fetchFn = opts.fetchFn ?? fetch
  const allowRedirects = opts.allowRedirects ?? true
  const blockCrossOriginRedirects = opts.blockCrossOriginRedirects ?? false
  const maxRedirects = opts.maxRedirects ?? DEFAULT_SSRF_MAX_REDIRECTS
  const maxBytes = opts.maxBytes ?? DEFAULT_SSRF_MAX_BYTES
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SSRF_TIMEOUT_MS
  const allowPrivateIp = opts.allowPrivateIp ?? false

  let baseInit: RequestInit
  let requestSignal: AbortSignal | undefined
  let requestToBuffer: Request | undefined
  if (input instanceof Request) {
    const merged = init !== undefined ? new Request(input, init) : input
    let bodyValue: RequestInit['body']
    if (init?.body !== undefined && !(init.body instanceof FormData)) {
      bodyValue = init.body
    } else if (merged.body !== null) {
      // Buffer Request body (or FormData serialized with merged.headers boundary) once before redirects so 307/308 replays cleanly.
      requestToBuffer = merged
      bodyValue = null
    } else {
      bodyValue = null
    }
    baseInit = {
      method: merged.method,
      headers: merged.headers,
      body: bodyValue,
    }
    if (bodyValue instanceof ReadableStream) {
      ;(baseInit as Record<string, unknown>)['duplex'] = 'half'
    }
    requestSignal = merged.signal
  } else {
    baseInit = { ...(init ?? {}) }
    if (baseInit.body instanceof ReadableStream) {
      ;(baseInit as Record<string, unknown>)['duplex'] = 'half'
    }
    requestSignal = init?.signal ?? undefined
  }

  let currentUrl = toUrl(input)
  let currentInit: RequestInit = { ...baseInit }

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new McpSsrfError('timeout', currentUrl.origin, 'request timed out')), timeoutMs)
  timer.unref?.()

  const signals: AbortSignal[] = [ac.signal]
  if (opts.signal) signals.push(opts.signal)
  if (requestSignal) signals.push(requestSignal)
  const combinedSignal = AbortSignal.any(signals)

  try {
    // Evaluate resourceUrl policy lazily so public resources forbid all non-public hops.
    let resourceIsLoopbackTarget: boolean | null = null
    if (opts.resourceUrl !== undefined) {
      const resourceUrl = new URL(opts.resourceUrl)
      assertSecureMcpEndpoint(resourceUrl)
      const resourceAddrs = await resolveHostAddresses(resourceUrl, lookup, combinedSignal)
      for (const addr of resourceAddrs) {
        if (isMetadataIp(addr)) {
          throw new McpSsrfError('private_endpoint', resourceUrl.origin, 'cloud metadata IP is blocked')
        }
      }
      if (isLoopbackHost(resourceUrl.hostname)) {
        for (const addr of resourceAddrs) {
          if (!isLoopbackIp(addr)) {
            throw new McpSsrfError('private_endpoint', resourceUrl.origin, 'loopback host resolved to non-loopback IP')
          }
        }
        resourceIsLoopbackTarget = true
      } else {
        if (!allowPrivateIp && resourceAddrs.some((addr) => !isPublicIp(addr))) {
          throw new McpSsrfError('private_endpoint', resourceUrl.origin, 'non-public IP address blocked')
        }
        resourceIsLoopbackTarget = false
      }
    }

    for (let hop = 0; ; hop++) {
      await assertUrlAllowed(currentUrl, {
        resourceIsLoopbackTarget,
        allowPrivateIp,
        lookup,
        signal: combinedSignal,
      })

      if (requestToBuffer) {
        currentInit = {
          ...currentInit,
          body: new Uint8Array(
            await untilAborted(requestToBuffer.arrayBuffer(), combinedSignal, currentUrl.origin),
          ),
        }
        requestToBuffer = undefined
      }

      const res = await fetchFn(currentUrl.href, {
        ...currentInit,
        redirect: 'manual',
        signal: combinedSignal,
      })

      if (res.type === 'opaqueredirect' || res.status === 0) {
        await cancelBodyQuietly(res)
        throw new McpSsrfError('redirect_origin', currentUrl.origin, 'opaque redirect rejected')
      }

      if (!REDIRECT_STATUSES.has(res.status)) {
        if (mode === 'stream') {
          clearTimeout(timer)
          return res
        }
        return await readBoundedResponse(res, maxBytes, currentUrl.origin)
      }

      await cancelBodyQuietly(res)

      if (!allowRedirects) {
        throw new McpSsrfError('redirect_origin', currentUrl.origin, 'redirects are not allowed')
      }
      if (hop >= maxRedirects) {
        throw new McpSsrfError('too_many_redirects', currentUrl.origin, `exceeded ${maxRedirects} redirects`)
      }

      const location = res.headers.get('location')
      if (!location) {
        throw new McpSsrfError('redirect_origin', currentUrl.origin, 'redirect missing Location header')
      }
      let nextUrl: URL
      try {
        nextUrl = new URL(location, currentUrl)
      } catch {
        throw new McpSsrfError('redirect_origin', currentUrl.origin, 'invalid redirect Location')
      }

      const crossOrigin = nextUrl.origin !== currentUrl.origin
      if (crossOrigin && (blockCrossOriginRedirects || carriesCredential(currentInit))) {
        throw new McpSsrfError('redirect_origin', nextUrl.origin, 'cross-origin redirect refused')
      }

      if (res.status === 301 || res.status === 302 || res.status === 303) {
        const nextHeaders = new Headers(currentInit.headers)
        nextHeaders.delete('content-length')
        nextHeaders.delete('content-type')
        currentInit = {
          ...currentInit,
          method: 'GET',
          body: null,
          headers: nextHeaders,
        }
        delete (currentInit as Record<string, unknown>)['duplex']
      }

      currentUrl = nextUrl
    }
  } finally {
    clearTimeout(timer)
  }
}

/** Buffered SSRF-guarded fetch (default 1 MiB body limit, manual redirect checks). Ideal for OAuth / JSON endpoints. */
export function createSsrfGuardedFetch(opts: SsrfFetchOptions = {}): typeof fetch {
  return (input: string | URL | Request, init?: RequestInit) =>
    executeGuardedFetch(input, init, opts, 'buffered')
}

/** Streaming SSRF-guarded fetch (no full-body buffering; header timer cleared once response headers arrive). */
export function createSsrfGuardedStreamFetch(opts: SsrfFetchOptions = {}): typeof fetch {
  return (input: string | URL | Request, init?: RequestInit) =>
    executeGuardedFetch(input, init, opts, 'stream')
}
