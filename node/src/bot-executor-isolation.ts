/**
 * Isolated per-Bot Executor Runtime Sandbox (`claude` & `codex`). Own work.
 *
 * Enforces Batch 1 Security Gates + Batch 3 Rule #3 ("隔离彻底：执行器不继承个人配置，历史独立，凭据各自持有"):
 *  - Per-Bot isolated directory `<dataDir>/bot-executors/<safeBotId>/<engine>/{home,config,workspace}` (`0o700`).
 *  - Strictly scrubbed environment: ZERO personal `ANTHROPIC_*`, `OPENAI_*`, `CLAUDE_*`, `CODEX_*`, `AA_*`,
 *    `ANYWHERE_*`, `DEEPSEEK_*`, `DSH_*`, or `DS_BOT_*` variables inherited from the host process.
 *  - Dedicated `HOME`, `CLAUDE_CONFIG_DIR` (Claude) / `CODEX_HOME` + `.codex`/`.codex-gw` symlinks inside isolated
 *    `HOME` (Codex — resilient even when `codex` is a gateway wrapper script setting `CODEX_HOME=$HOME/.codex-gw`).
 *  - Strict MCP mounting: mounts ONLY `anywhere` (`/api/v1/mcp`), `anywhere-memory` (`/api/v1/bots/:id/mcp`),
 *    and this Bot's explicitly bound external MCP relays, authenticated with THIS Bot's own revocable bearer token.
 *  - Zero personal MCP servers, zero personal hooks/plugins/CLAUDE.md, zero host shell/file tool access.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { BotKind, ParamsOf } from '@anywhereai/protocol'

export type RawBotRuntimeParam = NonNullable<ParamsOf<'node.session.open'>['botRuntime']>

export interface ResolvedBotRuntime {
  readonly botId: string
  readonly botKind: BotKind
  readonly executorEngine: 'claude' | 'codex' | 'antigravity'
  readonly botToken: string
  readonly mcpUrl: string
  readonly memoryMcpUrl: string
  readonly externalMcpServers: readonly { readonly slug: string; readonly name: string; readonly url: string }[]
  readonly expectedTools: readonly string[]
  readonly expectedMemoryTools: readonly string[]
  readonly isolated: true
  readonly strictMcp: true
  readonly systemContract?: string | undefined
  readonly providerAuth?: {
    readonly apiKey?: string | undefined
    readonly authToken?: string | undefined
    readonly baseUrl?: string | undefined
    readonly model?: string | undefined
  } | undefined
  readonly rootDir: string
  readonly homeDir: string
  readonly configDir: string
  readonly workspaceDir: string
  readonly mcpConfigPath: string
  readonly isolatedEnv: Record<string, string>
  readonly allowedMcpServerNames: readonly string[]
  readonly authMode?: 'api_key' | 'host_oauth' | undefined
  readonly acpAppDataDir?: string | undefined
  readonly acpAuthMode?: 'api_key' | 'host_oauth' | undefined
}

const SAFE_ENV_ALLOWLIST = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'USER',
  'LOGNAME',
  'TERM',
  'SHELL',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
] as const

/** Convert a DeviceNode WebSocket or HTTP Hub URL (`ws://host:port/api/v1/link`) to its HTTP base origin (`http://host:port`). */
export function deriveHubHttpBase(rawUrl: string): string {
  const u = new URL(rawUrl)
  if (u.protocol === 'ws:') u.protocol = 'http:'
  else if (u.protocol === 'wss:') u.protocol = 'https:'
  const cleanPath = u.pathname.replace(/\/api\/v1\/link\/?$/, '').replace(/\/+$/, '')
  return `${u.origin}${cleanPath}`
}

function safeSegment(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_')
  return clean.slice(0, 80) || 'bot'
}

function tomlString(v: string): string {
  return JSON.stringify(v)
}

function tomlKey(raw: string): string {
  return /^[A-Za-z0-9_-]+$/.test(raw) ? raw : JSON.stringify(raw)
}

function ensureSymlink(target: string, linkPath: string): void {
  try {
    lstatSync(linkPath)
    rmSync(linkPath, { recursive: true, force: true })
  } catch { /* absent */ }
  symlinkSync(target, linkPath, 'dir')
}

