/**
 * Pure-TS MCP API client, validation helpers, credential draft builders, catalog presets, and Super Agent
 * eligibility filters. Zero React, zero `zod` (keeps `zod` out of the main Vite bundle).
 */
import type {
  McpAgentBinding,
  McpAgentBindingPut,
  McpAuthConfig,
  McpAuthStatus,
  McpAuthType,
  McpEligibleAgent,
  McpOAuthMode,
  McpParseResponse,
  McpParsedCandidate,
  McpSecretRowInput,
  McpServerCreate,
  McpServerCredentialsInput,
  McpServerPatch,
  McpServerSummary,
  McpServerView,
  McpTransport,
} from '../../data/types'
import type { McpEligibilityOpts, McpEligibleAgentLike, SlugValidationResult } from './protocol'
import { hubClient, type HubClient } from './index'

// ── Super Agent Eligibility (mirrors packages/protocol/src/mcp.ts) ────────────────────────────────────────────────

export const BUILTIN_MONITOR_AGENT_ID = 'ag_monitor'
export const BUILTIN_REPORTER_AGENT_ID = 'ag_reporter'
export const BUILTIN_MONITOR_BOT_NAME = '信息源Bot'
export const BUILTIN_REPORTER_BOT_NAME = '简报Bot'
const BUILTIN_WORKER_NAMES = new Set(['信息源bot', '简报bot', '监控员', '报告员'])

export function isMcpEligibleBot(
  agent: McpEligibleAgentLike | null | undefined,
  opts?: McpEligibilityOpts | string | null,
): boolean {
  if (!agent) return false
  const resolvedOpts: McpEligibilityOpts =
    typeof opts === 'string' ? { monitorId: opts } : (opts ?? {})
  const id = agent.id?.trim() ?? ''
  const kind = agent.kind?.trim() ?? ''
  const name = agent.name?.trim() ?? ''
  if (kind === 'super') return true
  if (kind !== 'server-bot') return false
  if (id === BUILTIN_MONITOR_AGENT_ID || id === BUILTIN_REPORTER_AGENT_ID) return false
  const monitorId = resolvedOpts.monitorId?.trim() ?? ''
  const reporterId = resolvedOpts.reporterId?.trim() ?? ''
  if (monitorId.length > 0 && id === monitorId) return false
  if (reporterId.length > 0 && id === reporterId) return false
  if (BUILTIN_WORKER_NAMES.has(name.toLowerCase()) || BUILTIN_WORKER_NAMES.has(id.toLowerCase())) return false
  return true
}

export interface HubBotEntry {
  agent: {
    id: string
    kind: string
    name?: string
    role?: string
    projectId?: string
    deviceId: string | null
    deviceName?: string
    deviceOnline?: boolean
  }
  sessionId?: string
  projectId?: string
}

function isProjectBotRow(a: Pick<McpEligibleAgent, 'projectId' | 'role'>): boolean {
  if (a.projectId && a.projectId.trim().length > 0) return true
  const role = a.role?.trim() ?? ''
  return role === 'project-bot' || role === '项目管家'
}

export function filterEligibleMcpBots(
  bots: readonly HubBotEntry[],
  monitorAgentId?: string | null,
): McpEligibleAgent[] {
  const out: McpEligibleAgent[] = []
  const seen = new Set<string>()
  for (const row of bots) {
    if (!row || !row.agent) continue
    const a = row.agent
    const rawId = a.id?.trim() ?? ''
    if (!rawId) continue
    const projectId = (row.projectId ?? a.projectId)?.trim() ?? ''
    if (!isMcpEligibleBot({ ...a, id: rawId, projectId }, { monitorId: monitorAgentId ?? undefined })) continue
    if (seen.has(rawId)) continue
    seen.add(rawId)
    const deviceId = a.deviceId ?? null
    const uiId = deviceId ? `${deviceId}:${rawId}` : rawId
    out.push({
      id: rawId,
      uiId,
      name: a.name?.trim() || (a.kind === 'super' ? 'Anywhere' : rawId),
      kind: a.kind === 'super' ? 'super' : 'server-bot',
      deviceId,
      ...(a.deviceName ? { deviceName: a.deviceName } : {}),
      online: a.deviceOnline !== false,
      ...(a.role ? { role: a.role } : {}),
      ...(projectId ? { projectId } : {}),
      ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    })
  }
  // Super agent (chief) first, then user bots, then project bots (alphabetical within each group)
  const rank = (x: McpEligibleAgent): number => (x.kind === 'super' ? 0 : isProjectBotRow(x) ? 2 : 1)
  out.sort((a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    if (ra !== rb) return ra - rb
    return a.name.localeCompare(b.name)
  })
  return out
}

// ── Slug, URL, Header, Env & Tool-Name Helpers (mirrors packages/protocol/src/mcp.ts) ─────────────────────────────

export const RESERVED_MCP_SERVER_SLUGS: ReadonlySet<string> = new Set(['anywhere'])
export const MCP_SERVER_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/
export const MCP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/
export const MCP_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

export function validateMcpSlug(slug: string): SlugValidationResult {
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

export function slugifyMcpName(name: string, takenSlugs?: ReadonlySet<string>): string {
  let base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 32)
  if (!base || !/^[a-z0-9]/.test(base)) base = `mcp-${base}`.replace(/-+$/, '') || 'mcp-server'
  base = base.slice(0, 32)
  if (RESERVED_MCP_SERVER_SLUGS.has(base.toLowerCase())) base = 'mcp-server'
  if (!takenSlugs || !takenSlugs.has(base.toLowerCase())) return base
  for (let i = 2; i < 1000; i++) {
    const suffix = `-${i}`
    const cand = `${base.slice(0, 32 - suffix.length)}${suffix}`
    if (!RESERVED_MCP_SERVER_SLUGS.has(cand.toLowerCase()) && !takenSlugs.has(cand.toLowerCase())) return cand
  }
  return `${base.slice(0, 24)}-${Date.now().toString(36).slice(-6)}`
}

