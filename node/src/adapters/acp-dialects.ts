/**
 * Declarative ACP launch registry, multi-agent dialect hooks, and user-defined custom ACP agents.
 * Adapted from Orca's `src/main/acp/launch/acp-launch-registry.ts` and `src/main/acp/acp-dialects/`
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 *
 * Adding a new ACP-compliant coding agent is a declarative entry here instead of a bespoke adapter file.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ModelInfo, PermissionTier } from './types.ts'

export interface AcpPermissionModes {
  read?: string
  write?: string
  full?: string
  /** True when full access requires a CLI launch flag (cannot be switched via ACP mode alone). */
  fullAtLaunch?: boolean
  /** Override ACP configOption id (default `'mode'`). */
  configId?: string
}

export interface AcpInteropInfo {
  /** Whether sessions created here show up in the agent's own desktop/CLI app natively, via mirror, or CLI-only. */
  exportToDesktop: 'native' | 'mirror' | 'cli_only'
  /** Whether external sessions from this agent can be browsed & imported into AnywhereAI. */
  importFromDesktop: boolean
  /** Short label for the native session store (e.g. 'OpenCode', 'Antigravity', 'CodeBuddy'). */
  storeLabel?: string
}

export interface AcpDialectHooks {
  /** Normalize vendor-specific `tool_call_update.rawOutput` fields (e.g. OpenCode metadata.{exit,output}). */
  normalizeToolOutput?(update: Record<string, unknown>): { text?: string; exitCode?: number }
  /** Extract vendor-specific compaction status from `session_info_update._meta`. */
  compactionFromInfo?(update: Record<string, unknown>): 'started' | 'completed' | 'aborted' | 'failed' | undefined
  /** Extract retry notice from `session_info_update._meta`. */
  retryFromInfo?(update: Record<string, unknown>): { attempt: number; reason?: string } | undefined
  /** Extra clientCapabilities fields advertised in `initialize`. */
  clientCapabilities?: Record<string, unknown>
  /** Preferred auth method id to pass to `authenticate` when advertised by the agent. */
  pickAuthMethod?(advertised: readonly string[], env: NodeJS.ProcessEnv): string | undefined
  /** Whether the agent supports `session/load` / `session/resume` natively. */
  supportsResume?: boolean
  /** Whether to auto-approve permission requests when `mode === 'full'`. */
  autoApproveInFullMode?: boolean
  /** Map AnywhereAI permission tiers (`read` / `write` / `full`) to the agent's native ACP mode ids. */
  permissionModes?: AcpPermissionModes
}

export interface AcpAgentSpec {
  readonly id: string
  readonly name: string
  readonly command: string
  /** Subcommands/flags that start the CLI in stdio ACP mode. */
  readonly args: (opts: { mode?: PermissionTier }) => string[]
  /** Extra environment variables required for headless ACP operation. */
  readonly env?: Record<string, string>
  /** Extra search directories checked in addition to PATH (e.g. `~/.opencode/bin`). */
  readonly installDirs?: (home: string) => string[]
  /** How to discover models before opening a chat session. */
  readonly modelDiscovery?: 'initialize' | 'command' | 'session' | 'none'
  /** Args for `modelDiscovery: 'command'` (e.g. `['models']`). */
  readonly modelListArgs?: readonly string[]
  /** Custom parser for stdout of `modelListArgs`. */
  readonly parseModelList?: (stdout: string) => ModelInfo[]
  /** True when the CLI persists every `session/new` and cannot delete disposable probe sessions. */
  readonly keepsEverySession?: boolean
  /** Custom `clientInfo` sent during `initialize`. */
  readonly clientInfo?: { name: string; version: string }
  /** Human-readable CLI login hint shown in Settings. */
  readonly loginHint?: string
  /** Human-readable install command / hint shown for uninstalled agents. */
  readonly installHint?: string
  /** Session interoperability characteristics with the agent's own app/CLI. */
  readonly interop?: AcpInteropInfo
  /** True for user-defined custom ACP agents. */
  readonly custom?: boolean
  readonly dialect?: AcpDialectHooks
}

