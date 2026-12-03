/**
 * Shared MCP (Model Context Protocol) schemas, eligibility predicates, slug & tool-name helpers.
 * Isomorphic (zero Node/DOM-only imports; compiles under `types: []` and `lib: ['ES2023']`).
 */
import { z } from 'zod'
import { looseObject, Id, EpochMs, JsonObject } from './common.ts'

// ── Super Agent Eligibility (R1) ──────────────────────────────────────────────────────────────────────────────────

export const BUILTIN_MONITOR_AGENT_ID = 'ag_monitor'
export const BUILTIN_REPORTER_AGENT_ID = 'ag_reporter'
export const BUILTIN_MONITOR_BOT_NAME = '信息源Bot'
export const BUILTIN_REPORTER_BOT_NAME = '简报Bot'
export const LEGACY_BUILTIN_MONITOR_BOT_NAMES: readonly string[] = ['监控员']
export const LEGACY_BUILTIN_REPORTER_BOT_NAMES: readonly string[] = ['报告员']

const MONITOR_NAME_SET = new Set(
  [BUILTIN_MONITOR_BOT_NAME, ...LEGACY_BUILTIN_MONITOR_BOT_NAMES].map((s) => s.trim().toLowerCase()),
)
const REPORTER_NAME_SET = new Set(
  [BUILTIN_REPORTER_BOT_NAME, ...LEGACY_BUILTIN_REPORTER_BOT_NAMES].map((s) => s.trim().toLowerCase()),
)

export function isBuiltinMonitorBotName(name: string | null | undefined): boolean {
  if (typeof name !== 'string') return false
  const clean = name.trim().toLowerCase()
  return clean.length > 0 && MONITOR_NAME_SET.has(clean)
}

export function isBuiltinReporterBotName(name: string | null | undefined): boolean {
  if (typeof name !== 'string') return false
  const clean = name.trim().toLowerCase()
  return clean.length > 0 && REPORTER_NAME_SET.has(clean)
}

export function isBuiltinWorkerBotName(name: string | null | undefined): boolean {
  return isBuiltinMonitorBotName(name) || isBuiltinReporterBotName(name)
}

export interface McpEligibleAgentLike {
  id?: string | undefined
  kind?: string | undefined
  name?: string | undefined
  role?: string | undefined
  projectId?: string | undefined
}

export interface McpEligibilityOpts {
  monitorId?: string | undefined
  reporterId?: string | undefined
  /** @deprecated Project Bots are now eligible for explicit MCP bindings; retained for backward type compatibility. */
  projectBotIds?: Iterable<string> | undefined
}

/**
 * Pure classification predicate determining whether an agent is a Super Agent eligible for MCP bindings/tools.
 * Returns `true` ONLY for `kind === 'super'` (`chief`) OR `kind === 'server-bot'` (including user Bots and
 * Managed Project Bots) NOT matching built-in background workers (`ag_monitor`, `ag_reporter`, `opts.monitorId`,
 * `opts.reporterId`, `'信息源Bot'`, `'简报Bot'`, or legacy `'监控员'`/`'报告员'`).
 */
export function isSuperAgentEligibleForMcp(
  agent: McpEligibleAgentLike | null | undefined,
  opts?: McpEligibilityOpts,
): boolean {
  if (!agent) return false
  const id = agent.id?.trim() ?? ''
  const kind = agent.kind?.trim() ?? ''
  const name = agent.name?.trim() ?? ''
  if (kind === 'super') return true
  if (kind !== 'server-bot') return false
  if (id === BUILTIN_MONITOR_AGENT_ID || id === BUILTIN_REPORTER_AGENT_ID) return false
  const monitorId = opts?.monitorId?.trim() ?? ''
  const reporterId = opts?.reporterId?.trim() ?? ''
  if (monitorId.length > 0 && id === monitorId) return false
  if (reporterId.length > 0 && id === reporterId) return false
  if (isBuiltinWorkerBotName(name) || isBuiltinWorkerBotName(id)) return false
  return true
}

// ── Server Slug & Tool Namespacing (Features 3, 8) ────────────────────────────────────────────────────────────────

export const RESERVED_MCP_SERVER_SLUGS: ReadonlySet<string> = new Set(['anywhere'])
export const MCP_SERVER_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/

export type SlugValidationResult =
  | { ok: true; slug: string }
  | { ok: false; reason: 'invalid_format' | 'reserved'; message: string }

