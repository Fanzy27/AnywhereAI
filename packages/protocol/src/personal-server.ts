/**
 * Shared schemas and strict security validators for "Personal Computer as Server (Mobile Remote Access)".
 * Enforces:
 * - Strict `.ts.net` hostname regex (no wildcards, no path/query/control chars, >= 3 DNS labels)
 * - Strict `https://login.tailscale.com/...` allowlist for Tailscale auth URLs
 * - Strict single-FQDN `https://` custom tunnel validation (blocks loopback, RFC1918, metadata, wildcards, credentials)
 * - Strict SSRF IP blocklist for DNS resolution validation (IPv4, IPv6, IPv4-mapped IPv6 dotted & hex)
 * - Strict RFC1918 LAN bind IPv4 validation & private-network inbound remote IP filtering
 */
import { z } from 'zod'

export const PersonalServerModeSchema = z.enum(['tailscale', 'custom_tunnel', 'lan'])
export type PersonalServerMode = z.infer<typeof PersonalServerModeSchema>

export const TailscaleHttpsPortSchema = z.union([z.literal(443), z.literal(8443)])
export type TailscaleHttpsPort = z.infer<typeof TailscaleHttpsPortSchema>

export const TailscaleProbeStateSchema = z.enum([
  'not_installed',
  'needs_login',
  'stopped',
  'https_off',
  'ready',
  'running',
  'serve_auth_required',
  'port_conflict',
  'error',
])
export type TailscaleProbeState = z.infer<typeof TailscaleProbeStateSchema>

export const TailscaleProbeResultSchema = z.object({
  state: TailscaleProbeStateSchema,
  installed: z.boolean(),
  binaryPath: z.string().optional(),
  version: z.string().optional(),
  backendState: z.string().optional(),
  dnsName: z.string().optional(),
  tailnetName: z.string().optional(),
  httpsEnabled: z.boolean(),
  certDomains: z.array(z.string()).default([]),
  httpsPort: TailscaleHttpsPortSchema.optional(),
  publicUrl: z.string().optional(),
  activeProxyTarget: z.string().optional(),
  portDrifted: z.boolean().optional(),
  conflictPort: z.number().int().optional(),
  conflictTarget: z.string().optional(),
  derpRegion: z.string().optional(),
  derpSlow: z.boolean().optional(),
  latencyMs: z.number().nonnegative().optional(),
  authUrl: z.string().optional(),
  errorCode: z.string().optional(),
  errorDetail: z.string().optional(),
})
export type TailscaleProbeResult = z.infer<typeof TailscaleProbeResultSchema>

export const LanInterfaceSchema = z.object({
  name: z.string(),
  address: z.string(),
  family: z.literal('IPv4'),
  recommended: z.boolean().optional(),
})
export type LanInterface = z.infer<typeof LanInterfaceSchema>

export const PersonalServerStatusSchema = z.object({
  enabled: z.boolean(),
  active: z.boolean(),
  paused: z.boolean().optional(),
  mode: PersonalServerModeSchema,
  gatewayPort: z.number().int().min(0).max(65_535),
  publicUrl: z.string().optional(),
  allowedHost: z.string().optional(),
  tailscaleHttpsPort: TailscaleHttpsPortSchema.default(443),
  customUrl: z.string().optional(),
  lanIp: z.string().optional(),
  lanPort: z.number().int().min(1024).max(65_535).optional(),
  lanConfirmed: z.boolean().optional(),
  preventSleep: z.boolean().default(false),
  preventSleepActive: z.boolean().default(false),
  autoRestore: z.boolean().default(true),
  derpRegion: z.string().optional(),
  derpSlow: z.boolean().optional(),
  errorCode: z.string().optional(),
  errorDetail: z.string().optional(),
  authUrl: z.string().optional(),
  conflictPort: z.number().int().optional(),
  conflictTarget: z.string().optional(),
  tailscale: TailscaleProbeResultSchema.optional(),
  updatedAt: z.number().int().nonnegative().optional(),
})
export type PersonalServerStatus = z.infer<typeof PersonalServerStatusSchema>