/** User-defined custom ACP agent persisted in desktop/node config. */
export interface CustomAcpAgentConfig {
  id: string
  name: string
  command: string
  args: string[]
  env?: Record<string, string>
  loginHint?: string
}

/** Parse `opencode models` / `mimo models` plain-line stdout into `ModelInfo[]`. */
export function parseLineModelListing(stdout: string): ModelInfo[] {
  const seen = new Set<string>()
  const out: ModelInfo[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith('─') || line.startsWith('Available')) continue
    // Accept `provider/model` or `model-id (Name)` or bare token
    const token = line.split(/\s+/)[0]
    if (!token || token.length > 200 || !/^[A-Za-z0-9._:@/-]+$/.test(token)) continue
    if (seen.has(token)) continue
    seen.add(token)
    out.push({ id: token, name: token })
  }
  return out
}

const OPENCODE_DIALECT: AcpDialectHooks = {
  supportsResume: true,
  autoApproveInFullMode: true,
  clientCapabilities: {
    elicitation: { form: {} },
  },
  normalizeToolOutput(update) {
    const raw = update['rawOutput']
    if (!raw || typeof raw !== 'object') return {}
    const r = raw as Record<string, unknown>
    const meta = (r['metadata'] && typeof r['metadata'] === 'object') ? r['metadata'] as Record<string, unknown> : undefined
    const text = typeof r['stdout'] === 'string'
      ? r['stdout']
      : typeof r['output'] === 'string'
        ? r['output']
        : typeof meta?.['output'] === 'string'
          ? meta['output']
          : undefined
    const exitCode = typeof r['exitCode'] === 'number'
      ? r['exitCode']
      : typeof r['exit_code'] === 'number'
        ? r['exit_code']
        : typeof meta?.['exit'] === 'number'
          ? meta['exit']
          : undefined
    return { ...(text !== undefined ? { text } : {}), ...(exitCode !== undefined ? { exitCode } : {}) }
  },
  compactionFromInfo(update) {
    const meta = update['_meta'] as Record<string, unknown> | undefined
    const comp = meta?.['opencode/compaction'] as { status?: unknown } | undefined
    if (!comp || typeof comp.status !== 'string') return undefined
    if (comp.status === 'started') return 'started'
    if (comp.status === 'completed') return 'completed'
    if (comp.status === 'failed') return 'failed'
    return undefined
  },
  retryFromInfo(update) {
    const meta = update['_meta'] as Record<string, unknown> | undefined
    const r = meta?.['opencode/retry'] as { attempt?: unknown; error?: { message?: unknown } } | undefined
    if (!r || typeof r.attempt !== 'number') return undefined
    return { attempt: r.attempt, ...(typeof r.error?.message === 'string' ? { reason: r.error.message } : {}) }
  },
}

const GROK_DIALECT: AcpDialectHooks = {
  supportsResume: true,
  autoApproveInFullMode: true,
  pickAuthMethod(advertised, env) {
    if (env['XAI_API_KEY']?.trim() && advertised.includes('xai.api_key')) return 'xai.api_key'
    if (advertised.includes('cached_token')) return 'cached_token'
    return undefined
  },
}

const GENERIC_RESUMABLE_DIALECT: AcpDialectHooks = {
  supportsResume: true,
  autoApproveInFullMode: true,
}