/** Build a strictly scrubbed base environment that NEVER inherits personal LLM/agent credentials or Hub secrets. */
export function buildScrubbedBotEnv(homeDir: string, parentEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of SAFE_ENV_ALLOWLIST) {
    const val = parentEnv[key]
    if (typeof val === 'string' && val.length > 0 && !val.startsWith('()') && !val.includes('\0')) {
      out[key] = val
    }
  }
  out['HOME'] = homeDir
  return out
}

/**
 * Check whether a tool name belongs strictly to one of this Bot's authorized MCP servers
 * (`mcp__anywhere__*`, `mcp__anywhere-memory__*`, or bound `mcp__ext_<slug>__*`).
 * Host built-in tools (`Bash`, `Read`, `Write`, `Edit`, `Glob`, `Grep`, `WebFetch`, etc.) ALWAYS return false.
 */
export function isAllowedBotMcpTool(toolName: string, allowedServerNames: readonly string[]): boolean {
  if (!toolName.startsWith('mcp__')) return false
  const rest = toolName.slice('mcp__'.length)
  const sep = rest.indexOf('__')
  if (sep <= 0) return false
  const server = rest.slice(0, sep)
  const tool = rest.slice(sep + 2)
  if (!tool) return false
  return allowedServerNames.includes(server)
}

/**
 * Check whether an ACP tool call name belongs strictly to one of this Bot's authorized MCP servers.
 * Supports both `mcp__<server>__<tool>` and ACP/Antigravity's `mcp_<server>_<tool>` naming
 * (including hyphen-to-underscore server normalization such as `anywhere-memory` -> `mcp_anywhere_memory_*`).
 * All built-in host tools (`read_file`, `write_file`, `edit_file`, `run_command`, `search_web`, etc.)
 * and all personal/unbound MCP servers ALWAYS return false.
 */
export function isAllowedAcpBotMcpTool(toolName: string, allowedServerNames: readonly string[]): boolean {
  const clean = toolName.trim()
  if (!clean) return false
  if (isAllowedBotMcpTool(clean, allowedServerNames)) return true
  if (!clean.startsWith('mcp_')) return false
  for (const srv of allowedServerNames) {
    if (!srv) continue
    const rawPrefix = `mcp_${srv}_`
    if (clean.startsWith(rawPrefix) && clean.length > rawPrefix.length) return true
    const normSrv = srv.replace(/[^A-Za-z0-9_]/g, '_')
    const normPrefix = `mcp_${normSrv}_`
    if (clean.startsWith(normPrefix) && clean.length > normPrefix.length) return true
  }
  return false
}

export interface LiveMcpProbeResult {
  readonly ok: boolean
  readonly tools: readonly string[]
  readonly status?: number | undefined
  readonly error?: string | undefined
}

/**
 * Lightweight stateless MCP `tools/list` probe using THIS Bot's isolated bearer token.
 * Catches mid-session token revocation, endpoint downtime, or tool-surface drops even when
 * a long-lived CLI child process still holds stale cached startup metadata.
 */