interface UrlParts {
  protocol: 'http:' | 'https:'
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
  if (!rawAuthority || rawAuthority.includes('@')) return null
  try {
    const u = new URL(raw)
    const proto = u.protocol.toLowerCase()
    if (proto !== 'http:' && proto !== 'https:') return null
    if (!u.hostname) return null
    if (u.username !== '' || u.password !== '') return null
    return { protocol: proto, hostname: u.hostname.toLowerCase(), port: u.port }
  } catch {
    return null
  }
}

export function isValidMcpHttpUrl(url: string): boolean {
  return parseHttpUrlParts(url.trim()) !== null
}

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

export interface McpDestinationLike {
  transport: McpTransport
  url?: string | null
  command?: string | null
}

/**
 * Mirrors server-side destination change semantics (`credentials.ts:139-146`):
 * returns `true` when transport changed, stdio command changed, or remote URL origin changed.
 */
export function hasMcpDestinationChanged(prev: McpDestinationLike, next: McpDestinationLike): boolean {
  if (prev.transport !== next.transport) return true
  if (next.transport === 'stdio') {
    return (prev.command?.trim() ?? '') !== (next.command?.trim() ?? '')
  }
  const prevUrl = prev.url?.trim() ?? ''
  const nextUrl = next.url?.trim() ?? ''
  if (!prevUrl && !nextUrl) return false
  if (!prevUrl || !nextUrl) return true
  try {
    return normalizeMcpUrlOrigin(prevUrl) !== normalizeMcpUrlOrigin(nextUrl)
  } catch {
    return prevUrl !== nextUrl
  }
}

// Pure-TS FIPS 180-4 SHA-256 matching `packages/protocol/src/mcp.ts`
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
    if (c < 0x80) out.push(c)
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f))
    else if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
      if (d >= 0xdc00 && d <= 0xdfff) {
        const cp = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00)
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
        i++
      } else out.push(0xef, 0xbf, 0xbd)
    } else if (c >= 0xdc00 && c <= 0xdfff) out.push(0xef, 0xbf, 0xbd)
    else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
  }
  return out
}

function sha256Hex(input: string): string {
  const bytes = utf8Bytes(input)
  const bitLen = bytes.length * 8
  bytes.push(0x80)
  while (bytes.length % 64 !== 56) bytes.push(0)
  const hi = Math.floor(bitLen / 0x100000000)
  const lo = bitLen >>> 0
  bytes.push((hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff)
  bytes.push((lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff)
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19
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
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, '0')).join('')
}

export function publicMcpToolName(slug: string, rawName: string): string {
  const joined = `mcp__${slug}__${rawName}`
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (normalized === joined && normalized.length <= 64) return normalized
  const hash12 = sha256Hex(`${slug}\0${rawName}`).slice(0, 12)
  return `${normalized.slice(0, 51)}_${hash12}`
}

// ── Credential Draft Builder (masked `keep: true` semantics) ───────────────────────────────────────────────────────

export interface McpSecretDraftRow {
  id: string
  key: string
  value: string
  configured: boolean
  dirty?: boolean
}

export interface BuildMcpCredentialsInput {
  isEdit: boolean
  destinationChanged: boolean
  transport: McpTransport
  authType: McpAuthType
  apiKey?: { value: string; keep: boolean }
  bearerToken?: { value: string; keep: boolean }
  oauthClientSecret?: { value: string; keep: boolean }
  headers?: readonly McpSecretDraftRow[]
  env?: readonly McpSecretDraftRow[]
}

export function buildMcpPatchCredentials(input: BuildMcpCredentialsInput): McpServerCredentialsInput | undefined {
  const canKeep = input.isEdit && !input.destinationChanged
  const out: McpServerCredentialsInput = {}
  let hasAny = false

  const single = (s?: { value: string; keep: boolean }) => {
    if (!s) return undefined
    if (s.value.length > 0) return { value: s.value }
    if (canKeep && s.keep) return { keep: true }
    return undefined
  }

  if (input.transport !== 'stdio') {
    if (input.authType === 'api_key') {
      const apiKey = single(input.apiKey)
      if (apiKey) { out.apiKey = apiKey; hasAny = true }
    } else if (input.authType === 'bearer') {
      const bearerToken = single(input.bearerToken)
      if (bearerToken) { out.bearerToken = bearerToken; hasAny = true }
    } else if (input.authType === 'headers' && input.headers) {
      const rows = input.headers
        .filter((r) => r.key.trim().length > 0)
        .flatMap((r): McpSecretRowInput[] => {
          const key = r.key.trim()
          if (r.value.length > 0) return [{ key, value: r.value }]
          if (canKeep && r.configured && !r.dirty) return [{ key, keep: true }]
          return []
        })
      if (rows.length > 0 || input.isEdit) {
        out.headers = rows
        hasAny = true
      }
    } else if (input.authType === 'oauth2') {
      const clientSecret = single(input.oauthClientSecret)
      if (clientSecret) { out.oauthClientSecret = clientSecret; hasAny = true }
    }
  } else if (input.env) {
    const rows = input.env
      .filter((r) => r.key.trim().length > 0)
      .flatMap((r): McpSecretRowInput[] => {
        const key = r.key.trim()
        if (r.dirty) return [{ key, value: r.value }]
        if (r.value.length > 0) return [{ key, value: r.value }]
        if (canKeep && r.configured) return [{ key, keep: true }]
        return []
      })
    if (rows.length > 0 || input.isEdit) {
      out.env = rows
      hasAny = true
    }
  }

  return hasAny ? out : undefined
}

export function countLostKeptSecretsOnDestinationChange(input: {
  headers?: readonly McpSecretDraftRow[]
  env?: readonly McpSecretDraftRow[]
  apiKeyKeep?: boolean
  apiKeyValue?: string
  bearerKeep?: boolean
  bearerValue?: string
  oauthSecretKeep?: boolean
  oauthSecretValue?: string
  authType: McpAuthType
  transport: McpTransport
}): number {
  let count = 0
  if (input.transport === 'stdio') {
    for (const r of input.env ?? []) {
      if (r.configured && !r.dirty && r.value.length === 0) count++
    }
    return count
  }
  if (input.authType === 'api_key' && input.apiKeyKeep && !(input.apiKeyValue ?? '').length) count++
  if (input.authType === 'bearer' && input.bearerKeep && !(input.bearerValue ?? '').length) count++
  if (input.authType === 'oauth2' && input.oauthSecretKeep && !(input.oauthSecretValue ?? '').length) count++
  if (input.authType === 'headers') {
    for (const r of input.headers ?? []) {
      if (r.configured && !r.dirty && r.value.length === 0) count++
    }
  }
  return count
}