export function validateMcpServerSlug(slug: string): SlugValidationResult {
  if (!MCP_SERVER_SLUG_RE.test(slug)) {
    return {
      ok: false,
      reason: 'invalid_format',
      message: 'slug must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/',
    }
  }
  if (RESERVED_MCP_SERVER_SLUGS.has(slug.toLowerCase())) {
    return {
      ok: false,
      reason: 'reserved',
      message: `slug "${slug}" is reserved`,
    }
  }
  return { ok: true, slug }
}

export const McpServerSlugSchema = z
  .string()
  .regex(MCP_SERVER_SLUG_RE, 'slug must start with alphanumeric and contain at most 32 [a-zA-Z0-9_-] characters')
  .refine((s) => !RESERVED_MCP_SERVER_SLUGS.has(s.toLowerCase()), 'slug "anywhere" is reserved')

// Pure-TS synchronous SHA-256 (FIPS 180-4) over UTF-8 bytes so `publicMcpToolName` works identically in browser & Node.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function utf8Bytes(s: string): number[] {
  const out: number[] = []
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) {
      out.push(c)
    } else if (c < 0x800) {
      out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f))
    } else if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
      if (d >= 0xdc00 && d <= 0xdfff) {
        const cp = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00)
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
        i++
      } else {
        out.push(0xef, 0xbf, 0xbd)
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      out.push(0xef, 0xbf, 0xbd)
    } else {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
    }
  }
  return out
}