export async function probeLiveMcpServerTools(
  url: string,
  botToken: string,
  opts: { timeoutMs?: number | undefined; fetchImpl?: typeof fetch | undefined } = {},
): Promise<LiveMcpProbeResult> {
  const fetchFn = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? 4_000
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${botToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      let detail = `HTTP ${res.status}`
      try {
        const parsed = JSON.parse(text) as { error?: { code?: string; message?: string }; code?: string; message?: string }
        const code = parsed.error?.code ?? parsed.code
        const msg = parsed.error?.message ?? parsed.message
        if (code || msg) detail = `HTTP ${res.status} ${code ?? ''}${msg ? `: ${msg}` : ''}`.trim()
      } catch {
        if (text.trim()) detail = `HTTP ${res.status}: ${text.trim().slice(0, 160)}`
      }
      return { ok: false, tools: [], status: res.status, error: detail }
    }
    const body = (await res.json()) as {
      result?: { tools?: Array<{ name?: unknown }> }
      error?: { code?: number; message?: string }
    }
    if (body?.error) {
      return {
        ok: false,
        tools: [],
        status: res.status,
        error: `MCP error ${body.error.code ?? ''}: ${body.error.message ?? 'unknown'}`.trim(),
      }
    }
    const rawTools = Array.isArray(body?.result?.tools) ? body.result.tools : []
    const tools = rawTools
      .map((t) => (typeof t?.name === 'string' ? t.name : ''))
      .filter((n) => n.length > 0)
    return { ok: true, tools, status: res.status }
  } catch (err) {
    return {
      ok: false,
      tools: [],
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/** Materialize the per-Bot isolated config directory, MCP config, and scrubbed environment on disk (`0o700`/`0o600`). */
export function materializeBotExecutorSandbox(opts: {
  dataDir: string
  hubUrl: string
  runtime: RawBotRuntimeParam
  parentEnv?: NodeJS.ProcessEnv | undefined
}): ResolvedBotRuntime {
  const { runtime } = opts
  const hubBase = deriveHubHttpBase(opts.hubUrl)
  const resolveUrl = (pathOrUrl: string): string => {
    if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl
    return `${hubBase}${pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`}`
  }

  const mcpUrl = resolveUrl(runtime.mcpPath ?? '/api/v1/mcp')
  const memoryMcpUrl = resolveUrl(runtime.memoryMcpPath)
  const externalMcpServers = (runtime.externalMcpServers ?? []).map((s) => ({
    slug: s.slug,
    name: `ext_${safeSegment(s.slug)}`,
    url: resolveUrl(s.relayPath),
  }))

  const rootDir = join(opts.dataDir, 'bot-executors', safeSegment(runtime.botId), runtime.executorEngine)
  const homeDir = join(rootDir, 'home')
  const configDir = join(rootDir, 'config')
  const workspaceDir = join(rootDir, 'workspace')
  for (const d of [rootDir, homeDir, configDir, workspaceDir]) {
    mkdirSync(d, { recursive: true, mode: 0o700 })
  }

  const allowedMcpServerNames = ['anywhere', 'anywhere-memory', ...externalMcpServers.map((s) => s.name)]
  const isolatedEnv = buildScrubbedBotEnv(homeDir, opts.parentEnv)
  const auth = runtime.providerAuth

  let mcpConfigPath: string
  let authMode: 'api_key' | 'host_oauth' | undefined
  let acpAppDataDir: string | undefined
  let acpAuthMode: 'api_key' | 'host_oauth' | undefined
  const hostHome = opts.parentEnv?.['HOME']?.trim() || homedir()
  if (runtime.executorEngine === 'claude') {
    isolatedEnv['CLAUDE_CODE_DISABLE_AUTO_MEMORY'] = '1'
    const hasExplicitClaudeAuth = Boolean(auth?.apiKey || auth?.authToken)
    if (hasExplicitClaudeAuth) {
      authMode = 'api_key'
      isolatedEnv['CLAUDE_CONFIG_DIR'] = configDir
      try { rmSync(join(configDir, '.credentials.json'), { force: true }) } catch { /* ignore */ }
      if (auth?.apiKey) isolatedEnv['ANTHROPIC_API_KEY'] = auth.apiKey
      if (auth?.authToken) isolatedEnv['ANTHROPIC_AUTH_TOKEN'] = auth.authToken
      if (auth?.baseUrl) isolatedEnv['ANTHROPIC_BASE_URL'] = auth.baseUrl
    } else {
      // No per-Bot API key configured: support host OAuth subscription cleanly while keeping settings, hooks,
      // plugins, CLAUDE.md, personal MCP servers, host tools, and personal ANTHROPIC_API_KEY env 100% isolated.
      authMode = 'host_oauth'
      const hostCredsPath = join(hostHome, '.claude', '.credentials.json')
      if (existsSync(hostCredsPath)) {
        isolatedEnv['CLAUDE_CONFIG_DIR'] = configDir
        try {
          copyFileSync(hostCredsPath, join(configDir, '.credentials.json'))
        } catch {
          // Fall back to host HOME solely for Keychain/OAuth token lookup if file copy fails.
          delete isolatedEnv['CLAUDE_CONFIG_DIR']
          isolatedEnv['HOME'] = hostHome
        }
      } else {
        // macOS Keychain / default OAuth store: omit CLAUDE_CONFIG_DIR and use host HOME solely for OAuth lookup.
        // `--setting-sources ""`, `--strict-mcp-config`, `--tools ""`, and isolated workspaceDir still block all
        // personal settings, CLAUDE.md, hooks, plugins, personal MCPs, and host tools.
        isolatedEnv['HOME'] = hostHome
      }
    }

    // Clean empty settings.json inside isolated configDir (zero personal hooks/plugins/env)
    writeFileSync(join(configDir, 'settings.json'), '{}\n', { mode: 0o600 })

    const servers: Record<string, { type: 'http'; url: string; headers: Record<string, string> }> = {
      anywhere: {
        type: 'http',
        url: mcpUrl,
        headers: { Authorization: `Bearer ${runtime.botToken}` },
      },
      'anywhere-memory': {
        type: 'http',
        url: memoryMcpUrl,
        headers: { Authorization: `Bearer ${runtime.botToken}` },
      },
    }
    for (const ext of externalMcpServers) {
      servers[ext.name] = {
        type: 'http',
        url: ext.url,
        headers: { Authorization: `Bearer ${runtime.botToken}` },
      }
    }
    mcpConfigPath = join(configDir, 'mcp-config.json')
    writeFileSync(mcpConfigPath, `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`, { mode: 0o600 })
  } else if (runtime.executorEngine === 'antigravity') {
    // Antigravity (`agy acp`) isolated runtime:
    //  - Dedicated relative `--app-data-dir aa-bot-<safeBotId>` (never touches personal `~/.gemini/antigravity`)
    //  - `--include-default-customizations=false --sandbox --disable-telemetry` (zero personal MCPs/skills/rules)
    //  - Strictly scrubbed env (zero personal ANTHROPIC_*, OPENAI_*, AA_*, DSH_* leakage)
    //  - Isolated `HOME` when per-Bot `GEMINI_API_KEY` is configured (`api_key`), or host `HOME` solely for local
    //    `agy` OAuth keychain/token (`host_oauth`) while still isolating app-data, workspace, and MCP surface.
    acpAppDataDir = `aa-bot-${safeSegment(runtime.botId)}`
    const geminiKey = auth?.apiKey ?? auth?.authToken
    acpAuthMode = geminiKey ? 'api_key' : 'host_oauth'
    authMode = acpAuthMode
    isolatedEnv['AGY_CLI_DISABLE_AUTO_UPDATE'] = 'true'
    if (geminiKey) {
      isolatedEnv['GEMINI_API_KEY'] = geminiKey
    } else {
      isolatedEnv['HOME'] = hostHome
    }
    const servers: Record<string, { type: 'http'; url: string; headers: Record<string, string> }> = {
      anywhere: {
        type: 'http',
        url: mcpUrl,
        headers: { Authorization: `Bearer ${runtime.botToken}` },
      },
      'anywhere-memory': {
        type: 'http',
        url: memoryMcpUrl,
        headers: { Authorization: `Bearer ${runtime.botToken}` },
      },
    }
    for (const ext of externalMcpServers) {
      servers[ext.name] = {
        type: 'http',
        url: ext.url,
        headers: { Authorization: `Bearer ${runtime.botToken}` },
      }
    }
    mcpConfigPath = join(configDir, 'mcp-config.json')
    writeFileSync(mcpConfigPath, `${JSON.stringify({ mcpServers: servers, appDataDir: acpAppDataDir, authMode: acpAuthMode }, null, 2)}\n`, { mode: 0o600 })
  } else {
    // Codex isolated CODEX_HOME + symlinks inside isolated HOME so even `.codex-gw` wrappers resolve strictly here!
    isolatedEnv['CODEX_HOME'] = configDir
    isolatedEnv['AA_BOT_MCP_TOKEN'] = runtime.botToken
    ensureSymlink(configDir, join(homeDir, '.codex'))
    ensureSymlink(configDir, join(homeDir, '.codex-gw'))

    const openaiKey = auth?.apiKey ?? auth?.authToken
    if (openaiKey) {
      authMode = 'api_key'
      isolatedEnv['OPENAI_API_KEY'] = openaiKey
      writeFileSync(join(configDir, 'auth.json'), `${JSON.stringify({ OPENAI_API_KEY: openaiKey }, null, 2)}\n`, { mode: 0o600 })
    } else {
      // No per-Bot OpenAI API key configured: keep CODEX_HOME, config.toml, MCPs, and history 100% isolated,
      // and stage ONLY OAuth tokens (never personal OPENAI_API_KEY or config.toml) if the host signed in via OAuth.
      authMode = 'host_oauth'
      let stagedOAuth = false
      for (const cand of [join(hostHome, '.codex', 'auth.json'), join(hostHome, '.codex-gw', 'auth.json')]) {
        if (!existsSync(cand)) continue
        try {
          const parsed = JSON.parse(readFileSync(cand, 'utf8')) as Record<string, unknown>
          const tokens = parsed?.['tokens']
          if (tokens && typeof tokens === 'object') {
            const tObj = tokens as Record<string, unknown>
            const hasToken = Boolean(
              (typeof tObj['access_token'] === 'string' && tObj['access_token'].trim())
              || (typeof tObj['refresh_token'] === 'string' && tObj['refresh_token'].trim())
              || (typeof tObj['id_token'] === 'string' && tObj['id_token'].trim()),
            )
            if (hasToken) {
              const oauthOnly: Record<string, unknown> = {
                ...(typeof parsed['auth_mode'] === 'string' ? { auth_mode: parsed['auth_mode'] } : { auth_mode: 'chatgpt' }),
                tokens,
                ...(typeof parsed['last_refresh'] === 'string' ? { last_refresh: parsed['last_refresh'] } : {}),
              }
              writeFileSync(join(configDir, 'auth.json'), `${JSON.stringify(oauthOnly, null, 2)}\n`, { mode: 0o600 })
              stagedOAuth = true
              break
            }
          }
        } catch {
          /* ignore unreadable host auth.json */
        }
      }
      if (!stagedOAuth) {
        try { rmSync(join(configDir, 'auth.json'), { force: true }) } catch { /* ignore */ }
      }
    }

    const tomlLines: string[] = [
      '# Isolated AnywhereAI Bot Codex runtime configuration (auto-generated).',
      'sandbox_mode = "read-only"',
      'approval_policy = "on-request"',
      'web_search = "disabled"',
    ]
    if (auth?.model) {
      tomlLines.push(`model = ${tomlString(auth.model)}`)
    }
    if (auth?.baseUrl) {
      tomlLines.push('model_provider = "bot_isolated"')
      if (!auth.model) tomlLines.push('model = "gpt-5-codex"')
      tomlLines.push('')
      tomlLines.push('[model_providers.bot_isolated]')
      tomlLines.push('name = "Bot Isolated Provider"')
      tomlLines.push(`base_url = ${tomlString(auth.baseUrl)}`)
      tomlLines.push('env_key = "OPENAI_API_KEY"')
      tomlLines.push('wire_api = "responses"')
    }
    tomlLines.push(
      '',
      '[shell_environment_policy]',
      'inherit = "core"',
      'exclude = ["AA_*", "ANYWHERE_*", "*TOKEN*", "*KEY*", "*SECRET*"]',
      '',
      '[features]',
      'default_mode_request_user_input = true',
      '',
      '[mcp_servers.anywhere]',
      `url = ${tomlString(mcpUrl)}`,
      'bearer_token_env_var = "AA_BOT_MCP_TOKEN"',
      '',
      '[mcp_servers.anywhere-memory]',
      `url = ${tomlString(memoryMcpUrl)}`,
      'bearer_token_env_var = "AA_BOT_MCP_TOKEN"',
    )
    for (const ext of externalMcpServers) {
      tomlLines.push(
        '',
        `[mcp_servers.${tomlKey(ext.name)}]`,
        `url = ${tomlString(ext.url)}`,
        'bearer_token_env_var = "AA_BOT_MCP_TOKEN"',
      )
    }
    mcpConfigPath = join(configDir, 'config.toml')
    writeFileSync(mcpConfigPath, `${tomlLines.join('\n')}\n`, { mode: 0o600 })
  }

  return {
    botId: runtime.botId,
    botKind: runtime.botKind,
    executorEngine: runtime.executorEngine,
    botToken: runtime.botToken,
    mcpUrl,
    memoryMcpUrl,
    externalMcpServers,
    expectedTools: [...runtime.expectedTools],
    expectedMemoryTools: [...runtime.expectedMemoryTools],
    isolated: true,
    strictMcp: true,
    ...(runtime.systemContract ? { systemContract: runtime.systemContract } : {}),
    ...(auth ? { providerAuth: { ...auth } } : {}),
    rootDir,
    homeDir,
    configDir,
    workspaceDir,
    mcpConfigPath,
    isolatedEnv,
    allowedMcpServerNames,
    ...(authMode !== undefined ? { authMode } : {}),
    ...(acpAppDataDir !== undefined ? { acpAppDataDir } : {}),
    ...(acpAuthMode !== undefined ? { acpAuthMode } : {}),
  }
}