// ── UI Pure Helpers ───────────────────────────────────────────────────────────────────────────────────────────────

export function mcpAuthNeedsSignIn(server: Pick<McpServerView, 'authType' | 'authStatus' | 'enabled'>): boolean {
  if (!server.enabled || server.authType !== 'oauth2') return false
  return (
    server.authStatus === 'unconfigured' ||
    server.authStatus === 'signed_out' ||
    server.authStatus === 'expired' ||
    server.authStatus === 'needs_reauth' ||
    server.authStatus === 'error'
  )
}

export function toggleAllowedTool(
  currentAllowedTools: readonly string[] | null,
  allToolNames: readonly string[],
  toolName: string,
): string[] | null {
  if (allToolNames.length === 0) return currentAllowedTools ? [...currentAllowedTools] : null
  const currentSet =
    currentAllowedTools === null ? new Set(allToolNames) : new Set(currentAllowedTools)
  if (currentSet.has(toolName)) currentSet.delete(toolName)
  else currentSet.add(toolName)
  // If every discovered tool is selected, collapse back to `null` ("all tools allowed")
  const allSelected = allToolNames.every((name) => currentSet.has(name))
  if (allSelected) return null
  return allToolNames.filter((name) => currentSet.has(name))
}

export function toggleBotDraftServer(selectedIds: readonly string[], serverId: string): string[] {
  return selectedIds.includes(serverId)
    ? selectedIds.filter((id) => id !== serverId)
    : [...selectedIds, serverId]
}

// ── Catalog Presets ───────────────────────────────────────────────────────────────────────────────────────────────

export type McpCatalogCategory =
  | 'productivity'
  | 'communication'
  | 'design'
  | 'coding'
  | 'monitoring'
  | 'business'
  | 'research'

export const MCP_CATALOG_CATEGORIES: readonly McpCatalogCategory[] = [
  'productivity',
  'communication',
  'design',
  'coding',
  'monitoring',
  'business',
  'research',
]

export interface McpCatalogVariable {
  key: string
  labelKey: string
  defaultValue: string
  choices?: readonly { name: string; place: string; value: string }[]
  placeholder?: string
  hintKey?: string
}

export interface McpCatalogPreset {
  id: string
  slug: string
  name: string
  category: McpCatalogCategory
  descKey: string
  transport: McpTransport
  url?: string
  command?: string
  args?: readonly string[]
  authType: McpAuthType
  authConfig?: McpAuthConfig
  /** Prefilled custom header prompt (e.g. GitHub Copilot MCP Bearer token). */
  headers?: readonly { key: string; prefix?: string }[]
  /** Required stdio environment variable keys that trigger guided config before creating. */
  envKeys?: readonly string[]
  /** Extra search aliases (Chinese/English terms, product names like Jira/Confluence/Twitter). */
  keywords?: readonly string[]
  variable?: McpCatalogVariable
}