export function sha256Hex(input: string): string {
  const bytes = utf8Bytes(input)
  const bitLen = bytes.length * 8
  bytes.push(0x80)
  while ((bytes.length % 64) !== 56) bytes.push(0)
  const hi = Math.floor(bitLen / 0x100000000)
  const lo = bitLen >>> 0
  bytes.push((hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff)
  bytes.push((lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19

  const w = new Uint32Array(64)
  for (let off = 0; off < bytes.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      const idx = off + i * 4
      w[i] = ((bytes[idx]! << 24) | (bytes[idx + 1]! << 16) | (bytes[idx + 2]! << 8) | bytes[idx + 3]!) >>> 0
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3)
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, '0')).join('')
}

/**
 * Derive the model-facing public name for one MCP tool (`<= 64` chars, `[A-Za-z0-9_-]`).
 * Matches `@deepseek-ai/dsh-mcp-client` `publicToolName(serverName, rawName)` character-for-character.
 */
export function publicMcpToolName(slug: string, rawName: string): string {
  const joined = `mcp__${slug}__${rawName}`
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (normalized === joined && normalized.length <= 64) return normalized
  const hash12 = sha256Hex(`${slug}\0${rawName}`).slice(0, 12)
  return `${normalized.slice(0, 51)}_${hash12}`
}

// ── Transport, Auth, URL, Header & Env Validation (Feature 5) ────────────────────────────────────────────────────

export const McpTransportSchema = z.enum(['streamable-http', 'sse', 'stdio'])
export type McpTransport = z.infer<typeof McpTransportSchema>

export const McpAuthTypeSchema = z.enum(['none', 'api_key', 'bearer', 'headers', 'oauth2'])
export type McpAuthType = z.infer<typeof McpAuthTypeSchema>

interface UrlParts {
  protocol: 'http:' | 'https:'
  userinfo: string
  hostname: string
  port: string
}

function parseHttpUrlParts(raw: string): UrlParts | null {
  if (raw.length === 0 || raw.length > 2048) return null
  if (raw.trim() !== raw || /[\x00-\x1f\x7f\s]/.test(raw)) return null
  const authMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#\\]*)/i.exec(raw)
  if (!authMatch) return null
  const scheme = authMatch[1]!.toLowerCase()
  if (scheme !== 'http' && scheme !== 'https') return null
  const rawAuthority = authMatch[2] ?? ''
  if (rawAuthority.includes('@')) return null
  if (!rawAuthority) return null

  const UrlCtor = (globalThis as unknown as {
    URL?: new (input: string) => { protocol: string; username: string; password: string; hostname: string; port: string }
  }).URL
  if (typeof UrlCtor === 'function') {
    try {
      const u = new UrlCtor(raw)
      const proto = u.protocol.toLowerCase()
      if (proto !== 'http:' && proto !== 'https:') return null
      if (!u.hostname) return null
      // Reject any embedded userinfo even if normalized by URL parser.
      if (u.username !== '' || u.password !== '') return null
      return {
        protocol: proto,
        userinfo: '',
        hostname: u.hostname.toLowerCase(),
        port: u.port,
      }
    } catch {
      return null
    }
  }

  // Fallback pure-ES parser when `globalThis.URL` is unavailable
  let hostname = rawAuthority.toLowerCase()
  let port = ''
  if (hostname.startsWith('[')) {
    const closeIdx = hostname.indexOf(']')
    if (closeIdx < 0) return null
    const rest = hostname.slice(closeIdx + 1)
    if (rest.startsWith(':')) port = rest.slice(1)
    else if (rest !== '') return null
    hostname = hostname.slice(0, closeIdx + 1)
  } else {
    const colonIdx = hostname.lastIndexOf(':')
    if (colonIdx >= 0) {
      port = hostname.slice(colonIdx + 1)
      hostname = hostname.slice(0, colonIdx)
    }
  }
  if (!hostname) return null
  if (port !== '') {
    if (!/^\d+$/.test(port)) return null
    const p = Number(port)
    if (!Number.isInteger(p) || p < 1 || p > 65535) return null
  }
  return { protocol: `${scheme}:`, userinfo: '', hostname, port }
}

export const McpUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((v) => parseHttpUrlParts(v) !== null, 'invalid http(s) MCP URL or embedded credentials not allowed')

/**
 * Normalizes URL origin: lowercase scheme + hostname and strips default ports `:80` (http) / `:443` (https).
 */
export function normalizeMcpUrlOrigin(url: string): string {
  const parts = parseHttpUrlParts(url.trim())
  if (!parts) throw new RangeError('invalid MCP URL')
  const effectivePort =
    (parts.protocol === 'http:' && parts.port === '80') ||
    (parts.protocol === 'https:' && parts.port === '443')
      ? ''
      : parts.port
  return `${parts.protocol}//${parts.hostname}${effectivePort ? `:${effectivePort}` : ''}`
}

export const MCP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/
export const McpHeaderNameSchema = z.string().regex(MCP_HEADER_NAME_RE, 'invalid HTTP header name')
export const McpHeaderValueSchema = z
  .string()
  .max(16_384)
  .refine((v) => !/[\r\n\0]/.test(v), 'header value must not contain CR, LF, or NUL')

export const MCP_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
export const McpEnvNameSchema = z.string().regex(MCP_ENV_NAME_RE, 'invalid environment variable name')
export const McpEnvValueSchema = z
  .string()
  .max(16_384)
  .refine((v) => !v.includes('\0'), 'environment variable value must not contain NUL')

export const McpSingleSecretInputSchema = z
  .object({
    value: z
      .string()
      .max(16_384)
      .refine((v) => !v.includes('\0'), 'secret value must not contain NUL')
      .optional(),
    keep: z.boolean().optional(),
  })
  .strict()
  .refine((r) => (r.keep === true) !== (r.value !== undefined), 'provide either value or keep: true, not both or neither')
export type McpSingleSecretInput = z.infer<typeof McpSingleSecretInputSchema>

export const McpSecretRowInputSchema = z
  .object({
    key: z.string().min(1).max(256),
    value: z
      .string()
      .max(16_384)
      .refine((v) => !v.includes('\0'), 'secret value must not contain NUL')
      .optional(),
    keep: z.boolean().optional(),
  })
  .strict()
  .refine((r) => (r.keep === true) !== (r.value !== undefined), 'provide either value or keep: true, not both or neither')
export type McpSecretRowInput = z.infer<typeof McpSecretRowInputSchema>

export const McpHeaderSecretRowInputSchema = McpSecretRowInputSchema.superRefine((row, ctx) => {
  if (!MCP_HEADER_NAME_RE.test(row.key)) {
    ctx.addIssue({ code: 'custom', path: ['key'], message: 'invalid HTTP header name' })
  }
  if (row.value !== undefined) {
    if (/[\r\n\0]/.test(row.value)) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: 'header value must not contain CR, LF, or NUL' })
    }
    if (row.value.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: 'header value must not be empty' })
    }
  }
})

export const McpHeaderSecretRowsInputSchema = z
  .array(McpHeaderSecretRowInputSchema)
  .max(64)
  .superRefine((rows, ctx) => {
    const seen = new Set<string>()
    rows.forEach((row, i) => {
      const lower = row.key.toLowerCase()
      if (seen.has(lower)) {
        ctx.addIssue({ code: 'custom', path: [i, 'key'], message: `duplicate header name "${row.key}"` })
      }
      seen.add(lower)
    })
  })

