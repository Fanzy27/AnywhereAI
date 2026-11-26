/**
 * Declarative ACP launch registry & multi-agent dialect hooks.
 * Adapted from Orca's `src/main/acp/launch/acp-launch-registry.ts` and `src/main/acp/acp-dialects/`
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 *
 * Adding a new ACP-compliant coding agent is a ~15-line entry here instead of a bespoke adapter file.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { PermissionTier } from './types.ts'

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
  readonly dialect?: AcpDialectHooks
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
    id: 'opencode',
    name: 'OpenCode',
    command: 'opencode',
    args: () => ['acp'],
    env: { OPENCODE_CLIENT: 'acp', OPENCODE_ENABLE_QUESTION_TOOL: 'false' },
    installDirs: (h) => [join(h, '.opencode', 'bin')],
    dialect: OPENCODE_DIALECT,
  },
  {
    id: 'opencode2',
    name: 'OpenCode 2',
    command: 'opencode2',
    args: () => ['acp'],
    env: { OPENCODE_CLIENT: 'acp' },
    installDirs: (h) => [join(h, '.opencode', 'bin')],
    dialect: OPENCODE_DIALECT,
  },
  {
    id: 'grok',
    name: 'Grok',
    command: 'grok',
    args: ({ mode }) => ['agent', ...(mode === 'full' ? ['--always-approve'] : []), 'stdio'],
    installDirs: (h) => [join(h, '.grok', 'bin')],
    dialect: GROK_DIALECT,
  },
  {
    id: 'cursor',
    name: 'Cursor Agent',
    command: 'cursor-agent',
    args: () => ['acp'],
    installDirs: (h) => [join(h, '.local', 'bin')],
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'kimi',
    name: 'Kimi CLI',
    command: 'kimi',
    args: () => ['acp'],
    installDirs: (h) => [join(h, '.local', 'bin')],
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot',
    command: 'copilot',
    args: () => ['--acp'],
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'hermes',
    name: 'Hermes',
    command: 'hermes',
    args: () => ['acp'],
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'qwen-code',
    name: 'Qwen Code',
    command: 'qwen',
    args: () => ['--acp'],
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy',
    command: 'codebuddy',
    args: () => ['--acp'],
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'kiro',
    name: 'Kiro CLI',
    command: 'kiro-cli',
    args: () => ['acp'],
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'goose',
    name: 'Goose',
    command: 'goose',
    args: () => ['acp'],
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'cline',
    name: 'Cline',
    command: 'cline',
    args: () => ['--acp'],
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'devin',
    name: 'Devin CLI',
    command: 'devin',
    args: () => ['acp'],
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'droid',
    name: 'Factory Droid',
    command: 'droid',
    args: () => ['acp'],
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'omp',
    name: 'Oh My Pi',
    command: 'omp',
    args: () => ['acp'],
    env: { PI_NO_PTY: '1' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'auggie',
    name: 'Augment Code',
    command: 'auggie',
    args: () => ['--acp'],
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'kilo',
    name: 'Kilo Code',
    command: 'kilo',
    args: () => ['acp'],
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
] as const

const BY_ID = new Map<string, AcpAgentSpec>(ACP_LAUNCH_SPECS.map((s) => [s.id, s]))

export function getAcpAgentSpec(id: string): AcpAgentSpec | undefined {
  return BY_ID.get(id)
}

export function extraSearchDirsForAcp(spec: AcpAgentSpec, home = homedir()): string[] {
  const base = process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin')] : [join(home, '.local', 'bin')]
  return [...(spec.installDirs ? spec.installDirs(home) : []), ...base]
}