export const CustomTunnelVerifyResultSchema = z.object({
  ok: z.boolean(),
  url: z.string().optional(),
  host: z.string().optional(),
  latencyMs: z.number().nonnegative().optional(),
  resolvedIps: z.array(z.string()).optional(),
  code: z.string().optional(),
  detail: z.string().optional(),
})
export type CustomTunnelVerifyResult = z.infer<typeof CustomTunnelVerifyResultSchema>

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const VALID_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?)$/
const NUMERIC_OR_HEX_LABEL_RE = /^(?:\d+|0x[0-9a-f]+)$/i
const IPV6_HEXTET_RE = /^[0-9a-f]{1,4}$/i
const IPV6_ZONE_RE = /^[a-z0-9._-]+$/i
const TS_NET_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\.ts\.net$/
const CTRL_OR_WS_RE = /[\u0000-\u0020\u007f]/

interface ParsedOriginUrl {
  protocol: 'http:' | 'https:'
  hostname: string
  port: string
  pathname: string
  search: string
  hash: string
  hasCredentials: boolean
}

/** Pure isomorphic strict HTTP(S) URL parser (no DOM or Node global `URL` dependency). */
function parseStrictHttpUrl(raw: string): ParsedOriginUrl | null {
  const m = /^(https?):\/\/([^/?#]*)(\/[^?#]*)?(\?[^#]*)?(#.*)?$/i.exec(raw)
  if (!m) return null
  const protocol = `${m[1]!.toLowerCase()}:` as 'http:' | 'https:'
  const authority = m[2] ?? ''
  const pathname = m[3] ?? ''
  const search = m[4] ?? ''
  const hash = m[5] ?? ''
  if (!authority) return null
  const hasCredentials = authority.includes('@')
  const hostPort = hasCredentials ? authority.slice(authority.lastIndexOf('@') + 1) : authority
  let hostname = ''
  let port = ''
  if (hostPort.startsWith('[')) {
    const closeIdx = hostPort.indexOf(']')
    if (closeIdx === -1) return null
    hostname = hostPort.slice(1, closeIdx).toLowerCase()
    const rest = hostPort.slice(closeIdx + 1)
    if (rest) {
      if (!/^:\d{1,5}$/.test(rest)) return null
      port = rest.slice(1)
    }
  } else {
    const colonIdx = hostPort.indexOf(':')
    if (colonIdx !== -1) {
      if (hostPort.indexOf(':', colonIdx + 1) !== -1) return null
      hostname = hostPort.slice(0, colonIdx).toLowerCase()
      const p = hostPort.slice(colonIdx + 1)
      if (!/^\d{1,5}$/.test(p)) return null
      port = p
    } else {
      hostname = hostPort.toLowerCase()
    }
  }
  if (!hostname) return null
  if (port) {
    const n = Number(port)
    if (!Number.isInteger(n) || n < 1 || n > 65_535) return null
  }
  return { protocol, hostname, port, pathname, search, hash, hasCredentials }
}

/** Normalize and strictly validate a Tailscale MagicDNS hostname (`<machine>.<tailnet>.ts.net`). */
export function normalizeTailscaleHostname(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/\.$/, '').toLowerCase()
  if (!trimmed || trimmed.length > 253 || CTRL_OR_WS_RE.test(trimmed)) return null
  if (!TS_NET_RE.test(trimmed)) return null
  return trimmed
}

export function isValidTailscaleHostname(raw: unknown): boolean {
  return normalizeTailscaleHostname(raw) !== null
}

/** Only allow Tailscale auth / Serve consent links strictly hosted on `https://login.tailscale.com/...`. */
export function isAllowedTailscaleAuthUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  const s = raw.trim()
  if (!s || s.length > 1024 || CTRL_OR_WS_RE.test(s)) return false
  const u = parseStrictHttpUrl(s)
  if (!u) return false
  if (u.protocol !== 'https:') return false
  if (u.hasCredentials) return false
  if (u.hostname !== 'login.tailscale.com') return false
  if (u.port && u.port !== '443') return false
  return true
}

