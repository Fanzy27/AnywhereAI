/**
 * Multi-format MCP configuration paste/import parser (zero external parser deps).
 * Supports:
 * 1. Bare http(s) URL (infers `sse` if path ends with `/sse`, else `streamable-http`)
 * 2. Shell `command args` (with optional leading `KEY=VAL`, POSIX quoting, Windows quoted path support)
 * 3. `mcpServers` / `servers` / single-server / `"name": {...}` JSON & JSONC (comments + trailing commas)
 * 4. `claude mcp add` / `claude mcp add-json` (including `-t sse`, `-H`, `-e`, `-s`, `--`)
 * 5. `codex mcp add` (`--env`, `--url`, `--`)
 */
import {
  MCP_ENV_NAME_RE,
  MCP_HEADER_NAME_RE,
  MCP_SERVER_SLUG_RE,
  McpParsedCandidateSchema,
  McpUrlSchema,
  ProtocolError,
  RESERVED_MCP_SERVER_SLUGS,
  type McpAuthConfig,
  type McpAuthType,
  type McpParsedCandidate,
  type McpParseResponse,
  type McpTransport,
} from '@anywhereai/protocol'

export interface ParseMcpPasteOpts {
  name?: string | undefined
  platform?: NodeJS.Platform | undefined
  takenSlugs?: ReadonlySet<string> | undefined
}

interface ParsedCandidateDraft {
  name: string
  transport: McpTransport
  url?: string | undefined
  command?: string | undefined
  args: string[]
  cwd?: string | undefined
  authType: McpAuthType
  authConfig: McpAuthConfig
  headers?: Array<{ key: string; value: string }> | undefined
  env?: Array<{ key: string; value: string }> | undefined
  bearerToken?: string | undefined
  disabled?: boolean | undefined
}

const NAME_NOISE = new Set(['mcp', 'server', 'servers', 'api', 'www', 'app', 'com', 'io', 'dev', 'ai', 'net', 'org'])
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const HEADER_LINE_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+:/
const HEADER_WITH_SPACE_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+:\s/
const URL_LIKE_RE = /^https?:\/\/|^[a-z][a-z0-9+.-]*:\/\//i
const TEMPLATE_VAR_RE = /\$\{[^}]*\}|\{(env|file):[^}]*\}/
const JSON_ALLOWED_KEYS = new Set([
  'command',
  'args',
  'env',
  'url',
  'httpUrl',
  'serverUrl',
  'headers',
  'type',
  'transport',
  'enabled',
  'disabled',
  'timeout',
  'description',
  'cwd',
  'tools',
])

/** Strip `//` and `/* *\/` comments and trailing commas outside JSON string literals. */
export function stripJsonc(input: string): string {
  let out = ''
  let i = 0
  let inString = false
  let escaped = false
  const n = input.length

  while (i < n) {
    const ch = input[i]!
    const next = i + 1 < n ? input[i + 1] : ''
    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < n && input[i] !== '\n' && input[i] !== '\r') i++
      continue
    }
    if (ch === '/' && next === '*') {
      const end = input.indexOf('*/', i + 2)
      if (end < 0) {
        throw new ProtocolError('E_VALIDATION', 'unterminated block comment in pasted JSON')
      }
      i = end + 2
      continue
    }
    out += ch
    i++
  }

  // Second pass: remove trailing commas before `}` or `]` outside strings.
  let clean = ''
  inString = false
  escaped = false
  for (let j = 0; j < out.length; j++) {
    const ch = out[j]!
    if (inString) {
      clean += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      clean += ch
      continue
    }
    if (ch === ',') {
      let k = j + 1
      while (k < out.length && /\s/.test(out[k]!)) k++
      const after = out[k]
      if (after === '}' || after === ']') {
        continue
      }
    }
    clean += ch
  }
  return clean
}

function parseJsoncObject(raw: string): Record<string, unknown> {
  const stripped = stripJsonc(raw)
  let parsed: unknown
  try {
    parsed = JSON.parse(stripped)
  } catch {
    throw new ProtocolError('E_VALIDATION', 'invalid JSON/JSONC in pasted MCP configuration')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ProtocolError('E_VALIDATION', 'pasted MCP JSON must be an object')
  }
  return parsed as Record<string, unknown>
}

interface TokenizeResult {
  ok: boolean
  tokens: string[]
  divergesFromShell: boolean
  error?: string
}