export const McpEnvSecretRowInputSchema = McpSecretRowInputSchema.superRefine((row, ctx) => {
  if (!MCP_ENV_NAME_RE.test(row.key)) {
    ctx.addIssue({ code: 'custom', path: ['key'], message: 'invalid environment variable name' })
  }
})

export const McpEnvSecretRowsInputSchema = z
  .array(McpEnvSecretRowInputSchema)
  .max(64)
  .superRefine((rows, ctx) => {
    const seen = new Set<string>()
    rows.forEach((row, i) => {
      if (seen.has(row.key)) {
        ctx.addIssue({ code: 'custom', path: [i, 'key'], message: `duplicate environment variable "${row.key}"` })
      }
      seen.add(row.key)
    })
  })

export const McpSecretRowViewSchema = looseObject({
  key: z.string().min(1).max(256),
  configured: z.boolean(),
})
export type McpSecretRowView = z.infer<typeof McpSecretRowViewSchema>

// ── Status, Tool, Server & Binding DTOs ───────────────────────────────────────────────────────────────────────────

export const McpAuthStatusSchema = z.enum([
  'unconfigured',
  'signed_out',
  'authorizing',
  'authorized',
  'expired',
  'needs_reauth',
  'error',
])
export type McpAuthStatus = z.infer<typeof McpAuthStatusSchema>

export const McpConnectionStatusSchema = z.enum([
  'disabled',
  'unknown',
  'connecting',
  'connected',
  'error',
])
export type McpConnectionStatus = z.infer<typeof McpConnectionStatusSchema>

export const McpCachedToolSchema = looseObject({
  name: z.string().min(1).max(200),
  publicName: z.string().min(1).max(64),
  description: z.string().max(8_000).optional(),
  inputSchema: JsonObject.optional(),
})
export type McpCachedTool = z.infer<typeof McpCachedToolSchema>

export const McpServerInfoSchema = looseObject({
  name: z.string().max(300).optional(),
  version: z.string().max(120).optional(),
  title: z.string().max(300).optional(),
})
export type McpServerInfo = z.infer<typeof McpServerInfoSchema>

export const McpOAuthModeSchema = z.enum(['auto', 'dcr', 'cimd', 'preconfigured'])
export type McpOAuthMode = z.infer<typeof McpOAuthModeSchema>

export const McpAuthConfigSchema = looseObject({
  apiKeyHeader: McpHeaderNameSchema.optional(),
  apiKeyPrefix: z
    .string()
    .max(64)
    .refine((v) => !/[\r\n\0]/.test(v), 'apiKeyPrefix must not contain CR, LF, or NUL')
    .optional(),
  oauthMode: McpOAuthModeSchema.optional(),
  clientId: z.string().min(1).max(500).optional(),
  scopes: z.array(z.string().min(1).max(200)).max(50).optional(),
  authorizationServer: McpUrlSchema.optional(),
  resource: McpUrlSchema.optional(),
  redirectUri: McpUrlSchema.optional(),
})
export type McpAuthConfig = z.infer<typeof McpAuthConfigSchema>

export const McpCommandSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((v) => v.trim() === v && !/[\r\n\0]/.test(v), 'invalid command')

export const McpArgSchema = z
  .string()
  .max(4096)
  .refine((v) => !v.includes('\0'), 'argument must not contain NUL')

export const McpServerCredentialsInputSchema = looseObject({
  apiKey: McpSingleSecretInputSchema.optional(),
  bearerToken: McpSingleSecretInputSchema.optional(),
  headers: McpHeaderSecretRowsInputSchema.optional(),
  env: McpEnvSecretRowsInputSchema.optional(),
  oauthClientSecret: McpSingleSecretInputSchema.optional(),
})
export type McpServerCredentialsInput = z.infer<typeof McpServerCredentialsInputSchema>

export const McpServerCredentialsViewSchema = looseObject({
  hasApiKey: z.boolean(),
  hasBearerToken: z.boolean(),
  headers: z.array(McpSecretRowViewSchema),
  env: z.array(McpSecretRowViewSchema),
  hasClientSecret: z.boolean(),
  hasAccessToken: z.boolean(),
  hasRefreshToken: z.boolean(),
})
export type McpServerCredentialsView = z.infer<typeof McpServerCredentialsViewSchema>