export const ACP_LAUNCH_SPECS: readonly AcpAgentSpec[] = [
  {
    id: 'gemini',
    name: 'Gemini CLI',
    command: 'gemini',
    args: ({ mode }) => ['--experimental-acp', ...(mode === 'full' ? ['--yolo'] : [])],
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'initialize',
    loginHint: 'Run `gemini` in terminal and sign in with your Google account or GEMINI_API_KEY',
    installHint: 'npm install -g @google/gemini-cli',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Gemini CLI' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      permissionModes: { read: 'plan', write: 'autoEdit', full: 'yolo', fullAtLaunch: true },
    },
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    command: 'agy',
    args: ({ mode }) => ['acp', ...(mode === 'full' ? ['--dangerously-skip-permissions'] : [])],
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'none',
    keepsEverySession: true,
    loginHint: 'Sign in with Antigravity desktop or run `agy login` in terminal',
    installHint: 'Install Antigravity CLI (`agy`) from Antigravity settings',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Antigravity (~/.gemini)' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      permissionModes: { read: 'default', write: 'accept-edits', full: 'default', fullAtLaunch: true },
    },
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    command: 'opencode',
    args: () => ['acp'],
    env: { OPENCODE_CLIENT: 'acp', OPENCODE_ENABLE_QUESTION_TOOL: 'false' },
    installDirs: (h) => [join(h, '.opencode', 'bin')],
    modelDiscovery: 'command',
    modelListArgs: ['models'],
    parseModelList: parseLineModelListing,
    loginHint: 'Run `opencode auth login` in terminal',
    installHint: 'curl -fsSL https://opencode.ai/install | bash',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'OpenCode' },
    dialect: OPENCODE_DIALECT,
  },
  {
    id: 'opencode2',
    name: 'OpenCode 2',
    command: 'opencode2',
    args: () => ['acp'],
    env: { OPENCODE_CLIENT: 'acp' },
    installDirs: (h) => [join(h, '.opencode', 'bin')],
    modelDiscovery: 'session',
    loginHint: 'Run `opencode2 auth login` in terminal',
    installHint: 'Install OpenCode 2 (`opencode2`)',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'OpenCode 2' },
    dialect: OPENCODE_DIALECT,
  },
  {
    id: 'cursor',
    name: 'Cursor Agent',
    command: 'cursor-agent',
    args: () => ['--disable-auto-update', 'acp'],
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'initialize',
    keepsEverySession: true,
    loginHint: 'Run `cursor-agent login` in terminal',
    installHint: 'curl https://cursor.com/install -fsS | bash',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'Cursor Agent' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'kimi',
    name: 'Kimi CLI',
    command: 'kimi',
    args: () => ['acp'],
    env: { KIMI_CODE_NO_AUTO_UPDATE: '1' },
    installDirs: (h) => [join(h, '.kimi-code', 'bin'), join(h, '.local', 'bin')],
    modelDiscovery: 'session',
    loginHint: 'Run `kimi login` in terminal',
    installHint: 'curl -L code.kimi.com/install.sh | bash',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Kimi CLI (~/.kimi-code)' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      // Kimi ACP mode semantics: `yolo` still asks before risky commands; `auto` never asks.
      permissionModes: { read: 'default', write: 'yolo', full: 'auto' },
    },
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy',
    command: 'codebuddy',
    args: () => ['--acp'],
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'none',
    keepsEverySession: true,
    loginHint: 'Run `codebuddy login` in terminal',
    installHint: 'npm install -g @tencent-ai/codebuddy-code',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'CodeBuddy (~/.codebuddy)' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      permissionModes: { read: 'default', write: 'acceptEdits', full: 'fullAccess' },
    },
  },
  {
    id: 'qwen-code',
    name: 'Qwen Code',
    command: 'qwen',
    args: () => ['--acp'],
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'none',
    keepsEverySession: true,
    loginHint: 'Run `qwen` in terminal to complete authentication',
    installHint: 'npm install -g @qwen-code/qwen-code',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Qwen Code (~/.qwen)' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      permissionModes: { read: 'default', write: 'auto-edit', full: 'yolo' },
    },
  },
  {
    id: 'goose',
    name: 'Goose',
    command: 'goose',
    args: () => ['acp'],
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'session',
    loginHint: 'Run `goose configure` in terminal',
    installHint: 'curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Goose' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      permissionModes: { read: 'approve', write: 'smart_approve', full: 'auto' },
    },
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot',
    command: 'copilot',
    args: () => ['--acp'],
    modelDiscovery: 'initialize',
    loginHint: 'Run `copilot login` or `gh auth login` in terminal',
    installHint: 'npm install -g @github/copilot',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'GitHub Copilot CLI' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'grok',
    name: 'Grok',
    command: 'grok',
    args: ({ mode }) => ['agent', ...(mode === 'full' ? ['--always-approve'] : []), 'stdio'],
    installDirs: (h) => [join(h, '.grok', 'bin')],
    modelDiscovery: 'initialize',
    loginHint: 'Run `grok login` or set XAI_API_KEY',
    installHint: 'Install Grok CLI (`grok`)',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'Grok CLI' },
    dialect: GROK_DIALECT,
  },
  {
    id: 'cline',
    name: 'Cline',
    command: 'cline',
    args: () => ['--acp'],
    modelDiscovery: 'initialize',
    loginHint: 'Run `cline auth` in terminal',
    installHint: 'npm install -g cline',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Cline' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'kiro',
    name: 'Kiro CLI',
    command: 'kiro-cli',
    args: () => ['acp'],
    modelDiscovery: 'initialize',
    loginHint: 'Run `kiro-cli login` in terminal',
    installHint: 'Install Kiro CLI (`kiro-cli`)',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Kiro' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'kilo',
    name: 'Kilo Code',
    command: 'kilo',
    args: () => ['acp'],
    modelDiscovery: 'initialize',
    loginHint: 'Run `kilo auth` in terminal',
    installHint: 'npm install -g @kilocode/cli',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Kilo Code' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'mimo',
    name: 'MiMo Code',
    command: 'mimo',
    args: () => ['acp'],
    env: { MIMOCODE_ENABLE_QUESTION_TOOL: 'false' },
    installDirs: (h) => [join(h, '.mimocode', 'bin')],
    modelDiscovery: 'command',
    modelListArgs: ['models'],
    parseModelList: parseLineModelListing,
    loginHint: 'Run `mimo auth login` in terminal',
    installHint: 'Install MiMo Code CLI (`mimo`)',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'MiMo Code' },
    dialect: OPENCODE_DIALECT,
  },
  {
    id: 'hermes',
    name: 'Hermes',
    command: 'hermes',
    args: () => ['acp'],
    modelDiscovery: 'initialize',
    loginHint: 'Configure Hermes CLI credentials in terminal',
    installHint: 'Install Hermes CLI (`hermes`)',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'Hermes' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'devin',
    name: 'Devin CLI',
    command: 'devin',
    args: () => ['acp'],
    modelDiscovery: 'initialize',
    loginHint: 'Run `devin login` in terminal',
    installHint: 'Install Devin CLI (`devin`)',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'Devin CLI' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'droid',
    name: 'Factory Droid',
    command: 'droid',
    args: () => ['acp'],
    modelDiscovery: 'initialize',
    loginHint: 'Run `droid login` in terminal',
    installHint: 'curl -fsSL https://app.factory.ai/cli | sh',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'Factory Droid' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'omp',
    name: 'Oh My Pi',
    command: 'omp',
    args: () => ['acp'],
    env: { PI_NO_PTY: '1' },
    modelDiscovery: 'session',
    loginHint: 'Run `omp login` in terminal',
    installHint: 'npm install -g @oh-my-pi/cli',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'Oh My Pi' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'auggie',
    name: 'Augment Code',
    command: 'auggie',
    args: () => ['--acp'],
    modelDiscovery: 'initialize',
    loginHint: 'Run `auggie login` in terminal',
    installHint: 'npm install -g @augmentcode/auggie',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'Augment Code' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'claude-acp',
    name: 'Claude Code (ACP)',
    command: 'claude-agent-acp',
    args: () => [],
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'initialize',
    loginHint: 'Uses Claude Code CLI sign-in (`claude login`)',
    installHint: 'npm install -g @zed-industries/claude-code-acp',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Claude Code (~/.claude)' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'codex-acp',
    name: 'Codex (ACP)',
    command: 'codex-acp',
    args: () => [],
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'initialize',
    loginHint: 'Uses Codex CLI sign-in (`codex login`)',
    installHint: 'npm install -g @zed-industries/codex-acp',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Codex' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
] as const