function tokenizeCommand(template: string, backslash: 'escape' | 'literal'): TokenizeResult {
  const tokens: string[] = []
  let cur = ''
  let hasToken = false
  let quote: "'" | '"' | null = null
  let winToken = false
  let winQuote = false
  let divergesFromShell = false

  for (let i = 0; i < template.length; i++) {
    const ch = template[i]!
    const next = i + 1 < template.length ? template[i + 1]! : ''

    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        cur += ch
      }
      continue
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null
        winQuote = false
        continue
      }
      if (backslash === 'escape' && !winQuote && ch === '\\') {
        if (i + 1 >= template.length) {
          divergesFromShell = true
          cur += ch
        } else {
          if (!'$`"\\\n'.includes(next)) divergesFromShell = true
          if (next !== '\n') cur += next
          i++
        }
        continue
      }
      if (ch === '`' || (ch === '$' && (next === '(' || next === '{'))) {
        divergesFromShell = true
      }
      cur += ch
      continue
    }

    // Unquoted
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur)
        cur = ''
        hasToken = false
        winToken = false
      }
      continue
    }

    if (!hasToken) {
      const rest = template.slice(i)
      winToken = /^(?:[A-Za-z]:\\|[^=\s"']+=[A-Za-z]:\\)/.test(rest)
    }

    if (ch === "'") {
      quote = "'"
      hasToken = true
      continue
    }
    if (ch === '"') {
      quote = '"'
      winQuote = winToken || /^[A-Za-z]:\\/.test(template.slice(i + 1))
      hasToken = true
      continue
    }
    if (backslash === 'escape' && !winToken && ch === '\\') {
      if (i + 1 >= template.length || next === '\n' || next === '\r') {
        divergesFromShell = true
        cur += ch
      } else {
        cur += next
        hasToken = true
        i++
      }
      continue
    }
    if (';&|<>`'.includes(ch)) {
      divergesFromShell = true
    }
    if (ch === '#' && !hasToken) {
      divergesFromShell = true
    }
    if (ch === '$' && (next === '(' || next === '{' || next === "'" || next === '"')) {
      divergesFromShell = true
    }
    cur += ch
    hasToken = true
  }

  if (quote !== null) {
    return { ok: false, tokens: [], divergesFromShell, error: 'unclosed quote in command' }
  }
  if (hasToken) tokens.push(cur)
  return { ok: true, tokens, divergesFromShell }
}

function expandsVariable(line: string): boolean {
  let inSingle = false
  let inDouble = false
  let escaped = false
  let hasToken = false
  let winToken = false
  let winQuote = false

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (escaped) {
      escaped = false
      continue
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false
        winQuote = false
        continue
      }
      if (!winQuote && ch === '\\') {
        escaped = true
        continue
      }
      if (ch === '$' && i + 1 < line.length && /[A-Za-z0-9_?$*@#!-]/.test(line[i + 1]!)) {
        return true
      }
      continue
    }
    if (/\s/.test(ch)) {
      hasToken = false
      winToken = false
      continue
    }
    if (!hasToken) {
      winToken = /^(?:[A-Za-z]:\\|[^=\s"']+=[A-Za-z]:\\)/.test(line.slice(i))
    }
    if (!winToken && ch === '\\') {
      escaped = true
      hasToken = true
      continue
    }
    if (ch === "'") {
      inSingle = true
      hasToken = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      winQuote = winToken || /^[A-Za-z]:\\/.test(line.slice(i + 1))
      hasToken = true
      continue
    }
    if (ch === '$' && i + 1 < line.length && /[A-Za-z0-9_?$*@#!-]/.test(line[i + 1]!)) {
      return true
    }
    hasToken = true
  }
  return false
}

export function slugifyMcpName(raw: string, fallback = 'mcp-server'): string {
  let s = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '')
  if (s.length > 32) {
    s = s.slice(0, 32).replace(/[-_]+$/, '')
  }
  if (!s || !MCP_SERVER_SLUG_RE.test(s)) {
    s = fallback
  }
  if (RESERVED_MCP_SERVER_SLUGS.has(s.toLowerCase())) {
    s = 'anywhere-2'
  }
  return s
}

function allocateUniqueSlug(desired: string, used: Set<string>): string {
  const base = slugifyMcpName(desired)
  if (!used.has(base.toLowerCase()) && !RESERVED_MCP_SERVER_SLUGS.has(base.toLowerCase())) {
    used.add(base.toLowerCase())
    return base
  }
  for (let n = 2; n < 10_000; n++) {
    const suffix = `-${n}`
    const prefix = base.slice(0, Math.max(1, 32 - suffix.length)).replace(/[-_]+$/, '') || 's'
    const candidate = `${prefix}${suffix}`
    if (
      MCP_SERVER_SLUG_RE.test(candidate) &&
      !RESERVED_MCP_SERVER_SLUGS.has(candidate.toLowerCase()) &&
      !used.has(candidate.toLowerCase())
    ) {
      used.add(candidate.toLowerCase())
      return candidate
    }
  }
  throw new ProtocolError('E_VALIDATION', 'could not allocate unique MCP server slug')
}

function deriveNameFromUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    const hostParts = u.hostname
      .toLowerCase()
      .split('.')
      .filter((p) => p.length > 0 && !NAME_NOISE.has(p))
    const pathParts = u.pathname
      .split('/')
      .map((p) => p.replace(/^@/, '').trim())
      .filter((p) => p.length > 0 && !NAME_NOISE.has(p.toLowerCase()) && p.toLowerCase() !== 'sse')
    const combined = [...hostParts, ...pathParts.slice(0, 1)]
    if (combined.length > 0) return combined.join('-')
    return u.hostname
  } catch {
    return 'mcp-server'
  }
}