export const McpServerViewSchema = looseObject({
  id: Id,
  slug: McpServerSlugSchema,
  name: z.string().min(1).max(200),
  enabled: z.boolean(),
  transport: McpTransportSchema,
  url: McpUrlSchema.nullable().optional(),
  command: McpCommandSchema.nullable().optional(),
  args: z.array(McpArgSchema).max(64),
  cwd: McpArgSchema.nullable().optional(),
  authType: McpAuthTypeSchema,
  authConfig: McpAuthConfigSchema,
  credentials: McpServerCredentialsViewSchema,
  authStatus: McpAuthStatusSchema,
  connectionStatus: McpConnectionStatusSchema,
  lastError: z.string().max(4_000).nullable().optional(),
  lastTestedAt: EpochMs.nullable().optional(),
  lastLatencyMs: z.number().int().min(0).nullable().optional(),
  serverInfo: McpServerInfoSchema.nullable().optional(),
  instructions: z.string().max(100_000).nullable().optional(),
  cachedTools: z.array(McpCachedToolSchema),
  toolCallTimeoutMs: z.number().int().min(1_000).max(600_000).nullable().optional(),
  version: z.number().int().min(1),
  createdAt: EpochMs,
  updatedAt: EpochMs,
})
export type McpServerView = z.infer<typeof McpServerViewSchema>

export const McpServerSummarySchema = McpServerViewSchema.extend({
  toolCount: z.number().int().min(0),
  bindingCount: z.number().int().min(0),
})
export type McpServerSummary = z.infer<typeof McpServerSummarySchema>

export const McpServerCreateSchema = looseObject({
  slug: McpServerSlugSchema,
  name: z.string().trim().min(1).max(200),
  enabled: z.boolean().default(true),
  transport: McpTransportSchema,
  url: McpUrlSchema.optional(),
  command: McpCommandSchema.optional(),
  args: z.array(McpArgSchema).max(64).default([]),
  cwd: McpArgSchema.optional(),
  authType: McpAuthTypeSchema.default('none'),
  authConfig: McpAuthConfigSchema.default({}),
  credentials: McpServerCredentialsInputSchema.optional(),
  toolCallTimeoutMs: z.number().int().min(1_000).max(600_000).nullable().optional(),
  cachedTools: z
    .array(
      looseObject({
        name: z.string().min(1).max(200),
        description: z.string().max(8_000).optional(),
        inputSchema: JsonObject.optional(),
      }),
    )
    .max(500)
    .optional(),
}).superRefine((v, ctx) => {
  if (v.transport === 'stdio') {
    if (!v.command) {
      ctx.addIssue({ code: 'custom', path: ['command'], message: 'command is required for stdio transport' })
    }
    if (v.authType !== 'none') {
      ctx.addIssue({ code: 'custom', path: ['authType'], message: 'stdio transport only supports authType "none"' })
    }
  } else {
    if (!v.url) {
      ctx.addIssue({ code: 'custom', path: ['url'], message: `url is required for ${v.transport} transport` })
    }
  }
})
export type McpServerCreate = z.infer<typeof McpServerCreateSchema>

export const McpServerPatchSchema = looseObject({
  version: z.number().int().min(1),
  slug: McpServerSlugSchema.optional(),
  name: z.string().trim().min(1).max(200).optional(),
  enabled: z.boolean().optional(),
  transport: McpTransportSchema.optional(),
  url: McpUrlSchema.nullable().optional(),
  command: McpCommandSchema.nullable().optional(),
  args: z.array(McpArgSchema).max(64).optional(),
  cwd: McpArgSchema.nullable().optional(),
  authType: McpAuthTypeSchema.optional(),
  authConfig: McpAuthConfigSchema.optional(),
  credentials: McpServerCredentialsInputSchema.optional(),
  toolCallTimeoutMs: z.number().int().min(1_000).max(600_000).nullable().optional(),
}).superRefine((v, ctx) => {
  if (v.transport === 'stdio' && v.authType !== undefined && v.authType !== 'none') {
    ctx.addIssue({ code: 'custom', path: ['authType'], message: 'stdio transport only supports authType "none"' })
  }
})
export type McpServerPatch = z.infer<typeof McpServerPatchSchema>

export const McpParseRequestSchema = looseObject({
  input: z.string().min(1).max(65_536),
  name: z.string().trim().min(1).max(200).optional(),
})
export type McpParseRequest = z.infer<typeof McpParseRequestSchema>