/** Parse a strict dotted-quad IPv4 string (no octal/hex/leading-zero tricks) into 4 octets. */
export function parseStrictIpv4(raw: unknown): [number, number, number, number] | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!/^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/.test(s)) {
    return null
  }
  const parts = s.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!]
}

/** True only for RFC1918 LAN IPv4 addresses eligible for binding Mode 3 (10/8, 172.16/12, 192.168/16). */
export function isPrivateLanIpv4(raw: unknown): boolean {
  const octets = parseStrictIpv4(raw)
  if (!octets) return false
  const [a, b] = octets
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

/** Parse a strict IPv6 literal (supporting `::`, expanded form, optional `%zone`, and embedded dotted-quad IPv4 tail) into 8×16-bit hextets. */
export function parseStrictIpv6(raw: unknown): [number, number, number, number, number, number, number, number] | null {
  if (typeof raw !== 'string') return null
  let s = raw.trim()
  if (!s || CTRL_OR_WS_RE.test(s)) return null
  if (s.startsWith('[') || s.endsWith(']')) {
    if (!s.startsWith('[') || !s.endsWith(']')) return null
    s = s.slice(1, -1)
  }
  const pctIdx = s.indexOf('%')
  if (pctIdx !== -1) {
    const zone = s.slice(pctIdx + 1)
    if (!zone || !IPV6_ZONE_RE.test(zone)) return null
    s = s.slice(0, pctIdx)
  }
  if (!s.includes(':')) return null
  const dblParts = s.split('::')
  if (dblParts.length > 2) return null

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (side === '') return []
    if (side.startsWith(':') || side.endsWith(':')) return null
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!
      if (!tok) return null
      if (tok.includes('.')) {
        if (!allowIpv4Tail || i !== tokens.length - 1) return null
        const v4 = parseStrictIpv4(tok)
        if (!v4) return null
        out.push(((v4[0] << 8) | v4[1]) & 0xffff, ((v4[2] << 8) | v4[3]) & 0xffff)
      } else {
        if (!IPV6_HEXTET_RE.test(tok)) return null
        out.push(parseInt(tok, 16))
      }
    }
    return out
  }

  let hextets: number[]
  if (dblParts.length === 2) {
    const left = parseSide(dblParts[0]!, false)
    const right = parseSide(dblParts[1]!, true)
    if (!left || !right) return null
    const missing = 8 - (left.length + right.length)
    if (missing < 1) return null
    hextets = [...left, ...new Array<number>(missing).fill(0), ...right]
  } else {
    const full = parseSide(dblParts[0]!, true)
    if (!full || full.length !== 8) return null
    hextets = full
  }
  if (hextets.length !== 8) return null
  return [
    hextets[0]!,
    hextets[1]!,
    hextets[2]!,
    hextets[3]!,
    hextets[4]!,
    hextets[5]!,
    hextets[6]!,
    hextets[7]!,
  ]
}

/** Extract embedded IPv4 octets from canonical/expanded IPv4-mapped IPv6 (`::ffff:0:0/96`). */
function extractMappedIpv4FromHextets(
  h: [number, number, number, number, number, number, number, number],
): [number, number, number, number] | null {
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return [(h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff]
  }
  return null
}

function isBlockedIpv4Octets(v4: [number, number, number, number]): boolean {
  const [a, b, c] = v4
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true
  if (a === 203 && b === 0 && c === 113) return true
  if (a >= 224) return true
  return false
}

function isPrivateClientIpv4Octets(v4: [number, number, number, number]): boolean {
  const [a, b] = v4
  if (a === 127) return true
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true // Tailscale CGNAT
  return false
}

/** True when an inbound remote socket IP is from a trusted private LAN / loopback / Tailscale CGNAT range. */
export function isPrivateClientRemoteIp(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  const cleaned = raw.trim()
  if (!cleaned) return false
  const v4 = parseStrictIpv4(cleaned)
  if (v4) return isPrivateClientIpv4Octets(v4)
  const h = parseStrictIpv6(cleaned)
  if (!h) return false
  const mapped = extractMappedIpv4FromHextets(h)
  if (mapped) return isPrivateClientIpv4Octets(mapped)
  // IPv6 loopback ::1
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
    return true
  }
  // IPv6 ULA fc00::/7
  if ((h[0] & 0xfe00) === 0xfc00) return true
  // IPv6 link-local fe80::/10
  if ((h[0] & 0xffc0) === 0xfe80) return true
  return false
}