function deriveNameFromCommand(command: string, args: string[]): string {
  const cmdBase = command.split(/[\\/]/).pop() ?? command
  const candidates = [cmdBase, ...args.filter((a) => !a.startsWith('-'))]
  for (const c of candidates) {
    if (c === 'npx' || c === 'uvx' || c === 'node' || c === 'python' || c === 'python3' || c === 'deno' || c === 'bun') {
      continue
    }
    const cleaned = c
      .replace(/^@[^/]+\//, '')
      .replace(/@[^/]+$/, '')
      .replace(/\.(js|mjs|cjs|ts|py|exe)$/i, '')
    const parts = cleaned
      .split(/[^A-Za-z0-9]+/)
      .filter((p) => p.length > 0 && !NAME_NOISE.has(p.toLowerCase()))
    if (parts.length > 0) return parts.join('-')
    if (cleaned.length > 0) return cleaned
  }
  return cmdBase || 'mcp-server'
}

function inferUrlTransport(rawUrl: string, explicitType?: string): McpTransport {
  const t = explicitType?.trim().toLowerCase()
  if (t === 'sse') return 'sse'
  if (t === 'http' || t === 'streamable-http' || t === 'streamablehttp') return 'streamable-http'
  if (t !== undefined && t !== '') {
    throw new ProtocolError('E_VALIDATION', `unsupported remote MCP transport "${explicitType}"`)
  }
  try {
    const u = new URL(rawUrl)
    if (u.pathname.replace(/\/+$/, '').toLowerCase().endsWith('/sse')) return 'sse'
  } catch {
    // validated separately
  }
  return 'streamable-http'
}

function splitHeaderLine(line: string): { key: string; value: string } {
  const idx = line.indexOf(':')
  if (idx <= 0) {
    throw new ProtocolError('E_VALIDATION', `invalid header "${line}": expected "Key: Value"`)
  }
  const key = line.slice(0, idx).trim()
  const value = line.slice(idx + 1).trim()
  if (!MCP_HEADER_NAME_RE.test(key)) {
    throw new ProtocolError('E_VALIDATION', `invalid header name "${key}"`)
  }
  if (/[\r\n\0]/.test(value) || value.length === 0) {
    throw new ProtocolError('E_VALIDATION', `invalid header value for "${key}"`)
  }
  return { key, value }
}

function splitEnvAssignment(item: string): { key: string; value: string } {
  const idx = item.indexOf('=')
  if (idx <= 0) {
    throw new ProtocolError('E_VALIDATION', `invalid env assignment "${item}": expected KEY=VALUE`)
  }
  const key = item.slice(0, idx)
  const value = item.slice(idx + 1)
  if (!MCP_ENV_NAME_RE.test(key)) {
    throw new ProtocolError('E_VALIDATION', `invalid environment variable name "${key}"`)
  }
  if (value.includes('\0')) {
    throw new ProtocolError('E_VALIDATION', `invalid environment variable value for "${key}"`)
  }
  return { key, value }
}

function headersToAuthFields(headersList: Array<{ key: string; value: string }>): {
  authType: McpAuthType
  headers?: Array<{ key: string; value: string }>
  bearerToken?: string
} {
  if (headersList.length === 0) return { authType: 'none' }
  if (headersList.length === 1) {
    const only = headersList[0]!
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(only.value)
    if (only.key.toLowerCase() === 'authorization' && bearerMatch && bearerMatch[1]) {
      return { authType: 'bearer', bearerToken: bearerMatch[1].trim() }
    }
  }
  // Check case-insensitive duplicate headers
  const seen = new Set<string>()
  for (const h of headersList) {
    const lower = h.key.toLowerCase()
    if (seen.has(lower)) {
      throw new ProtocolError('E_VALIDATION', `duplicate header "${h.key}"`)
    }
    seen.add(lower)
  }
  return { authType: 'headers', headers: headersList }
}

function parseJsonEntry(
  configName: string,
  raw: unknown,
  warnings: string[],
): ParsedCandidateDraft | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`skipped invalid MCP entry "${configName || 'root'}"`)
    return null
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!JSON_ALLOWED_KEYS.has(key)) {
      warnings.push(`skipped MCP entry "${configName || 'root'}" due to unsupported key "${key}"`)
      return null
    }
  }

  const disabled = obj['disabled'] === true || obj['enabled'] === false
  const rawType = typeof obj['type'] === 'string'
    ? obj['type']
    : typeof obj['transport'] === 'string'
      ? obj['transport']
      : undefined
  const typeLower = rawType?.trim().toLowerCase()

  // Reject template substitution placeholders like ${TOKEN} or {env:TOKEN}
  const hasTemplateSubstitution = (s: string): boolean => TEMPLATE_VAR_RE.test(s) || s.startsWith('!')

  if (typeof obj['command'] === 'string') {
    if (typeLower !== undefined && typeLower !== 'stdio' && typeLower !== 'local') {
      warnings.push(`skipped MCP entry "${configName || 'root'}" due to unsupported stdio type "${rawType}"`)
      return null
    }
    const command = obj['command'].trim()
    if (!command || /[\r\n\0]/.test(command) || hasTemplateSubstitution(command)) {
      warnings.push(`skipped MCP entry "${configName || 'root'}" due to invalid command`)
      return null
    }
    const args: string[] = []
    if (obj['args'] !== undefined) {
      if (!Array.isArray(obj['args']) || obj['args'].some((a) => typeof a !== 'string' || a.includes('\0') || hasTemplateSubstitution(a))) {
        warnings.push(`skipped MCP entry "${configName || 'root'}" due to invalid args`)
        return null
      }
      args.push(...(obj['args'] as string[]))
    }
    const envList: Array<{ key: string; value: string }> = []
    if (obj['env'] !== undefined) {
      if (!obj['env'] || typeof obj['env'] !== 'object' || Array.isArray(obj['env'])) {
        warnings.push(`skipped MCP entry "${configName || 'root'}" due to invalid env`)
        return null
      }
      for (const [k, v] of Object.entries(obj['env'] as Record<string, unknown>)) {
        if (typeof v !== 'string' || !MCP_ENV_NAME_RE.test(k) || v.includes('\0') || hasTemplateSubstitution(v)) {
          warnings.push(`skipped MCP entry "${configName || 'root'}" due to invalid env entry "${k}"`)
          return null
        }
        envList.push({ key: k, value: v })
      }
    }
    const cwd = typeof obj['cwd'] === 'string' && !obj['cwd'].includes('\0') ? obj['cwd'] : undefined
    const displayName = configName.trim() || deriveNameFromCommand(command, args)
    return {
      name: displayName.slice(0, 200),
      transport: 'stdio',
      command,
      args,
      ...(cwd ? { cwd } : {}),
      authType: 'none',
      authConfig: {},
      ...(envList.length > 0 ? { env: envList } : {}),
      ...(disabled ? { disabled } : {}),
    }
  }

  const httpUrl = typeof obj['httpUrl'] === 'string' ? obj['httpUrl'].trim() : undefined
  const url = typeof obj['url'] === 'string'
    ? obj['url'].trim()
    : typeof obj['serverUrl'] === 'string'
      ? obj['serverUrl'].trim()
      : undefined
  const targetUrl = httpUrl ?? url
  if (targetUrl !== undefined) {
    if (hasTemplateSubstitution(targetUrl)) {
      warnings.push(`skipped MCP entry "${configName || 'root'}" due to template variable in URL`)
      return null
    }
    const urlCheck = McpUrlSchema.safeParse(targetUrl)
    if (!urlCheck.success) {
      warnings.push(`skipped MCP entry "${configName || 'root'}" due to invalid URL`)
      return null
    }
    let transport: McpTransport
    try {
      if (httpUrl && !typeLower) {
        transport = 'streamable-http'
      } else {
        transport = inferUrlTransport(targetUrl, rawType)
      }
    } catch {
      warnings.push(`skipped MCP entry "${configName || 'root'}" due to unsupported transport "${rawType}"`)
      return null
    }
    const headersList: Array<{ key: string; value: string }> = []
    if (obj['headers'] !== undefined) {
      if (!obj['headers'] || typeof obj['headers'] !== 'object' || Array.isArray(obj['headers'])) {
        warnings.push(`skipped MCP entry "${configName || 'root'}" due to invalid headers`)
        return null
      }
      for (const [k, v] of Object.entries(obj['headers'] as Record<string, unknown>)) {
        if (
          typeof v !== 'string' ||
          !MCP_HEADER_NAME_RE.test(k) ||
          /[\r\n\0]/.test(v) ||
          v.length === 0 ||
          hasTemplateSubstitution(v)
        ) {
          warnings.push(`skipped MCP entry "${configName || 'root'}" due to invalid header "${k}"`)
          return null
        }
        headersList.push({ key: k, value: v })
      }
    }
    const authFields = headersToAuthFields(headersList)
    const displayName = configName.trim() || deriveNameFromUrl(targetUrl)
    const authConfig: McpAuthConfig = {}
    return {
      name: displayName.slice(0, 200),
      transport,
      url: targetUrl,
      args: [],
      authType: authFields.authType,
      authConfig,
      ...(authFields.headers ? { headers: authFields.headers } : {}),
      ...(authFields.bearerToken ? { bearerToken: authFields.bearerToken } : {}),
      ...(disabled ? { disabled } : {}),
    }
  }

  return null
}