export const McpParsedHeaderSchema = looseObject({
  key: McpHeaderNameSchema,
  value: McpHeaderValueSchema,
})

export const McpParsedEnvSchema = looseObject({
  key: McpEnvNameSchema,
  value: McpEnvValueSchema,
})

export const McpParsedCandidateSchema = looseObject({
  slug: McpServerSlugSchema,
  name: z.string().min(1).max(200),
  transport: McpTransportSchema,
  url: McpUrlSchema.optional(),
  command: McpCommandSchema.optional(),
  args: z.array(McpArgSchema).max(64).default([]),
  cwd: McpArgSchema.optional(),
  authType: McpAuthTypeSchema.default('none'),
  authConfig: McpAuthConfigSchema.default({}),
  headers: z.array(McpParsedHeaderSchema).max(64).optional(),
  env: z.array(McpParsedEnvSchema).max(64).optional(),
  bearerToken: z.string().max(16_384).optional(),
  disabled: z.boolean().optional(),
})
export type McpParsedCandidate = z.infer<typeof McpParsedCandidateSchema>

export const McpParseResponseSchema = looseObject({
  servers: z.array(McpParsedCandidateSchema),
  warnings: z.array(z.string().max(500)).default([]),
})
export type McpParseResponse = z.infer<typeof McpParseResponseSchema>

export const McpAgentBindingSchema = looseObject({
  serverId: Id,
  agentId: Id,
  enabled: z.boolean(),
  allowedTools: z.array(z.string().min(1).max(200)).max(500).nullable(),
  createdAt: EpochMs,
  updatedAt: EpochMs,
})
export type McpAgentBinding = z.infer<typeof McpAgentBindingSchema>

export const McpAgentBindingPutSchema = looseObject({
  enabled: z.boolean().default(true),
  allowedTools: z.array(z.string().min(1).max(200)).max(500).nullable().optional(),
})
export type McpAgentBindingPut = z.infer<typeof McpAgentBindingPutSchema>

export const EffectiveMcpMountSchema = looseObject({
  serverId: Id,
  slug: McpServerSlugSchema,
  name: z.string().min(1).max(200),
  transport: McpTransportSchema,
  url: McpUrlSchema.optional(),
  command: McpCommandSchema.optional(),
  args: z.array(McpArgSchema).max(64).optional(),
  cwd: McpArgSchema.optional(),
  env: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  allowedTools: z.array(z.string().min(1).max(200)).nullable().optional(),
  toolCallTimeoutMs: z.number().int().min(1_000).max(600_000).optional(),
})
export type EffectiveMcpMount = z.infer<typeof EffectiveMcpMountSchema>

// ── Node RPC Schemas (`node.mcp.test`, `node.mcp.sync`) ───────────────────────────────────────────────────────────

export const NodeMcpTestParamsSchema = looseObject({
  serverId: Id.optional(),
  transport: z.literal('stdio'),
  command: McpCommandSchema,
  args: z.array(McpArgSchema).max(64).default([]),
  env: z.record(z.string(), z.string()).optional(),
  cwd: McpArgSchema.optional(),
  timeoutMs: z.number().int().min(500).max(120_000).optional(),
})
export type NodeMcpTestParams = z.infer<typeof NodeMcpTestParamsSchema>

export const NodeMcpTestResultSchema = looseObject({
  ok: z.boolean(),
  latencyMs: z.number().int().min(0),
  serverInfo: McpServerInfoSchema.optional(),
  protocolVersion: z.string().max(100).optional(),
  instructions: z.string().max(100_000).optional(),
  tools: z.array(McpCachedToolSchema).optional(),
  error: z.string().max(4_000).optional(),
})
export type NodeMcpTestResult = z.infer<typeof NodeMcpTestResultSchema>

export const NodeMcpSyncParamsSchema = looseObject({
  agents: z.record(Id, z.array(EffectiveMcpMountSchema).max(100)),
  revision: z.string().min(1).max(128),
})
export type NodeMcpSyncParams = z.infer<typeof NodeMcpSyncParamsSchema>

export const NodeMcpSyncResultSchema = looseObject({
  applied: z.boolean(),
  agentCount: z.number().int().min(0).optional(),
  revision: z.string().min(1).max(128).optional(),
})
export type NodeMcpSyncResult = z.infer<typeof NodeMcpSyncResultSchema>