export const MCP_CATALOG: readonly McpCatalogPreset[] = [
  // ── 1. Productivity (效率) ──────────────────────────────────────────────────────────────────────
  {
    id: 'obsidian',
    slug: 'obsidian',
    name: 'Obsidian',
    category: 'productivity',
    descKey: 'mcp.cat.obsidian',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'obsidian-mcp', '{vaultPath}'],
    authType: 'none',
    keywords: ['notes', 'vault', 'markdown', '笔记', '知识库'],
    variable: {
      key: 'vaultPath',
      labelKey: 'mcp.cat.var.obsidianVault',
      defaultValue: '.',
      placeholder: '/Users/you/Documents/ObsidianVault',
      hintKey: 'mcp.cat.var.obsidianHint',
    },
  },
  {
    id: 'google-drive',
    slug: 'google-drive',
    name: 'Google Drive',
    category: 'productivity',
    descKey: 'mcp.cat.googleDrive',
    transport: 'streamable-http',
    url: 'https://drivemcp.googleapis.com/mcp/v1',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['google', 'drive', 'docs', 'files', '云盘', '文件'],
  },
  {
    id: 'google-calendar',
    slug: 'google-calendar',
    name: 'Google Calendar',
    category: 'productivity',
    descKey: 'mcp.cat.googleCalendar',
    transport: 'streamable-http',
    url: 'https://calendarmcp.googleapis.com/mcp/v1',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['google', 'calendar', 'schedule', 'events', '日历', '日程'],
  },
  {
    id: 'notion',
    slug: 'notion',
    name: 'Notion',
    category: 'productivity',
    descKey: 'mcp.cat.notion',
    transport: 'streamable-http',
    url: 'https://mcp.notion.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['wiki', 'pages', 'database', '笔记', '文档'],
  },
  {
    id: 'atlassian',
    slug: 'atlassian',
    name: 'Atlassian',
    category: 'productivity',
    descKey: 'mcp.cat.atlassian',
    transport: 'streamable-http',
    url: 'https://mcp.atlassian.com/v2/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['jira', 'confluence', 'issues', 'wiki', '工单', '文档'],
  },
  {
    id: 'google-workspace',
    slug: 'google-workspace',
    name: 'Google Workspace',
    category: 'productivity',
    descKey: 'mcp.cat.googleWorkspace',
    transport: 'streamable-http',
    url: 'https://workspacemcp.googleapis.com/mcp/v1',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['google', 'docs', 'sheets', 'slides', '表格', '文档', '幻灯片'],
  },
  {
    id: 'linear',
    slug: 'linear',
    name: 'Linear',
    category: 'productivity',
    descKey: 'mcp.cat.linear',
    transport: 'streamable-http',
    url: 'https://mcp.linear.app/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['issues', 'tasks', 'project', '需求', '任务', '项目'],
  },
  {
    id: 'asana',
    slug: 'asana',
    name: 'Asana',
    category: 'productivity',
    descKey: 'mcp.cat.asana',
    transport: 'streamable-http',
    url: 'https://mcp.asana.com/v2/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['tasks', 'projects', 'workflow', '任务', '项目'],
  },
  {
    id: 'clickup',
    slug: 'clickup',
    name: 'ClickUp',
    category: 'productivity',
    descKey: 'mcp.cat.clickup',
    transport: 'streamable-http',
    url: 'https://mcp.clickup.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['tasks', 'lists', 'docs', '任务', '列表'],
  },
  {
    id: 'airtable',
    slug: 'airtable',
    name: 'Airtable',
    category: 'productivity',
    descKey: 'mcp.cat.airtable',
    transport: 'streamable-http',
    url: 'https://mcp.airtable.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['tables', 'bases', 'spreadsheet', '多维表', '表格'],
  },
  {
    id: 'monday',
    slug: 'monday',
    name: 'monday.com',
    category: 'productivity',
    descKey: 'mcp.cat.monday',
    transport: 'streamable-http',
    url: 'https://mcp.monday.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['boards', 'projects', 'sprints', '看板', '项目'],
  },
  {
    id: 'todoist',
    slug: 'todoist',
    name: 'Todoist',
    category: 'productivity',
    descKey: 'mcp.cat.todoist',
    transport: 'streamable-http',
    url: 'https://ai.todoist.net/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['todo', 'tasks', 'checklist', '待办'],
  },
  {
    id: 'coda',
    slug: 'coda',
    name: 'Coda',
    category: 'productivity',
    descKey: 'mcp.cat.coda',
    transport: 'streamable-http',
    url: 'https://coda.io/apis/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['docs', 'tables', 'wiki', '文档'],
  },
  {
    id: 'box',
    slug: 'box',
    name: 'Box',
    category: 'productivity',
    descKey: 'mcp.cat.box',
    transport: 'streamable-http',
    url: 'https://mcp.box.com',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['files', 'storage', 'cloud', '网盘', '文件'],
  },
  {
    id: 'zapier',
    slug: 'zapier',
    name: 'Zapier',
    category: 'productivity',
    descKey: 'mcp.cat.zapier',
    transport: 'streamable-http',
    url: 'https://mcp.zapier.com/api/v1/connect',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['automation', 'workflow', 'apps', '自动化', '工作流'],
  },
  {
    id: 'composio',
    slug: 'composio',
    name: 'Composio',
    category: 'productivity',
    descKey: 'mcp.cat.composio',
    transport: 'streamable-http',
    url: 'https://connect.composio.dev/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['gateway', 'x', 'twitter', 'sheets', 'dropbox', 'trello', 'reddit', '聚合', '扩展'],
  },

  // ── 2. Communication (通信) ─────────────────────────────────────────────────────────────────────
  {
    id: 'gmail',
    slug: 'gmail',
    name: 'Gmail',
    category: 'communication',
    descKey: 'mcp.cat.gmail',
    transport: 'streamable-http',
    url: 'https://gmailmcp.googleapis.com/mcp/v1',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['google', 'email', 'mail', '邮件', '邮箱'],
  },
  {
    id: 'outlook',
    slug: 'outlook',
    name: 'Outlook / M365',
    category: 'communication',
    descKey: 'mcp.cat.outlook',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@softeria/ms-365-mcp-server'],
    authType: 'none',
    keywords: ['microsoft', 'email', 'calendar', 'onedrive', '邮箱', '微软'],
  },
  {
    id: 'slack',
    slug: 'slack',
    name: 'Slack',
    category: 'communication',
    descKey: 'mcp.cat.slack',
    transport: 'streamable-http',
    url: 'https://mcp.slack.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['chat', 'channels', 'messages', '团队沟通', '消息'],
  },
  {
    id: 'teams',
    slug: 'teams',
    name: 'Teams',
    category: 'communication',
    descKey: 'mcp.cat.teams',
    transport: 'streamable-http',
    url: 'https://agent365.svc.cloud.microsoft/agents/servers/mcp_TeamsServer',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['microsoft', 'chat', 'meetings', '微软', '会议', '消息'],
  },
  {
    id: 'feishu',
    slug: 'feishu',
    name: '飞书 / Lark',
    category: 'communication',
    descKey: 'mcp.cat.feishu',
    transport: 'streamable-http',
    url: 'https://{site}/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['feishu', 'lark', 'bytedance', '飞书', '文档', '消息', '群聊'],
    variable: {
      key: 'site',
      labelKey: 'mcp.cat.var.feishuSite',
      defaultValue: 'mcp.feishu.cn',
      choices: [
        { name: '飞书（国内）', place: 'China', value: 'mcp.feishu.cn' },
        { name: 'Lark（国际）', place: 'Global', value: 'api.getlark.ai' },
      ],
    },
  },
  {
    id: 'zoom',
    slug: 'zoom',
    name: 'Zoom',
    category: 'communication',
    descKey: 'mcp.cat.zoom',
    transport: 'streamable-http',
    url: 'https://{site}/mcp/zoom/streamable',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['meetings', 'video', 'transcripts', '视频会议', '录制'],
    variable: {
      key: 'site',
      labelKey: 'mcp.cat.var.zoomSite',
      defaultValue: 'mcp.zoom.us',
      choices: [
        { name: 'Global / US', place: 'United States', value: 'mcp.zoom.us' },
        { name: 'EU', place: 'Europe', value: 'mcp-eu.zoom.us' },
        { name: 'AU', place: 'Australia', value: 'mcp-au.zoom.us' },
        { name: 'CA', place: 'Canada', value: 'mcp-ca.zoom.us' },
        { name: 'IN', place: 'India', value: 'mcp-in.zoom.us' },
      ],
    },
  },
  {
    id: 'granola',
    slug: 'granola',
    name: 'Granola',
    category: 'communication',
    descKey: 'mcp.cat.granola',
    transport: 'streamable-http',
    url: 'https://mcp.granola.ai/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['meeting', 'notes', 'transcripts', '会议纪要', '转写'],
  },
  {
    id: 'intercom',
    slug: 'intercom',
    name: 'Intercom',
    category: 'communication',
    descKey: 'mcp.cat.intercom',
    transport: 'streamable-http',
    url: 'https://mcp.{site}/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['support', 'conversations', 'contacts', '客服', '对话'],
    variable: {
      key: 'site',
      labelKey: 'mcp.cat.var.intercomSite',
      defaultValue: 'intercom.com',
      choices: [
        { name: 'US', place: 'United States', value: 'intercom.com' },
        { name: 'EU', place: 'Europe', value: 'eu.intercom.com' },
      ],
    },
  },
  {
    id: 'calendly',
    slug: 'calendly',
    name: 'Calendly',
    category: 'communication',
    descKey: 'mcp.cat.calendly',
    transport: 'streamable-http',
    url: 'https://mcp.calendly.com',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['scheduling', 'booking', 'calendar', '预约', '日程'],
  },
  {
    id: 'discord',
    slug: 'discord',
    name: 'Discord',
    category: 'communication',
    descKey: 'mcp.cat.discord',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'discord-mcp-server'],
    authType: 'none',
    envKeys: ['DISCORD_TOKEN'],
    keywords: ['chat', 'community', 'bot', '社区', '频道'],
  },
  {
    id: 'telegram',
    slug: 'telegram',
    name: 'Telegram',
    category: 'communication',
    descKey: 'mcp.cat.telegram',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'telegram-mcp-server'],
    authType: 'none',
    envKeys: ['TELEGRAM_BOT_TOKEN'],
    keywords: ['chat', 'bot', 'messages', '电报', '消息'],
  },

  // ── 3. Design & Media (设计与媒体) ──────────────────────────────────────────────────────────────
  {
    id: 'figma',
    slug: 'figma',
    name: 'Figma',
    category: 'design',
    descKey: 'mcp.cat.figma',
    transport: 'streamable-http',
    url: 'https://mcp.figma.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['design', 'ui', 'prototype', 'components', '设计稿', '组件'],
  },
  {
    id: 'canva',
    slug: 'canva',
    name: 'Canva',
    category: 'design',
    descKey: 'mcp.cat.canva',
    transport: 'streamable-http',
    url: 'https://mcp.canva.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['design', 'poster', 'slides', 'brand', '海报', '可画', '设计'],
  },
  {
    id: 'miro',
    slug: 'miro',
    name: 'Miro',
    category: 'design',
    descKey: 'mcp.cat.miro',
    transport: 'streamable-http',
    url: 'https://mcp.miro.com',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['whiteboard', 'diagram', 'flowchart', '白板', '流程图'],
  },
  {
    id: 'gamma',
    slug: 'gamma',
    name: 'Gamma',
    category: 'design',
    descKey: 'mcp.cat.gamma',
    transport: 'streamable-http',
    url: 'https://mcp.gamma.app/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['slides', 'presentations', 'deck', '演示文稿', 'PPT'],
  },
  {
    id: 'webflow',
    slug: 'webflow',
    name: 'Webflow',
    category: 'design',
    descKey: 'mcp.cat.webflow',
    transport: 'streamable-http',
    url: 'https://mcp.webflow.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['website', 'cms', 'pages', '建站', '页面'],
  },

  // ── 4. Developer & Code (研发与代码) ────────────────────────────────────────────────────────────
  {
    id: 'github',
    slug: 'github',
    name: 'GitHub',
    category: 'coding',
    descKey: 'mcp.cat.github',
    transport: 'streamable-http',
    url: 'https://api.githubcopilot.com/mcp/',
    authType: 'bearer',
    keywords: ['git', 'repo', 'pr', 'issues', 'code', '代码', '仓库'],
  },
  {
    id: 'gitlab',
    slug: 'gitlab',
    name: 'GitLab',
    category: 'coding',
    descKey: 'mcp.cat.gitlab',
    transport: 'streamable-http',
    url: 'https://{host}/api/v4/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['git', 'mr', 'issues', 'ci', '代码', '合并请求'],
    variable: {
      key: 'host',
      labelKey: 'mcp.cat.var.gitlabHost',
      defaultValue: 'gitlab.com',
      placeholder: 'gitlab.example.com',
      hintKey: 'mcp.cat.var.gitlabHint',
    },
  },
  {
    id: 'vercel',
    slug: 'vercel',
    name: 'Vercel',
    category: 'coding',
    descKey: 'mcp.cat.vercel',
    transport: 'streamable-http',
    url: 'https://mcp.vercel.com',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['deploy', 'builds', 'logs', '部署', '构建'],
  },
  {
    id: 'cloudflare',
    slug: 'cloudflare',
    name: 'Cloudflare',
    category: 'coding',
    descKey: 'mcp.cat.cloudflare',
    transport: 'streamable-http',
    url: 'https://mcp.cloudflare.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['workers', 'dns', 'kv', 'r2', '边缘计算'],
  },
  {
    id: 'supabase',
    slug: 'supabase',
    name: 'Supabase',
    category: 'coding',
    descKey: 'mcp.cat.supabase',
    transport: 'streamable-http',
    url: 'https://mcp.supabase.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['postgres', 'database', 'sql', '数据库'],
  },
  {
    id: 'neon',
    slug: 'neon',
    name: 'Neon',
    category: 'coding',
    descKey: 'mcp.cat.neon',
    transport: 'streamable-http',
    url: 'https://mcp.neon.tech/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['postgres', 'sql', 'branches', '数据库'],
  },
  {
    id: 'netlify',
    slug: 'netlify',
    name: 'Netlify',
    category: 'coding',
    descKey: 'mcp.cat.netlify',
    transport: 'streamable-http',
    url: 'https://mcp.netlify.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['deploy', 'sites', 'builds', '部署'],
  },
  {
    id: 'render',
    slug: 'render',
    name: 'Render',
    category: 'coding',
    descKey: 'mcp.cat.render',
    transport: 'streamable-http',
    url: 'https://mcp.render.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['deploy', 'cloud', 'services', '部署', '云服务'],
  },
  {
    id: 'context7',
    slug: 'context7',
    name: 'Context7',
    category: 'coding',
    descKey: 'mcp.cat.context7',
    transport: 'streamable-http',
    url: 'https://mcp.context7.com/mcp',
    authType: 'none',
    keywords: ['docs', 'libraries', 'sdk', '文档', '代码示例'],
  },
  {
    id: 'deepwiki',
    slug: 'deepwiki',
    name: 'DeepWiki',
    category: 'coding',
    descKey: 'mcp.cat.deepwiki',
    transport: 'streamable-http',
    url: 'https://mcp.deepwiki.com/mcp',
    authType: 'none',
    keywords: ['github', 'repo', 'wiki', '源码', '开源'],
  },
  {
    id: 'huggingface',
    slug: 'huggingface',
    name: 'Hugging Face',
    category: 'coding',
    descKey: 'mcp.cat.huggingface',
    transport: 'streamable-http',
    url: 'https://mcp.huggingface.co/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['ai', 'models', 'datasets', 'papers', '模型', '数据集', '论文'],
  },
  {
    id: 'playwright',
    slug: 'playwright',
    name: 'Playwright',
    category: 'coding',
    descKey: 'mcp.cat.playwright',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    authType: 'none',
    keywords: ['browser', 'automation', 'web', '浏览器', '自动化'],
  },

  // ── 5. Monitoring & Data (监控与数据) ───────────────────────────────────────────────────────────
  {
    id: 'sentry',
    slug: 'sentry',
    name: 'Sentry',
    category: 'monitoring',
    descKey: 'mcp.cat.sentry',
    transport: 'streamable-http',
    url: 'https://mcp.sentry.dev/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['errors', 'crashes', 'traces', '错误', '异常'],
  },
  {
    id: 'datadog',
    slug: 'datadog',
    name: 'Datadog',
    category: 'monitoring',
    descKey: 'mcp.cat.datadog',
    transport: 'streamable-http',
    url: 'https://mcp.{site}/v1/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['logs', 'metrics', 'apm', 'monitors', '日志', '告警'],
    variable: {
      key: 'site',
      labelKey: 'mcp.cat.var.datadogSite',
      defaultValue: 'datadoghq.com',
      choices: [
        { name: 'US1', place: 'US East', value: 'datadoghq.com' },
        { name: 'US3', place: 'US West', value: 'us3.datadoghq.com' },
        { name: 'US5', place: 'US Central', value: 'us5.datadoghq.com' },
        { name: 'EU', place: 'Europe', value: 'datadoghq.eu' },
        { name: 'AP1', place: 'Japan', value: 'ap1.datadoghq.com' },
        { name: 'AP2', place: 'Australia', value: 'ap2.datadoghq.com' },
        { name: 'UK1', place: 'United Kingdom', value: 'uk1.datadoghq.com' },
      ],
    },
  },
  {
    id: 'posthog',
    slug: 'posthog',
    name: 'PostHog',
    category: 'monitoring',
    descKey: 'mcp.cat.posthog',
    transport: 'streamable-http',
    url: 'https://mcp.posthog.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['analytics', 'flags', 'events', '埋点', '分析'],
  },
  {
    id: 'postgres',
    slug: 'postgres',
    name: 'PostgreSQL',
    category: 'monitoring',
    descKey: 'mcp.cat.postgres',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-postgres', '{dsn}'],
    authType: 'none',
    keywords: ['sql', 'database', 'pg', '数据库'],
    variable: {
      key: 'dsn',
      labelKey: 'mcp.cat.var.postgresDsn',
      defaultValue: 'postgresql://localhost:5432/postgres',
      placeholder: 'postgresql://user:pass@host:5432/dbname',
      hintKey: 'mcp.cat.var.postgresHint',
    },
  },
  {
    id: 'sqlite',
    slug: 'sqlite',
    name: 'SQLite',
    category: 'monitoring',
    descKey: 'mcp.cat.sqlite',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'mcp-server-sqlite', '--db-path', '{dbPath}'],
    authType: 'none',
    keywords: ['sql', 'database', 'local', '数据库'],
    variable: {
      key: 'dbPath',
      labelKey: 'mcp.cat.var.sqlitePath',
      defaultValue: './data.db',
      placeholder: '/path/to/database.db',
      hintKey: 'mcp.cat.var.sqliteHint',
    },
  },

  // ── 6. Business & Sales (商业与客户) ────────────────────────────────────────────────────────────
  {
    id: 'stripe',
    slug: 'stripe',
    name: 'Stripe',
    category: 'business',
    descKey: 'mcp.cat.stripe',
    transport: 'streamable-http',
    url: 'https://mcp.stripe.com',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['payments', 'billing', 'subscriptions', '支付', '订阅'],
  },
  {
    id: 'hubspot',
    slug: 'hubspot',
    name: 'HubSpot',
    category: 'business',
    descKey: 'mcp.cat.hubspot',
    transport: 'streamable-http',
    url: 'https://mcp.hubspot.com',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['crm', 'contacts', 'deals', 'sales', '客户', '销售'],
  },
  {
    id: 'salesforce',
    slug: 'salesforce',
    name: 'Salesforce',
    category: 'business',
    descKey: 'mcp.cat.salesforce',
    transport: 'streamable-http',
    url: 'https://mcp.salesforce.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['crm', 'leads', 'accounts', '客户', '商机'],
  },
  {
    id: 'zendesk',
    slug: 'zendesk',
    name: 'Zendesk',
    category: 'business',
    descKey: 'mcp.cat.zendesk',
    transport: 'streamable-http',
    url: 'https://mcp.zendesk.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['support', 'tickets', 'helpdesk', '工单', '客服'],
  },
  {
    id: 'paypal',
    slug: 'paypal',
    name: 'PayPal',
    category: 'business',
    descKey: 'mcp.cat.paypal',
    transport: 'streamable-http',
    url: 'https://mcp.paypal.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['payments', 'invoices', 'orders', '支付', '账单'],
  },
  {
    id: 'square',
    slug: 'square',
    name: 'Square',
    category: 'business',
    descKey: 'mcp.cat.square',
    transport: 'streamable-http',
    url: 'https://mcp.squareup.com/mcp',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['payments', 'pos', 'catalog', '收款', '零售'],
  },

  // ── 7. Research & Local Tools (搜索与本地工具) ──────────────────────────────────────────────────
  {
    id: 'exa',
    slug: 'exa',
    name: 'Exa',
    category: 'research',
    descKey: 'mcp.cat.exa',
    transport: 'streamable-http',
    url: 'https://mcp.exa.ai/mcp',
    authType: 'none',
    keywords: ['search', 'web', 'research', 'ai', '搜索', '联网'],
  },
  {
    id: 'healthvietnam',
    slug: 'healthvietnam',
    name: 'Health Vietnam',
    category: 'research',
    descKey: 'mcp.cat.healthvietnam',
    transport: 'streamable-http',
    url: 'https://healthvietnam.com/mcp',
    authType: 'none',
    keywords: ['health', 'medical', 'clinical', 'calculator', 'vietnam', 'who', '医疗', '健康'],
  },
  {
    id: 'tavily',
    slug: 'tavily',
    name: 'Tavily',
    category: 'research',
    descKey: 'mcp.cat.tavily',
    transport: 'streamable-http',
    url: 'https://mcp.tavily.com/mcp/',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['search', 'extract', 'crawl', 'research', '搜索', '抓取'],
  },
  {
    id: 'firecrawl',
    slug: 'firecrawl',
    name: 'Firecrawl',
    category: 'research',
    descKey: 'mcp.cat.firecrawl',
    transport: 'streamable-http',
    url: 'https://mcp.firecrawl.dev/v2/mcp-oauth',
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    keywords: ['scrape', 'crawl', 'web', '网页抓取', '爬虫'],
  },
  {
    id: 'filesystem',
    slug: 'filesystem',
    name: 'Filesystem',
    category: 'research',
    descKey: 'mcp.cat.filesystem',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '{path}'],
    authType: 'none',
    keywords: ['files', 'local', 'folder', '本地文件', '目录'],
    variable: {
      key: 'path',
      labelKey: 'mcp.cat.var.filesystemPath',
      defaultValue: '.',
      placeholder: '/Users/you/Projects',
      hintKey: 'mcp.cat.var.filesystemHint',
    },
  },
  {
    id: 'memory',
    slug: 'memory',
    name: 'Memory',
    category: 'research',
    descKey: 'mcp.cat.memory',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
    authType: 'none',
    keywords: ['knowledge', 'graph', 'memory', '记忆', '知识图谱'],
  },
  {
    id: 'sequential-thinking',
    slug: 'sequential-thinking',
    name: 'Sequential Thinking',
    category: 'research',
    descKey: 'mcp.cat.sequentialThinking',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    authType: 'none',
    keywords: ['reasoning', 'plan', 'thinking', '思维链', '推理'],
  },
]