function isHeaderCandidate(tok: string): boolean {
  return HEADER_LINE_RE.test(tok) && !URL_LIKE_RE.test(tok)
}

function countRemainingAfter(
  tokens: string[],
  startIdx: number,
  memo: Map<number, number> = new Map(),
): number {
  const cached = memo.get(startIdx)
  if (cached !== undefined) return cached

  let count = 0
  for (let j = startIdx; j < tokens.length; j++) {
    const t = tokens[j]!
    if (t === '--') {
      count += tokens.length - (j + 1)
      break
    }
    const eqIdx = t.indexOf('=')
    const flag = eqIdx >= 0 ? t.slice(0, eqIdx) : t
    if (flag === '-t' || flag === '--transport' || flag === '-s' || flag === '--scope') {
      if (eqIdx < 0) j++
      continue
    }
    if (flag === '-e' || flag === '--env') {
      if (eqIdx < 0) {
        if (j + 1 < tokens.length) j++
        while (j + 1 < tokens.length && ENV_ASSIGN_RE.test(tokens[j + 1]!)) j++
      }
      continue
    }
    if (flag === '-H' || flag === '--header') {
      if (eqIdx < 0 && j + 1 < tokens.length) {
        j++
        while (
          j + 1 < tokens.length &&
          isHeaderCandidate(tokens[j + 1]!) &&
          (HEADER_WITH_SPACE_RE.test(tokens[j + 1]!) || countRemainingAfter(tokens, j + 2, memo) >= 2)
        ) {
          j++
        }
      }
      continue
    }
    if (t.startsWith('-')) continue
    count++
  }
  memo.set(startIdx, count)
  return count
}