/** True when a resolved IP must be blocked during custom-tunnel DNS SSRF verification (strictly fail-closed). */
export function isBlockedSsrfIp(raw: unknown): boolean {
  if (typeof raw !== 'string') return true
  const cleaned = raw.trim()
  if (!cleaned) return true
  const v4 = parseStrictIpv4(cleaned)
  if (v4) return isBlockedIpv4Octets(v4)
  const h = parseStrictIpv6(cleaned)
  if (!h) return true // Fail closed on unparseable / non-canonical IPv4/IPv6 strings
  const mapped = extractMappedIpv4FromHextets(h)
  if (mapped) return isBlockedIpv4Octets(mapped)
  // ::/96 — covers unspecified ::, loopback ::1, and deprecated IPv4-compatible ::a.b.c.d
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return true
  // ::ffff:0:0:0/96 — RFC 2765 IPv4-translated addresses
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) return true
  // 64:ff9b::/96 (RFC 6052 well-known NAT64) and 64:ff9b:1::/48 (RFC 8215 local-use NAT64)
  if (h[0] === 0x0064 && h[1] === 0xff9b && ((h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) || h[2] === 0x0001)) {
    return true
  }
  // 100::/64 — RFC 6666 Discard-Only
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true
  // 2001::/32 — RFC 4380 Teredo tunneling
  if (h[0] === 0x2001 && h[1] === 0x0000) return true
  // 2001:db8::/32 — RFC 3849 Documentation
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true
  // 2002::/16 — RFC 3056 6to4 (can embed arbitrary IPv4)
  if (h[0] === 0x2002) return true
  // fc00::/7 — Unique local address (ULA)
  if ((h[0] & 0xfe00) === 0xfc00) return true
  // fe80::/10 — Link-local unicast
  if ((h[0] & 0xffc0) === 0xfe80) return true
  // fec0::/10 — Deprecated site-local
  if ((h[0] & 0xffc0) === 0xfec0) return true
  // ff00::/8 — Multicast
  if ((h[0] & 0xff00) === 0xff00) return true
  return false
}

export type CustomTunnelValidation =
  | { ok: true; url: string; host: string; hostname: string }
  | { ok: false; code: 'E_VALIDATION' | 'E_HTTPS_REQUIRED' | 'E_SSRF_BLOCKED'; reason: string }