export function mcpCatalogUrl(preset: Pick<McpCatalogPreset, 'url' | 'variable'>, varValue?: string): string {
  if (!preset.url) return ''
  if (!preset.variable) return preset.url
  const val = varValue?.trim() || preset.variable.defaultValue
  return preset.url.replace(`{${preset.variable.key}}`, val)
}

export function mcpCatalogArgs(preset: Pick<McpCatalogPreset, 'args' | 'variable'>, varValue?: string): string[] {
  const raw = preset.args ?? []
  if (!preset.variable) return [...raw]
  const val = varValue?.trim() || preset.variable.defaultValue
  const token = `{${preset.variable.key}}`
  return raw.map((arg) => (arg.includes(token) ? arg.replace(token, val) : arg))
}

export function findCatalogServer<T extends Pick<McpServerSummary, 'slug' | 'url' | 'command'>>(
  preset: McpCatalogPreset,
  servers: readonly T[],
): T | undefined {
  const bySlug = servers.find((s) => s.slug.toLowerCase() === preset.slug.toLowerCase())
  if (bySlug) return bySlug
  if (preset.url && !preset.variable) {
    const target = preset.url.replace(/\/+$/, '').toLowerCase()
    return servers.find((s) => s.url?.replace(/\/+$/, '').toLowerCase() === target)
  }
  return undefined
}