function parseClaudeAdd(tokens: string[], warnings: string[]): ParsedCandidateDraft[] {
  // tokens starts with ['claude', 'mcp', 'add', ...]
  let transportFlag: string | undefined
  const envList: Array<{ key: string; value: string }> = []
  const headerList: Array<{ key: string; value: string }> = []
  const positional: string[] = []
  let afterDoubleDash = false

  for (let i = 3; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (afterDoubleDash) {
      positional.push(tok)
      continue
    }
    if (tok === '--') {
      afterDoubleDash = true
      continue
    }
    // Once we already have <name> and <command> (non-remote), trailing flags belong to the stdio command
    if (positional.length >= 2 && !URL_LIKE_RE.test(positional[1]!)) {
      positional.push(tok)
      continue
    }

    const eqIdx = tok.indexOf('=')
    const flagName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok
    const inlineVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : undefined

    if (flagName === '--client-id' || flagName === '--client-secret' || flagName === '--callback-port') {
      throw new ProtocolError('E_VALIDATION', `unsupported claude mcp add flag "${flagName}"`)
    }
    if (flagName === '-t' || flagName === '--transport') {
      const v = inlineVal ?? tokens[++i]
      if (!v) throw new ProtocolError('E_VALIDATION', `missing value for ${flagName}`)
      transportFlag = v
      continue
    }
    if (flagName === '-s' || flagName === '--scope') {
      if (inlineVal === undefined) i++
      continue
    }
    if (flagName === '-e' || flagName === '--env') {
      if (inlineVal !== undefined) {
        envList.push(splitEnvAssignment(inlineVal))
      } else {
        let consumed = 0
        while (i + 1 < tokens.length && ENV_ASSIGN_RE.test(tokens[i + 1]!)) {
          envList.push(splitEnvAssignment(tokens[++i]!))
          consumed++
        }
        if (consumed === 0) throw new ProtocolError('E_VALIDATION', `missing KEY=VALUE after ${flagName}`)
      }
      continue
    }
    if (flagName === '-H' || flagName === '--header') {
      if (inlineVal !== undefined) {
        headerList.push(splitHeaderLine(inlineVal))
      } else {
        let consumed = 0
        while (
          i + 1 < tokens.length &&
          isHeaderCandidate(tokens[i + 1]!) &&
          (consumed === 0 ||
            HEADER_WITH_SPACE_RE.test(tokens[i + 1]!) ||
            countRemainingAfter(tokens, i + 2) >= Math.max(0, 2 - positional.length))
        ) {
          headerList.push(splitHeaderLine(tokens[++i]!))
          consumed++
        }
        if (consumed === 0) throw new ProtocolError('E_VALIDATION', `missing "Key: Value" after ${flagName}`)
      }
      continue
    }
    if (tok.startsWith('-')) {
      throw new ProtocolError('E_VALIDATION', `unknown claude mcp add flag "${tok}"`)
    }
    positional.push(tok)
  }

  if (positional.length < 2) {
    throw new ProtocolError('E_VALIDATION', 'claude mcp add requires <name> and <url|command>')
  }

  const [name, target, ...rest] = positional as [string, string, ...string[]]
  const tLower = transportFlag?.trim().toLowerCase()

  if (URL_LIKE_RE.test(target) || tLower === 'http' || tLower === 'streamable-http' || tLower === 'streamablehttp' || tLower === 'sse') {
    if (rest.length > 0) {
      throw new ProtocolError('E_VALIDATION', 'unexpected extra arguments after remote MCP URL')
    }
    if (!McpUrlSchema.safeParse(target).success) {
      throw new ProtocolError('E_VALIDATION', 'invalid remote MCP URL in claude mcp add')
    }
    if (envList.length > 0) {
      warnings.push(`ignored env flags for remote server "${name}"`)
    }
    const transport = inferUrlTransport(target, transportFlag)
    const authFields = headersToAuthFields(headerList)
    return [
      {
        name: name.slice(0, 200),
        transport,
        url: target,
        args: [],
        authType: authFields.authType,
        authConfig: {},
        ...(authFields.headers ? { headers: authFields.headers } : {}),
        ...(authFields.bearerToken ? { bearerToken: authFields.bearerToken } : {}),
      },
    ]
  }

  if (tLower !== undefined && tLower !== 'stdio') {
    throw new ProtocolError('E_VALIDATION', `unsupported transport "${transportFlag}" for stdio command`)
  }
  if (headerList.length > 0) {
    throw new ProtocolError('E_VALIDATION', 'HTTP headers cannot be used with stdio transport')
  }
  return [
    {
      name: name.slice(0, 200),
      transport: 'stdio',
      command: target,
      args: rest,
      authType: 'none',
      authConfig: {},
      ...(envList.length > 0 ? { env: envList } : {}),
    },
  ]
}