const BY_ID = new Map<string, AcpAgentSpec>(ACP_LAUNCH_SPECS.map((s) => [s.id, s]))

const RESERVED_CUSTOM_IDS = new Set(['dsh', 'claude', 'codex', 'chief', 'super'])
const CUSTOM_ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

export function validateCustomAcpAgent(raw: unknown): CustomAcpAgentConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error('Invalid custom ACP agent config'), { code: 'E_VALIDATION' })
  }
  const r = raw as Record<string, unknown>
  const id = typeof r['id'] === 'string' ? r['id'].trim().toLowerCase() : ''
  if (!CUSTOM_ID_RE.test(id) || RESERVED_CUSTOM_IDS.has(id) || BY_ID.has(id)) {
    throw Object.assign(new Error(`Invalid or reserved ACP agent id: ${id || '(empty)'}`), { code: 'E_VALIDATION' })
  }
  const name = typeof r['name'] === 'string' ? r['name'].trim() : ''
  if (!name || name.length > 80 || /[\r\n\0]/.test(name)) {
    throw Object.assign(new Error('Agent display name must be 1-80 characters'), { code: 'E_VALIDATION' })
  }
  const command = typeof r['command'] === 'string' ? r['command'].trim() : ''
  if (!command || command.length > 512 || command.startsWith('-') || /[\r\n\0]/.test(command)) {
    throw Object.assign(new Error('Agent command must be a valid binary name or path'), { code: 'E_VALIDATION' })
  }
  const argsRaw = r['args']
  const args: string[] = []
  if (argsRaw !== undefined) {
    if (!Array.isArray(argsRaw) || argsRaw.length > 64) {
      throw Object.assign(new Error('Agent args must be an array of up to 64 strings'), { code: 'E_VALIDATION' })
    }
    for (const a of argsRaw) {
      if (typeof a !== 'string' || a.length > 1_024 || /[\r\n\0]/.test(a)) {
        throw Object.assign(new Error('Invalid ACP argument entry'), { code: 'E_VALIDATION' })
      }
      args.push(a)
    }
  }
  let env: Record<string, string> | undefined
  if (r['env'] !== undefined) {
    if (!r['env'] || typeof r['env'] !== 'object' || Array.isArray(r['env'])) {
      throw Object.assign(new Error('Agent env must be an object'), { code: 'E_VALIDATION' })
    }
    env = {}
    for (const [k, v] of Object.entries(r['env'] as Record<string, unknown>)) {
      if (!ENV_KEY_RE.test(k) || typeof v !== 'string' || v.length > 4_096 || /[\0]/.test(v)) {
        throw Object.assign(new Error(`Invalid env variable: ${k}`), { code: 'E_VALIDATION' })
      }
      env[k] = v
    }
  }
  const loginHint = typeof r['loginHint'] === 'string' && r['loginHint'].trim()
    ? r['loginHint'].trim().slice(0, 240)
    : undefined
  return {
    id,
    name,
    command,
    args,
    ...(env && Object.keys(env).length > 0 ? { env } : {}),
    ...(loginHint ? { loginHint } : {}),
  }
}

export function specFromCustomAcp(cfg: CustomAcpAgentConfig): AcpAgentSpec {
  const clean = validateCustomAcpAgent(cfg)
  return {
    id: clean.id,
    name: clean.name,
    command: clean.command,
    args: () => [...clean.args],
    ...(clean.env ? { env: { ...clean.env } } : {}),
    modelDiscovery: 'initialize',
    ...(clean.loginHint ? { loginHint: clean.loginHint } : {}),
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: clean.name },
    custom: true,
    dialect: GENERIC_RESUMABLE_DIALECT,
  }
}

export function getAcpAgentSpec(id: string, customSpecs?: readonly CustomAcpAgentConfig[]): AcpAgentSpec | undefined {
  const builtIn = BY_ID.get(id)
  if (builtIn) return builtIn
  const custom = customSpecs?.find((c) => c.id === id)
  return custom ? specFromCustomAcp(custom) : undefined
}

export function extraSearchDirsForAcp(spec: AcpAgentSpec, home = homedir()): string[] {
  const base = process.platform === 'darwin'
    ? ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin')]
    : [join(home, '.local', 'bin'), '/usr/local/bin']
  return [...(spec.installDirs ? spec.installDirs(home) : []), ...base]
}