export function isCatalogEntryAdded(
  preset: McpCatalogPreset,
  servers: readonly Pick<McpServerSummary, 'slug' | 'url' | 'command'>[],
): boolean {
  return findCatalogServer(preset, servers) !== undefined
}

// ── REST API DTOs & Client Wrapper ────────────────────────────────────────────────────────────────────────────────

export interface McpTestConnectionResult {
  ok: boolean
  server: McpServerView
  latencyMs: number
  error?: string
}

export interface McpOAuthStartResult {
  flowId: string
  authorizationUrl: string
  redirectUri: string
  expiresAt: number
}

export interface McpOAuthWaitResult {
  flowId: string
  serverId: string
  status: 'pending' | 'completed' | 'failed' | 'expired'
  authStatus: McpAuthStatus
  error?: string
}

export interface McpOAuthFinishResult {
  ok: boolean
  serverId: string
  flowId: string
  authStatus: McpAuthStatus
  error?: string
}

export interface McpOAuthSignOutResult {
  ok: true
  serverId: string
  authStatus: 'signed_out'
}

export interface McpBotBindingRow extends McpAgentBinding {
  server: McpServerView
}

export interface McpOAuthPopupMessage {
  type: 'anywhereai:mcp-oauth'
  flowId: string | null
  serverId: string | null
  ok: boolean
  errorCode?: string
  errorMessage?: string
}