function parseClaudeAddJson(tokens: string[], warnings: string[]): ParsedCandidateDraft[] {
  const positional: string[] = []
  for (let i = 3; i < tokens.length; i++) {
    const tok = tokens[i]!
    const eqIdx = tok.indexOf('=')
    const flagName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok
    const inlineVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : undefined
    if (flagName === '--client-secret') {
      throw new ProtocolError('E_VALIDATION', 'unsupported flag "--client-secret" in claude mcp add-json')
    }
    if (flagName === '-s' || flagName === '--scope') {
      if (inlineVal === undefined) i++
      continue
    }
    if (tok.startsWith('-') && positional.length === 0) {
      throw new ProtocolError('E_VALIDATION', `unknown flag "${tok}" in claude mcp add-json`)
    }
    positional.push(tok)
  }
  if (positional.length !== 2) {
    throw new ProtocolError('E_VALIDATION', 'claude mcp add-json requires <name> and <json>')
  }
  const [name, jsonText] = positional as [string, string]
  const obj = parseJsoncObject(jsonText)
  const entry = parseJsonEntry(name, obj, warnings)
  if (!entry) {
    throw new ProtocolError('E_VALIDATION', 'invalid JSON configuration in claude mcp add-json')
  }
  return [entry]
}

function parseCodexAdd(tokens: string[], warnings: string[]): ParsedCandidateDraft[] {
  // codex mcp add <name> [--env K=V]... (--url <url> | -- <command> [args]...)
  const envList: Array<{ key: string; value: string }> = []
  let url: string | undefined
  let name: string | undefined
  const commandArgs: string[] = []
  let afterDoubleDash = false

  for (let i = 3; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (afterDoubleDash) {
      commandArgs.push(tok)
      continue
    }
    if (tok === '--') {
      afterDoubleDash = true
      continue
    }
    const eqIdx = tok.indexOf('=')
    const flagName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok
    const inlineVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : undefined

    if (flagName === '--bearer-token-env-var') {
      throw new ProtocolError('E_VALIDATION', 'unsupported flag "--bearer-token-env-var" in codex mcp add')
    }
    if (flagName === '--env') {
      const v = inlineVal ?? tokens[++i]
      if (!v) throw new ProtocolError('E_VALIDATION', 'missing KEY=VALUE after --env')
      envList.push(splitEnvAssignment(v))
      continue
    }
    if (flagName === '--url') {
      const v = inlineVal ?? tokens[++i]
      if (!v) throw new ProtocolError('E_VALIDATION', 'missing value after --url')
      url = v
      continue
    }
    if (tok.startsWith('-')) {
      throw new ProtocolError('E_VALIDATION', `unknown codex mcp add flag "${tok}"`)
    }
    if (!name) {
      name = tok
    } else {
      throw new ProtocolError('E_VALIDATION', `unexpected positional argument "${tok}" in codex mcp add`)
    }
  }

  if (!name) {
    throw new ProtocolError('E_VALIDATION', 'codex mcp add requires <name>')
  }
  if (url && commandArgs.length > 0) {
    throw new ProtocolError('E_VALIDATION', 'codex mcp add cannot combine --url and -- <command>')
  }
  if (url) {
    if (!McpUrlSchema.safeParse(url).success) {
      throw new ProtocolError('E_VALIDATION', 'invalid URL in codex mcp add')
    }
    if (envList.length > 0) {
      warnings.push(`ignored env flags for remote server "${name}"`)
    }
    return [
      {
        name: name.slice(0, 200),
        transport: inferUrlTransport(url),
        url,
        args: [],
        authType: 'none',
        authConfig: {},
      },
    ]
  }
  if (commandArgs.length === 0) {
    throw new ProtocolError('E_VALIDATION', 'codex mcp add requires either --url or -- <command>')
  }
  const [command, ...args] = commandArgs as [string, ...string[]]
  return [
    {
      name: name.slice(0, 200),
      transport: 'stdio',
      command,
      args,
      authType: 'none',
      authConfig: {},
      ...(envList.length > 0 ? { env: envList } : {}),
    },
  ]
}