/** Strictly validate a Mode 2 custom domain / Cloudflare Tunnel HTTPS base URL. */
export function validateCustomTunnelUrl(raw: unknown): CustomTunnelValidation {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'E_VALIDATION', reason: 'empty_url' }
  }
  const s = raw.trim()
  if (!s || s.length > 300 || CTRL_OR_WS_RE.test(s) || s.includes('\\')) {
    return { ok: false, code: 'E_VALIDATION', reason: 'invalid_chars' }
  }
  if (s.includes('*')) {
    return { ok: false, code: 'E_VALIDATION', reason: 'wildcard_forbidden' }
  }
  const u = parseStrictHttpUrl(s)
  if (!u) {
    return { ok: false, code: 'E_VALIDATION', reason: 'invalid_url' }
  }
  if (u.protocol !== 'https:') {
    return { ok: false, code: 'E_HTTPS_REQUIRED', reason: 'https_required' }
  }
  if (u.hasCredentials) {
    return { ok: false, code: 'E_VALIDATION', reason: 'credentials_forbidden' }
  }
  if (u.search || u.hash) {
    return { ok: false, code: 'E_VALIDATION', reason: 'query_or_hash_forbidden' }
  }
  if (u.pathname !== '' && u.pathname !== '/') {
    return { ok: false, code: 'E_VALIDATION', reason: 'subpath_forbidden' }
  }
  const hostname = u.hostname
  if (!hostname || hostname.length > 253) {
    return { ok: false, code: 'E_VALIDATION', reason: 'invalid_hostname' }
  }
  const hostNoTrailDot = hostname.replace(/\.$/, '')
  if (
    hostNoTrailDot === 'localhost' ||
    hostNoTrailDot.endsWith('.localhost') ||
    hostNoTrailDot.endsWith('.local') ||
    hostNoTrailDot.endsWith('.internal') ||
    hostNoTrailDot.endsWith('.arpa')
  ) {
    return { ok: false, code: 'E_SSRF_BLOCKED', reason: 'local_domain_forbidden' }
  }
  const labels = hostname.split('.')
  // Reject raw IP literals (v4, v6, or octal/hex/short decimal IPv4 forms) — Mode 2 requires a real HTTPS FQDN.
  if (
    parseStrictIpv4(hostname) !== null ||
    hostname.includes(':') ||
    (labels.length >= 1 && labels.every((l: string) => NUMERIC_OR_HEX_LABEL_RE.test(l)))
  ) {
    return { ok: false, code: 'E_SSRF_BLOCKED', reason: 'ip_literal_forbidden' }
  }
  if (labels.length < 2 || labels.some((l: string) => !DNS_LABEL_RE.test(l))) {
    return { ok: false, code: 'E_VALIDATION', reason: 'invalid_fqdn' }
  }
  if (!VALID_TLD_RE.test(labels[labels.length - 1]!)) {
    return { ok: false, code: 'E_VALIDATION', reason: 'invalid_tld' }
  }
  const port = u.port && u.port !== '443' ? `:${u.port}` : ''
  const host = `${hostname}${port}`
  const url = `https://${host}`
  return { ok: true, url, host, hostname }
}

/** Validate a non-loopback origin suitable for pairing cards (`https://` or `http://` private LAN). */
export function normalizePairingPublicUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const s = raw.trim()
  if (!s || s.length > 300 || CTRL_OR_WS_RE.test(s) || s.includes('\\')) return undefined
  const u = parseStrictHttpUrl(s)
  if (!u) return undefined
  if (u.hasCredentials || u.search || u.hash) return undefined
  if (u.pathname !== '' && u.pathname !== '/') return undefined
  const host = u.hostname
  if (!host || host.length > 253 || host.endsWith('.')) return undefined
  if (host === 'localhost' || host.endsWith('.localhost')) return undefined

  if (host.includes(':')) {
    const h = parseStrictIpv6(host)
    if (!h) return undefined
    // Block ::/96 (unspecified ::, loopback ::1, IPv4-compatible) and IPv4-translated ::ffff:0:0:0/96
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return undefined
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) return undefined
    // Block link-local fe80::/10 and multicast ff00::/8
    if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xff00) === 0xff00) return undefined
    const mapped = extractMappedIpv4FromHextets(h)
    if (mapped && (mapped[0] === 127 || mapped[0] === 0 || (mapped[0] === 169 && mapped[1] === 254))) {
      return undefined
    }
  } else {
    const v4 = parseStrictIpv4(host)
    if (v4) {
      if (v4[0] === 127 || v4[0] === 0 || (v4[0] === 169 && v4[1] === 254) || v4[0] >= 224) {
        return undefined
      }
    } else {
      const labels = host.split('.')
      // Reject non-canonical numeric/octal/hex/short IPv4 forms (e.g. 0177.0.0.1, 0x7f.0.0.1, 127.1, 2130706433)
      if (labels.every((l: string) => NUMERIC_OR_HEX_LABEL_RE.test(l))) return undefined
      if (labels.some((l: string) => !DNS_LABEL_RE.test(l))) return undefined
      if (labels.length >= 2 && !VALID_TLD_RE.test(labels[labels.length - 1]!)) return undefined
    }
  }

  const isDefaultPort = (u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80')
  const portSuffix = u.port && !isDefaultPort ? `:${u.port}` : ''
  const hostFormatted = host.includes(':') ? `[${host}]` : host
  return `${u.protocol}//${hostFormatted}${portSuffix}`
}