export interface McpServerDetailResponse {
  server: McpServerView
  bindings: McpAgentBinding[]
}

export interface McpApi {
  list(): Promise<McpServerSummary[]>
  get(id: string): Promise<McpServerDetailResponse>
  create(input: McpServerCreate): Promise<McpServerView>
  patch(id: string, input: McpServerPatch): Promise<McpServerView>
  remove(id: string): Promise<{ ok: boolean; deleted: boolean }>
  parse(input: string, name?: string): Promise<McpParseResponse>
  test(id: string, opts?: { deviceId?: string; timeoutMs?: number }): Promise<McpTestConnectionResult>
  startOAuth(id: string, opts?: { origin?: string; mode?: 'popup' | 'manual' }): Promise<McpOAuthStartResult>
  waitOAuth(id: string, flowId: string, timeoutMs?: number): Promise<McpOAuthWaitResult>
  finishOAuth(id: string, flowId: string, callbackUrl: string): Promise<McpOAuthFinishResult>
  signOutOAuth(id: string): Promise<McpOAuthSignOutResult>
  listBindingsForServer(serverId: string): Promise<McpAgentBinding[]>
  upsertBinding(serverId: string, agentId: string, body?: McpAgentBindingPut): Promise<McpAgentBinding>
  deleteBinding(serverId: string, agentId: string): Promise<{ ok: boolean; deleted: boolean }>
  listBindingsForAgent(agentId: string): Promise<McpBotBindingRow[]>
  upsertBotBinding(agentId: string, serverId: string, body?: McpAgentBindingPut): Promise<McpAgentBinding>
  deleteBotBinding(agentId: string, serverId: string): Promise<{ ok: boolean; deleted: boolean }>
  listEligibleAgents(monitorAgentId?: string | null): Promise<McpEligibleAgent[]>
}