function parseLineServer(
  line: string,
  platform: NodeJS.Platform,
  warnings: string[],
): ParsedCandidateDraft[] {
  if (URL_LIKE_RE.test(line)) {
    if (!McpUrlSchema.safeParse(line).success) {
      throw new ProtocolError('E_VALIDATION', 'invalid MCP URL')
    }
    const transport = inferUrlTransport(line)
    return [
      {
        name: deriveNameFromUrl(line).slice(0, 200),
        transport,
        url: line,
        args: [],
        authType: 'none',
        authConfig: {},
      },
    ]
  }

  const tokRes = tokenizeCommand(line, platform === 'win32' ? 'literal' : 'escape')
  if (!tokRes.ok || tokRes.divergesFromShell || tokRes.tokens.length === 0) {
    throw new ProtocolError('E_VALIDATION', tokRes.error ?? 'invalid shell syntax in pasted MCP command')
  }
  if (expandsVariable(line)) {
    throw new ProtocolError('E_VALIDATION', 'shell variable expansion ($VAR) is not allowed in pasted commands')
  }

  const tokens = tokRes.tokens
  const cli = tokens[0]?.toLowerCase()
  const sub = tokens[1]?.toLowerCase()
  const verb = tokens[2]?.toLowerCase()
  if ((cli === 'claude' || cli === 'codex') && sub === 'mcp') {
    if (cli === 'claude' && verb === 'add') return parseClaudeAdd(tokens, warnings)
    if (cli === 'claude' && verb === 'add-json') return parseClaudeAddJson(tokens, warnings)
    if (cli === 'codex' && verb === 'add') return parseCodexAdd(tokens, warnings)
  }

  // Fallback: optional leading KEY=VAL env assignments + <command> [args...]
  const envList: Array<{ key: string; value: string }> = []
  let idx = 0
  while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx]!)) {
    envList.push(splitEnvAssignment(tokens[idx]!))
    idx++
  }
  if (idx >= tokens.length) {
    throw new ProtocolError('E_VALIDATION', 'command is required after environment assignments')
  }
  const command = tokens[idx]!.trim()
  if (!command || /[\r\n\0]/.test(command)) {
    throw new ProtocolError('E_VALIDATION', 'invalid command executable')
  }
  const args = tokens.slice(idx + 1)
  return [
    {
      name: deriveNameFromCommand(command, args).slice(0, 200),
      transport: 'stdio',
      command,
      args,
      authType: 'none',
      authConfig: {},
      ...(envList.length > 0 ? { env: envList } : {}),
    },
  ]
}

function stripLeadingCommentsAndWs(input: string): string {
  let i = 0
  const n = input.length
  while (i < n) {
    if (/\s/.test(input[i]!)) {
      i++
      continue
    }
    if (input[i] === '/' && input[i + 1] === '/') {
      i += 2
      while (i < n && input[i] !== '\n' && input[i] !== '\r') i++
      continue
    }
    if (input[i] === '/' && input[i + 1] === '*') {
      const end = input.indexOf('*/', i + 2)
      if (end < 0) break
      i = end + 2
      continue
    }
    break
  }
  return input.slice(i)
}

export function parseMcpPaste(input: string, opts: ParseMcpPasteOpts = {}): McpParseResponse {
  const text = input.trim()
  if (!text) {
    throw new ProtocolError('E_VALIDATION', 'pasted MCP configuration is empty')
  }
  const warnings: string[] = []
  const rawEntries: ParsedCandidateDraft[] = []
  const jsonLead = stripLeadingCommentsAndWs(text)

  // JSON / JSONC branch (avoid matching quoted Windows paths like `"C:\Program Files\srv.exe"`)
  if (jsonLead.startsWith('{') || /^"(?:[^"\\]|\\.)*"\s*:/.test(jsonLead)) {
    const wrapped = jsonLead.startsWith('"') ? `{${jsonLead}\n}` : jsonLead
    const root = parseJsoncObject(wrapped)
    const block = root['mcpServers'] ?? root['servers']
    if (block !== undefined) {
      if (!block || typeof block !== 'object' || Array.isArray(block)) {
        throw new ProtocolError('E_VALIDATION', 'mcpServers/servers must be an object')
      }
      for (const [k, v] of Object.entries(block as Record<string, unknown>)) {
        const parsed = parseJsonEntry(k, v, warnings)
        if (parsed) rawEntries.push(parsed)
      }
    } else {
      const singleWarnings: string[] = []
      const single = parseJsonEntry('', root, singleWarnings)
      if (single) {
        warnings.push(...singleWarnings)
        rawEntries.push(single)
      } else {
        for (const [k, v] of Object.entries(root)) {
          const parsed = parseJsonEntry(k, v, warnings)
          if (parsed) rawEntries.push(parsed)
        }
        if (rawEntries.length === 0) warnings.push(...singleWarnings)
      }
    }
  } else {
    // Line-based branch: join `\\\r?\n` continuations without extra whitespace
    const joined = text.replace(/\\\r?\n/g, '')
    const lines = joined
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^\$\s+/, '').trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'))

    const platform = opts.platform ?? process.platform
    for (const line of lines) {
      rawEntries.push(...parseLineServer(line, platform, warnings))
    }
  }

  if (rawEntries.length === 0) {
    throw new ProtocolError('E_VALIDATION', 'no valid MCP servers found in pasted input')
  }

  // Deduplicate by name (last wins) when multiple entries share the same name
  const byName = new Map<string, ParsedCandidateDraft>()
  for (const item of rawEntries) {
    byName.set(item.name, item)
  }
  let entries = [...byName.values()]
  if (opts.name && entries.length === 1) {
    entries = [{ ...entries[0]!, name: opts.name.trim().slice(0, 200) }]
  }

  const usedSlugs = new Set<string>(
    opts.takenSlugs ? [...opts.takenSlugs].map((s) => s.toLowerCase()) : [],
  )
  const servers: McpParsedCandidate[] = entries.map((entry) => {
    const slug = allocateUniqueSlug(entry.name, usedSlugs)
    const candidate = { ...entry, slug }
    const check = McpParsedCandidateSchema.safeParse(candidate)
    if (!check.success) {
      throw new ProtocolError('E_VALIDATION', 'parsed MCP server failed validation')
    }
    return check.data
  })

  return { servers, warnings }
}