const enc = (s: string) => encodeURIComponent(s)

function defaultBrowserOrigin(): string | undefined {
  if (typeof window === 'undefined' || !window.location) return undefined
  const o = window.location.origin
  return o && /^https?:\/\//i.test(o) ? o : undefined
}

export function createMcpApi(client: Pick<HubClient, 'get' | 'post' | 'put' | 'patch' | 'delete'>): McpApi {
  return {
    async list() {
      const r = await client.get<{ servers?: McpServerSummary[] }>('/api/v1/mcp-servers')
      return Array.isArray(r?.servers) ? r.servers : []
    },
    async get(id) {
      const r = await client.get<{ server: McpServerView; bindings?: McpAgentBinding[] }>(`/api/v1/mcp-servers/${enc(id)}`)
      return { server: r.server, bindings: Array.isArray(r.bindings) ? r.bindings : [] }
    },
    async create(input) {
      const r = await client.post<{ server: McpServerView }>('/api/v1/mcp-servers', input)
      return r.server
    },
    async patch(id, input) {
      const r = await client.patch<{ server: McpServerView }>(`/api/v1/mcp-servers/${enc(id)}`, input)
      return r.server
    },
    async remove(id) {
      return client.delete<{ ok: boolean; deleted: boolean }>(`/api/v1/mcp-servers/${enc(id)}`)
    },
    async parse(input, name) {
      const r = await client.post<{ servers?: McpParsedCandidate[]; warnings?: string[] }>('/api/v1/mcp-servers/parse', {
        input,
        ...(name?.trim() ? { name: name.trim() } : {}),
      })
      return {
        servers: Array.isArray(r?.servers) ? r.servers : [],
        warnings: Array.isArray(r?.warnings) ? r.warnings : [],
      }
    },
    async test(id, opts) {
      const reqTimeout = Math.max(35_000, (opts?.timeoutMs ?? 30_000) + 10_000)
      return client.post<McpTestConnectionResult>(
        `/api/v1/mcp-servers/${enc(id)}/test`,
        opts ?? {},
        { timeoutMs: reqTimeout },
      )
    },
    async startOAuth(id, opts) {
      const origin = opts?.origin ?? defaultBrowserOrigin()
      return client.post<McpOAuthStartResult>(`/api/v1/mcp-servers/${enc(id)}/oauth/start`, {
        ...(origin ? { origin } : {}),
        ...(opts?.mode ? { mode: opts.mode } : {}),
      })
    },
    async waitOAuth(id, flowId, timeoutMs = 10_000) {
      const clampedWait = Math.min(Math.max(Math.round(timeoutMs), 100), 25_000)
      return client.get<McpOAuthWaitResult>(`/api/v1/mcp-servers/${enc(id)}/oauth/wait`, {
        query: { flowId, timeoutMs: clampedWait },
        timeoutMs: Math.max(15_000, clampedWait + 5_000),
        retries: 0,
      })
    },
    async finishOAuth(id, flowId, callbackUrl) {
      return client.post<McpOAuthFinishResult>(`/api/v1/mcp-servers/${enc(id)}/oauth/finish`, {
        flowId,
        callbackUrl,
      })
    },
    async signOutOAuth(id) {
      return client.post<McpOAuthSignOutResult>(`/api/v1/mcp-servers/${enc(id)}/oauth/signout`, {})
    },
    async listBindingsForServer(serverId) {
      const r = await client.get<{ bindings?: McpAgentBinding[] }>(`/api/v1/mcp-servers/${enc(serverId)}/bindings`)
      return Array.isArray(r?.bindings) ? r.bindings : []
    },
    async upsertBinding(serverId, agentId, body = { enabled: true }) {
      const r = await client.put<{ binding: McpAgentBinding }>(
        `/api/v1/mcp-servers/${enc(serverId)}/bindings/${enc(agentId)}`,
        body,
      )
      return r.binding
    },
    async deleteBinding(serverId, agentId) {
      return client.delete<{ ok: boolean; deleted: boolean }>(
        `/api/v1/mcp-servers/${enc(serverId)}/bindings/${enc(agentId)}`,
      )
    },
    async listBindingsForAgent(agentId) {
      const r = await client.get<{ bindings?: McpBotBindingRow[] }>(`/api/v1/bots/${enc(agentId)}/mcp-servers`)
      return Array.isArray(r?.bindings) ? r.bindings : []
    },
    async upsertBotBinding(agentId, serverId, body = { enabled: true }) {
      const r = await client.put<{ binding: McpAgentBinding }>(
        `/api/v1/bots/${enc(agentId)}/mcp-servers/${enc(serverId)}`,
        body,
      )
      return r.binding
    },
    async deleteBotBinding(agentId, serverId) {
      return client.delete<{ ok: boolean; deleted: boolean }>(
        `/api/v1/bots/${enc(agentId)}/mcp-servers/${enc(serverId)}`,
      )
    },
    async listEligibleAgents(monitorAgentId) {
      const r = await client.get<{ bots?: HubBotEntry[] }>('/api/v1/bots')
      return filterEligibleMcpBots(Array.isArray(r?.bots) ? r.bots : [], monitorAgentId)
    },
  }
}

export const mcpApi = createMcpApi(hubClient)
export type { McpOAuthMode }
