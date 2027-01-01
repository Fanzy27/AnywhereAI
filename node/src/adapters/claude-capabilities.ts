/**
 * Multi-version Claude Code CLI capability tracker, reactive refusal learner,
 * enterprise managed-MCP detector, permission refusal classifier, and env hygiene helpers.
 *
 * Adapted from Orca's Claude Code CLI multi-version adaptation architecture
 * (`src/main/claude/cli-capabilities/claude-cli-flag-support.ts`,
 * `src/main/claude/configuration/{claude-managed-settings-file,claude-rejected-api-key}.ts`,
 * `src/main/claude/structured/launch/claude-config-dir-pin.ts`,
 * `src/main/claude/structured/permissions/claude-permission-mode-ladder.ts`,
 * `src/main/claude/context-usage/claude-context-usage.ts`, and
 * `src/shared/text-generation/launch/claude-background-run-isolation.ts`) —
 * stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, posix, resolve, win32 } from 'node:path'
import type { CliDiagnostic } from '@anywhereai/protocol'
import {
  STRUCTURED_CLI_SPECS,
  UNKNOWN_CLI_FLAG_RE,
  extractRejectedCliFlag,
  redactDiagnosticText,
  type CliDiagnosticsCollector,
} from './cli-specs.ts'
import {
  DYNAMIC_SHIM_VERSION_TTL_MS,
  extractStrictSemver,
  hasReachedCliVersion,
  parseClaudeCliVersion,
  probeCliVersion,
  probeRemoteCliVersion,
  statExecutableFingerprint,
} from './cli-version.ts'
import { compileVersionPattern } from './agent-profiles.ts'
import { findExecutable } from './env.ts'
import type { RemoteSpawnTransport } from './types.ts'

const CLAUDE_SPEC_FLOORS = STRUCTURED_CLI_SPECS.claude.featureFloors

function requireClaudeFeatureFloor(key: string): string {
  const floor = CLAUDE_SPEC_FLOORS[key]
  if (!floor) {
    throw new Error(`Missing STRUCTURED_CLI_SPECS.claude.featureFloors.${key}`)
  }
  return floor
}

/** Minimum Claude Code CLI versions that introduced each optional flag / wire capability (SSOT: `STRUCTURED_CLI_SPECS.claude.featureFloors`). */
export const CLAUDE_CLI_FEATURE_FLOORS = {
  settingSources: requireClaudeFeatureFloor('settingSources'),
  allowDangerouslySkipPermissions: requireClaudeFeatureFloor('allowDangerouslySkipPermissions'),
  pluginDir: requireClaudeFeatureFloor('pluginDir'),
  dontAskAndTools: requireClaudeFeatureFloor('dontAskAndTools'),
  noSessionPersistence: requireClaudeFeatureFloor('noSessionPersistence'),
  effortFlag: requireClaudeFeatureFloor('effortFlag'),
  applyFlagSettings: requireClaudeFeatureFloor('applyFlagSettings'),
  thinkingDisplay: requireClaudeFeatureFloor('thinkingDisplay'),
  contextUsageSummary: requireClaudeFeatureFloor('contextUsageSummary'),
  compactionSteerNext: requireClaudeFeatureFloor('compactionSteerNext'),
} as const

export type ClaudeCliFeature = keyof typeof CLAUDE_CLI_FEATURE_FLOORS

/** Three-valued capability truth: `unknown` never blocks launch, optional flags fail closed on `unknown`. */
export type ClaudeFeatureSupport = 'supported' | 'unsupported' | 'unknown'

/** CLI flags / control names mapped to each version-gated feature for reactive refusal lookup. */
export const CLAUDE_FEATURE_OPTION_NAMES: Readonly<Record<ClaudeCliFeature, readonly string[]>> = {
  settingSources: ['--setting-sources'],
  allowDangerouslySkipPermissions: ['--allow-dangerously-skip-permissions'],
  pluginDir: ['--plugin-dir', 'CLAUDE_CODE_PLUGIN_DIRS'],
  dontAskAndTools: ['--tools', 'dontAsk'],
  noSessionPersistence: ['--no-session-persistence'],
  effortFlag: ['--effort'],
  applyFlagSettings: ['apply_flag_settings'],
  thinkingDisplay: ['--thinking-display'],
  contextUsageSummary: ['get_context_usage:summary'],
  compactionSteerNext: ['compaction_steer_next'],
}

/** MCP resource tools denied when `--strict-mcp-config` must be omitted due to enterprise `managed-mcp.json`. */
export const MANAGED_MCP_RESOURCE_DISALLOWED_TOOLS: readonly string[] = [
  'ListMcpResourcesTool',
  'ReadMcpResourceTool',
  'ReadMcpResourceDirTool',
]

/**
 * Tools denied for tool-free helper runs (`probeClaudeCatalog`, `suggestTitle`) when
 * `--strict-mcp-config` must be omitted due to enterprise `managed-mcp.json`.
 * NEVER pass `'mcp__*'` to isolated Bot sessions — use `computeEnterpriseBotDisallowedTools()` instead.
 */
export const MANAGED_MCP_DISALLOWED_TOOLS: readonly string[] = [
  'mcp__*',
  ...MANAGED_MCP_RESOURCE_DISALLOWED_TOOLS,
]

const MAX_MANAGED_MCP_BYTES = 256 * 1024

export function splitPathDirs(pathVal: string | undefined): string[] {
  if (!pathVal) return []
  return pathVal.split(delimiter).map((d) => d.trim()).filter(Boolean)
}

function readEnvPathValue(env?: Readonly<Record<string, string>>): string | undefined {
  if (!env) return undefined
  if (process.platform === 'win32') {
    return Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1]
  }
  return env['PATH'] ?? env['Path']
}

/**
 * Resolve a local Claude executable honoring caller `extraSearchDirs` and `env.PATH`/`Path`
 * (checked first so isolated directories / explicit PATH overrides win deterministically),
 * falling back to ambient `process.env.PATH`, cached login-shell PATH, and common install dirs.
 */
export function resolveClaudeLocalBin(
  cmd: string,
  env?: Readonly<Record<string, string>>,
  extraSearchDirs?: readonly string[],
): string | undefined {
  if (!cmd) return undefined
  const envPathDirs = splitPathDirs(readEnvPathValue(env))
  const extraDirs = [...(extraSearchDirs ?? []), ...envPathDirs]
  if (extraDirs.length > 0) {
    const directHit = findExecutable(cmd, '', extraDirs)
    if (directHit !== undefined) return directHit
  }
  return findExecutable(cmd, undefined, extraDirs)
}

/**
 * Compute `--disallowedTools` entries for an isolated Bot session when enterprise `managed-mcp.json`
 * prevents `--strict-mcp-config`.
 *  - NEVER emits `'mcp__*'` (which would strip the Bot's own `anywhere` / `anywhere-memory` / plugin MCP tools).
 *  - Always denies the 3 MCP resource tools (`ListMcpResourcesTool`, `ReadMcpResourceTool`, `ReadMcpResourceDirTool`).
 *  - Safely parses `managedMcpPath` (<= 256 KiB, fail-safe), skips malformed server names containing control/glob
 *    wildcards (`*` / `?`), and denies both `mcp__<server>__*` and Claude-normalized `mcp__<normalized>__*`
 *    (when non-[A-Za-z0-9_-] characters differ and normalized is not in `allowedMcpServerNames`).
 */
export function computeEnterpriseBotDisallowedTools(
  managedMcpPath: string | undefined,
  allowedMcpServerNames?: readonly string[],
): string[] {
  const disallowed: string[] = [...MANAGED_MCP_RESOURCE_DISALLOWED_TOOLS]
  if (!managedMcpPath) return disallowed
  try {
    if (!existsSync(managedMcpPath)) return disallowed
    const st = statSync(managedMcpPath)
    if (!st.isFile() || st.size > MAX_MANAGED_MCP_BYTES) return disallowed
    const parsed: unknown = JSON.parse(readFileSync(managedMcpPath, 'utf8'))
    if (!isPlainRec(parsed) || !isPlainRec(parsed['mcpServers'])) return disallowed
    const allowed = new Set(allowedMcpServerNames ?? [])
    for (const serverName of Object.keys(parsed['mcpServers'])) {
      if (!serverName || /[\r\n\0,*?]/.test(serverName)) continue
      if (!allowed.has(serverName)) {
        disallowed.push(`mcp__${serverName}__*`)
        const normalized = serverName.replace(/[^A-Za-z0-9_-]/g, '_')
        if (normalized !== serverName && !allowed.has(normalized)) {
          disallowed.push(`mcp__${normalized}__*`)
        }
      }
    }
  } catch {
    // Fail-safe: keep the 3 MCP resource tools disallowed; `can_use_tool` under `--permission-mode default`
    // continues enforcing `allowedMcpServerNames` on every tool invocation.
  }
  return [...new Set(disallowed)]
}

/** Built-in tool names in Claude Code CLIs 1.0.69–2.0.42 (used for legacy tool-free fallback when `dontAsk`/`--tools` are unavailable). */
export const LEGACY_CLAUDE_BUILTIN_TOOLS: readonly string[] = [
  'Task',
  'Bash',
  'Glob',
  'Grep',
  'LS',
  'ExitPlanMode',
  'Read',
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
  'WebFetch',
  'TodoWrite',
  'WebSearch',
  'BashOutput',
  'KillBash',
  'KillShell',
  'SlashCommand',
  'Skill',
  'AskUserQuestion',
  'LSP',
  'ListMcpResourcesTool',
  'ReadMcpResourceTool',
]

export type ClaudePermissionRefusalKind =
  | 'bypass_disabled'
  | 'bypass_restricted'
  | 'bypass_not_launched'
  | 'auto_mode_settings'
  | 'auto_mode_model'
  | 'auto_mode_fast_mode'
  | 'unknown'

export interface ClaudeExitObservation {
  unknownFlag?: string
  enterpriseManagedMcp?: boolean
  sideloadRefusedOptions?: string[]
  rootBypassRefused?: boolean
  dontAskInvalid?: boolean
  cliTooOld?: { requiredVersion: string }
}

export interface ClaudeCapabilityTarget {
  /** Precomputed cache key (overrides local fingerprint / remote key derivation). */
  binKey?: string | undefined
  /** Resolved local executable path or remote executable path. */
  binPath?: string | undefined
  /** Bare command name to look up locally when `binPath` is omitted. */
  command?: string | undefined
  /** Wrapper / test harness arguments placed before `--version`. */
  prefixArgs?: readonly string[] | undefined
  /** Declarative profile version probe arguments (separate from leading runner args; never disables lazy probing). */
  versionArgs?: readonly string[] | undefined
  /** Optional declarative regex (`profile.versionPattern`) used to parse bespoke `--version` output and isolate cache keys. */
  versionPattern?: string | undefined
  /** Optional custom parser compiled from `profile.versionPattern` to parse bespoke `--version` output and isolate cache keys. */
  customParser?: ((raw: string) => string | undefined) | undefined
  /** Optional SSH remote transport (keys capabilities by `remote.id:bin` with TTL). */
  remote?: RemoteSpawnTransport | undefined
  /** Explicit host scope key (defaults to `remote.id` when `remote` is provided, else `'local'`). */
  hostKey?: string | undefined
  /** Optional `CLAUDE_CONFIG_DIR` for per-account org-policy refusal lookup. */
  configDir?: string | undefined
  /** Environment used when probing version. */
  env?: Record<string, string> | undefined
  cwd?: string | undefined
  /** Set `false` to consult cached/in-flight facts without starting a new probe. */
  startProbe?: boolean | undefined
  /** Bypass the 500ms stat memoization when re-checking binary freshness. */
  bypassFingerprintCache?: boolean | undefined
  /** Optional abort signal so callers (e.g. dispose) cancel budgeted waits immediately. */
  signal?: AbortSignal | undefined
  /** Optional diagnostic collector to record version-probe failures. */
  diagnostics?: CliDiagnosticsCollector | undefined
}

export interface ClaudeCliCapabilitiesOptions {
  now?: (() => number) | undefined
  /** TTL for SSH remote binary version caches (defaults to 5 minutes). */
  remoteTtlMs?: number | undefined
  /** TTL for per-configDir org managed sideload refusals (defaults to 5 minutes). */
  sideloadTtlMs?: number | undefined
  /** TTL for host-scoped runtime refusals (enterprise MCP / root bypass; defaults to 5 minutes). */
  hostFlagTtlMs?: number | undefined
  /** Explicit managed-mcp.json path override (for deterministic tests). */
  managedMcpFile?: string | undefined
}

export interface ClaudeCapabilitiesSnapshot {
  readonly binaries: ReadonlyArray<{
    readonly key: string
    readonly version?: string | undefined
    readonly refusedFlags: readonly string[]
  }>
  readonly enterpriseMcpHosts: readonly string[]
  readonly rootBypassRefusedHosts: readonly string[]
  readonly sideloadRefusals: ReadonlyArray<{
    readonly scope: string
    readonly options: readonly string[]
  }>
}

const DEFAULT_REMOTE_TTL_MS = 5 * 60_000
const DEFAULT_SIDELOAD_TTL_MS = 5 * 60_000
const DEFAULT_HOST_FLAG_TTL_MS = 5 * 60_000
const MAX_BIN_FACTS = 64
const MAX_HOST_FLAGS = 32
const MAX_SIDELOAD_SCOPES = 32

const ENTERPRISE_MCP_REFUSAL_RE = /You cannot use --strict-mcp-config when an enterprise MCP config is present/i
const ROOT_BYPASS_REFUSAL_RE = /--dangerously-skip-permissions cannot be used with root/i
const DONT_ASK_INVALID_RE = /argument 'dontAsk' is invalid/i
const CLI_TOO_OLD_MODEL_RE = /Claude Code \S+ does not support this model; version (\d+\.\d+\.\d+) or newer is required/i
const SIDELOAD_ITEM_PATTERN = String.raw`(?:--[a-z][a-z0-9-]*|[A-Z][A-Z0-9_]+|[a-z]+ \([a-z ]+\))`
const SIDELOAD_SEP_PATTERN = String.raw`(?:,\s+and\s+|,\s+|\s+and\s+)`
const SIDELOAD_SPLIT_RE = /,\s+and\s+|,\s+|\s+and\s+/i
const MANAGED_SIDELOAD_REFUSAL_RE = new RegExp(
  String.raw`(?<![\w-])((?:${SIDELOAD_ITEM_PATTERN}${SIDELOAD_SEP_PATTERN})*${SIDELOAD_ITEM_PATTERN})\s+(?:is|are)\s+disabled by your organization's managed settings \(disableSideloadFlags\)`,
  'i',
)
const GENERIC_SIDELOAD_REFUSAL_RE = /\bdisableSideloadFlags\b/i
const SDK_CLI_MISMATCH_RE = /too old to read MCP servers|unknown option ['"`]?--|You cannot use --strict-mcp-config|disableSideloadFlags|--dangerously-skip-permissions cannot be used with root|argument 'dontAsk' is invalid|CLI.*(?:incompatible|mismatch|too old)/i

/**
 * Extract only leading non-flag runner arguments (e.g. script path under `node <script>`)
 * so CLI flag args like `['--model', 'claude-opus-4']` are NEVER passed before `--version`.
 */
export function extractLeadingRunnerArgs(args: readonly string[] | undefined): string[] | undefined {
  if (!args || args.length === 0) return undefined
  const out: string[] = []
  for (const arg of args) {
    if (arg.startsWith('-')) break
    out.push(arg)
  }
  return out.length > 0 ? out : undefined
}

/** Extract `--flag-name` from Commander/Clap/GNU/Go/CLI unknown-option diagnostics. */
export function extractUnknownCliFlag(text: string): string | undefined {
  if (!text) return undefined
  const flag = extractRejectedCliFlag(text)
  return flag ? flag.toLowerCase() : undefined
}

/** Classify Claude Code `set_permission_mode` refusal messages / error codes for Permission Mode Ladder routing. */
export function classifyClaudePermissionRefusal(text: string, errorCode?: string): ClaudePermissionRefusalKind {
  const code = (errorCode ?? '').trim().toLowerCase()
  if (code === 'bypass_disabled') return 'bypass_disabled'
  if (code === 'bypass_restricted') return 'bypass_restricted'
  if (code === 'bypass_not_launched') return 'bypass_not_launched'
  if (code === 'auto_mode_settings') return 'auto_mode_settings'
  if (code === 'auto_mode_model') return 'auto_mode_model'
  if (code === 'auto_mode_fast_mode') return 'auto_mode_fast_mode'

  if (!text) return 'unknown'
  if (/bypassPermissions.*disabled by settings|\bbypass_disabled\b/i.test(text)) return 'bypass_disabled'
  if (/bypassPermissions.*not supported in restricted mode|\bbypass_restricted\b/i.test(text)) return 'bypass_restricted'
  if (/not launched with --dangerously-skip|\bbypass_not_launched\b/i.test(text)) return 'bypass_not_launched'
  if (/auto mode disabled by settings|\bauto_mode_settings\b/i.test(text)) return 'auto_mode_settings'
  if (/auto_mode_model|cannot set permission mode to auto.*model/i.test(text)) return 'auto_mode_model'
  if (/auto_mode_fast_mode|cannot set permission mode to auto.*fast.?mode/i.test(text)) return 'auto_mode_fast_mode'
  return 'unknown'
}

export function isClaudeBypassRefusal(kind: ClaudePermissionRefusalKind): boolean {
  return kind === 'bypass_disabled' || kind === 'bypass_restricted' || kind === 'bypass_not_launched'
}

export function isClaudeAutoModeRefusal(text: string, errorCode?: string): boolean {
  const kind = classifyClaudePermissionRefusal(text, errorCode)
  if (kind === 'auto_mode_settings' || kind === 'auto_mode_model' || kind === 'auto_mode_fast_mode') return true
  if (errorCode && errorCode.trim().toLowerCase().startsWith('auto_mode')) return true
  return /Cannot set permission mode to auto/i.test(text)
}

/** True when an SDK startup error indicates a CLI-version / flag / policy mismatch suitable for `stream-json` fallback. */
export function isSdkCliMismatchError(errOrText: unknown): boolean {
  const text = errOrText instanceof Error ? errOrText.message : typeof errOrText === 'string' ? errOrText : String(errOrText ?? '')
  return Boolean(text && (SDK_CLI_MISMATCH_RE.test(text) || UNKNOWN_CLI_FLAG_RE.test(text)))
}

/** True when the current local process runs as POSIX uid 0 (`root`). */
export function isRunningAsRoot(): boolean {
  if (process.platform === 'win32') return false
  try {
    return typeof process.getuid === 'function' && process.getuid() === 0
  } catch {
    return false
  }
}

function readEnvCaseAware(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env[key]
  const upper = key.toUpperCase()
  const entries = Object.entries(env)
  let fallback: string | undefined
  for (let i = entries.length - 1; i >= 0; i--) {
    const [k, v] = entries[i]!
    if (k.toUpperCase() === upper) {
      if (typeof v === 'string' && v.trim() !== '') return v
      if (fallback === undefined) fallback = v
    }
  }
  return fallback
}

/** OS-specific path to Claude Code's enterprise `managed-mcp.json`. */
export function claudeManagedMcpFilePath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-mcp.json'
  if (platform === 'win32') {
    const programFiles = readEnvCaseAware(env, 'PROGRAMFILES', platform)?.trim() || 'C:\\Program Files'
    return join(programFiles, 'ClaudeCode', 'managed-mcp.json')
  }
  return '/etc/claude-code/managed-mcp.json'
}

/** Proactively check whether the machine-wide enterprise `managed-mcp.json` exists (which makes Claude refuse `--strict-mcp-config`). */
export function hasEnterpriseManagedMcpFile(opts: {
  env?: NodeJS.ProcessEnv | undefined
  platform?: NodeJS.Platform | undefined
  filePath?: string | undefined
} = {}): boolean {
  const target = opts.filePath ?? claudeManagedMcpFilePath(opts.env, opts.platform)
  try {
    return existsSync(target)
  } catch {
    return false
  }
}

function isPlainRec(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function readJsonRecordSafe(path: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(path)) return undefined
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isPlainRec(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

export interface StripRejectedClaudeApiKeyOptions {
  homeDir?: string | undefined
  platform?: NodeJS.Platform | undefined
  /** Env keys explicitly configured via `spec.env` / `profile.env`; explicitly configured `ANTHROPIC_API_KEY` is never stripped. */
  explicitKeys?: ReadonlySet<string> | undefined
  /** Convenience flag marking `ANTHROPIC_API_KEY` as explicitly configured (never stripped). */
  allowExplicitApiKey?: boolean | undefined
}

function hasExplicitApiKey(explicitKeys: ReadonlySet<string> | undefined, platform: NodeJS.Platform): boolean {
  if (!explicitKeys || explicitKeys.size === 0) return false
  if (platform !== 'win32') return explicitKeys.has('ANTHROPIC_API_KEY')
  for (const k of explicitKeys) {
    if (k.toUpperCase() === 'ANTHROPIC_API_KEY') return true
  }
  return false
}

/**
 * Strip an ambient/inherited `ANTHROPIC_API_KEY` from `env` when the user previously rejected that key in Claude's
 * `.claude.json` (`customApiKeyResponses.rejected` by last-20-char suffix, not present in `approved`).
 * NEVER strips a key explicitly configured via `spec.env`/`profile.env` (`explicitKeys` / `allowExplicitApiKey`).
 * Honors `env.HOME` / `env.USERPROFILE` overrides and stops immediately when `CLAUDE_CONFIG_DIR/.claude.json` approves the key.
 */
export function stripRejectedClaudeApiKey(
  env: Record<string, string>,
  homeDirOrOpts: string | StripRejectedClaudeApiKeyOptions = homedir(),
  platformArg?: NodeJS.Platform,
  optsArg?: Pick<StripRejectedClaudeApiKeyOptions, 'explicitKeys' | 'allowExplicitApiKey'>,
): Record<string, string> {
  const opts: StripRejectedClaudeApiKeyOptions = typeof homeDirOrOpts === 'string'
    ? { homeDir: homeDirOrOpts, platform: platformArg, ...(optsArg ?? {}) }
    : { ...homeDirOrOpts, ...(platformArg ? { platform: platformArg } : {}), ...(optsArg ?? {}) }
  const platform = opts.platform ?? process.platform
  const fallbackHome = opts.homeDir ?? homedir()
  const next: Record<string, string> = { ...env }
  const keyNames = Object.keys(next).filter((k) =>
    platform === 'win32' ? k.toUpperCase() === 'ANTHROPIC_API_KEY' : k === 'ANTHROPIC_API_KEY',
  )
  let apiKey: string | undefined
  for (let i = keyNames.length - 1; i >= 0; i--) {
    const val = next[keyNames[i]!]
    if (typeof val === 'string' && val.trim() !== '') {
      apiKey = val
      break
    }
  }
  if (!apiKey) return next

  // Explicitly configured API keys (e.g. managed gateway in spec.env / profile.env) must never be stripped.
  if (opts.allowExplicitApiKey === true || hasExplicitApiKey(opts.explicitKeys, platform)) {
    return next
  }

  const suffix = apiKey.trim().slice(-20)
  const cfgDir = readEnvCaseAware(next, 'CLAUDE_CONFIG_DIR', platform)?.trim()
  const envHome = readEnvCaseAware(next, 'HOME', platform)?.trim()
  const envUserProfile = platform === 'win32' ? readEnvCaseAware(next, 'USERPROFILE', platform)?.trim() : undefined
  const effectiveHome = (platform === 'win32' ? (envUserProfile || envHome) : envHome) || fallbackHome
  const candidates: string[] = []
  const pushCandidate = (filePath: string): void => {
    if (!candidates.includes(filePath)) candidates.push(filePath)
  }
  if (cfgDir) pushCandidate(join(cfgDir, '.claude.json'))
  pushCandidate(join(effectiveHome, '.claude.json'))
  if (platform === 'win32' && envHome && envHome !== effectiveHome) {
    pushCandidate(join(envHome, '.claude.json'))
  }

  for (const cfgFile of candidates) {
    const data = readJsonRecordSafe(cfgFile)
    const responses = data && isPlainRec(data['customApiKeyResponses']) ? data['customApiKeyResponses'] : undefined
    if (!responses) continue
    const approved = Array.isArray(responses['approved']) ? responses['approved'] : []
    const rejected = Array.isArray(responses['rejected']) ? responses['rejected'] : []
    // Explicit approval in a higher-precedence config file (e.g. CLAUDE_CONFIG_DIR/.claude.json) wins immediately.
    if (approved.includes(suffix)) {
      return next
    }
    if (rejected.includes(suffix)) {
      for (const name of keyNames) delete next[name]
      return next
    }
  }
  return next
}

function sameFsPath(a: string, b: string, platform: NodeJS.Platform): boolean {
  const pathApi = platform === 'win32' ? win32 : posix
  const left = pathApi.resolve(a)
  const right = pathApi.resolve(b)
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/**
 * Omit `CLAUDE_CONFIG_DIR` when it points to the default `~/.claude` directory (or is blank),
 * preserving macOS Keychain identity lookup (Claude hashes explicit `CLAUDE_CONFIG_DIR` into the Keychain service name).
 * Honors both `HOME` and Windows `USERPROFILE` overrides.
 */
export function sanitizeClaudeConfigDir(
  env: Record<string, string>,
  homeDirOrOpts?: string | { homeDir?: string | undefined; platform?: NodeJS.Platform | undefined },
  platformArg?: NodeJS.Platform,
): Record<string, string> {
  const homeDir = typeof homeDirOrOpts === 'string'
    ? homeDirOrOpts
    : (homeDirOrOpts && typeof homeDirOrOpts === 'object' && typeof homeDirOrOpts.homeDir === 'string'
        ? homeDirOrOpts.homeDir
        : homedir())
  const platform: NodeJS.Platform = platformArg
    ?? (homeDirOrOpts && typeof homeDirOrOpts === 'object' && homeDirOrOpts.platform
      ? homeDirOrOpts.platform
      : process.platform)
  const next: Record<string, string> = { ...env }
  const cfgKeys = Object.keys(next).filter((k) =>
    platform === 'win32' ? k.toUpperCase() === 'CLAUDE_CONFIG_DIR' : k === 'CLAUDE_CONFIG_DIR',
  )
  if (cfgKeys.length === 0) return next

  const pathApi = platform === 'win32' ? win32 : posix
  const envHome = readEnvCaseAware(next, 'HOME', platform)?.trim()
  const envUserProfile = platform === 'win32' ? readEnvCaseAware(next, 'USERPROFILE', platform)?.trim() : undefined
  const defaultHomes = platform === 'win32'
    ? [...new Set([envUserProfile, envHome].filter((h): h is string => Boolean(h)))]
    : [envHome || homeDir]
  if (defaultHomes.length === 0) defaultHomes.push(homeDir)
  const defaultDirs = defaultHomes.map((h) => pathApi.join(h, '.claude'))

  for (const key of cfgKeys) {
    const val = (next[key] ?? '').trim()
    if (!val || defaultDirs.some((defDir) => sameFsPath(val, defDir, platform))) {
      delete next[key]
    } else {
      next[key] = val
    }
  }
  return next
}

function baseClaudeModelId(model: string): string {
  return model.trim().replace(/\[[^\]]+\]$/u, '').toLowerCase()
}

/**
 * Select the main thread's context window from `result.modelUsage`, matching by `initModel` / root `responseModel`
 * so Haiku subagent entries never overwrite the main Opus/Sonnet context window.
 * Falls back to the first valid entry ONLY when no main-thread model key matches.
 */
export function selectMainThreadContextWindow(
  modelUsage: Record<string, unknown> | undefined,
  main: { initModel?: string | undefined; responseModel?: string | undefined } = {},
): number | undefined {
  if (!modelUsage || typeof modelUsage !== 'object') return undefined
  const entries: Array<{ key: string; window: number; bases: string[] }> = []
  for (const [key, raw] of Object.entries(modelUsage)) {
    if (!isPlainRec(raw)) continue
    const cw = raw['contextWindow']
    if (typeof cw !== 'number' || !Number.isFinite(cw) || cw <= 0) continue
    const canonical = typeof raw['canonicalModel'] === 'string' && raw['canonicalModel'].trim() ? raw['canonicalModel'].trim() : undefined
    const bases = [baseClaudeModelId(key), ...(canonical ? [baseClaudeModelId(canonical)] : [])]
    entries.push({ key, window: Math.round(cw), bases })
  }
  if (entries.length === 0) return undefined

  const initModel = main.initModel?.trim() || undefined
  const responseModel = main.responseModel?.trim() || undefined
  const matchingInit = initModel && responseModel
    ? (baseClaudeModelId(initModel) === baseClaudeModelId(responseModel) ? initModel : undefined)
    : initModel

  // 1. Exact init key match (preserves `[1m]` vs 200k distinction on identical base models)
  if (matchingInit) {
    const exact = entries.find((e) => e.key === matchingInit)
    if (exact) return exact.window
  }
  // 2. Exact response model match
  if (responseModel) {
    const exactResp = entries.find((e) => e.key === responseModel)
    if (exactResp) return exactResp.window
  }
  // 3. Base model match on responseModel or initModel
  const preferredBase = responseModel ? baseClaudeModelId(responseModel) : matchingInit ? baseClaudeModelId(matchingInit) : undefined
  if (preferredBase) {
    const baseMatches = entries.filter((e) => e.bases.includes(preferredBase))
    if (baseMatches.length > 0) {
      return baseMatches.reduce((best, cur) => (cur.window > best ? cur.window : best), baseMatches[0]!.window)
    }
  }
  // 4. Unmatched fallback: first valid entry
  return entries[0]!.window
}

async function withinBudget<T>(pending: Promise<T>, budgetMs: number, signal?: AbortSignal): Promise<T | undefined> {
  if (budgetMs <= 0 || signal?.aborted) return undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const timeout = new Promise<undefined>((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout(undefined), budgetMs)
    timer.unref?.()
    if (signal) {
      onAbort = () => resolveTimeout(undefined)
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
  try {
    return await Promise.race([pending, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}

function normalizeRemoteBinKeyPart(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return 'claude'
  if (trimmed === '/') return '/'
  return trimmed.replace(/\/+$/u, '')
}

interface BinaryFacts {
  version?: string
  rawVersion?: string
  expiresAt?: number
  refusedFlags: Set<string>
}

const capCustomParserIds = new WeakMap<Function, number>()
let nextCapCustomParserId = 1

function resolveTargetCustomParser(
  target: Pick<ClaudeCapabilityTarget, 'versionPattern' | 'customParser'>,
): ((raw: string) => string | undefined) | undefined {
  return target.customParser ?? compileVersionPattern(target.versionPattern)
}

function customParserKeySuffix(
  target: Pick<ClaudeCapabilityTarget, 'versionPattern' | 'customParser'>,
): string {
  const parser = resolveTargetCustomParser(target)
  if (!parser) {
    return target.versionPattern?.trim() ? `|vp=${target.versionPattern.trim()}` : ''
  }
  let id = capCustomParserIds.get(parser)
  if (id === undefined) {
    id = nextCapCustomParserId++
    capCustomParserIds.set(parser, id)
  }
  return `|cp=${id}`
}

/**
 * Multi-version Claude Code CLI capability tracker:
 *  - Tracks binary-fingerprinted local versions and 5-minute TTL remote versions (`remote.id:bin`).
 *  - Accepts live version updates from `detect()` and `system/init.claude_code_version`.
 *  - Evaluates version-gated features within a strict budget (`'supported' | 'unsupported' | 'unknown'`).
 *  - Learns reactive stderr/exit refusals (`unknown option`, enterprise `managed-mcp.json`,
 *    `disableSideloadFlags`, root bypass refusal, `dontAsk`, and `cliTooOld` model gates).
 */
export class ClaudeCliCapabilities {
  private readonly now: () => number
  private readonly remoteTtlMs: number
  private readonly sideloadTtlMs: number
  private readonly hostFlagTtlMs: number
  private readonly managedMcpFile: string | undefined
  private readonly byBin = new Map<string, BinaryFacts>()
  private readonly binHostKeys = new Map<string, string>()
  private readonly enterpriseMcpHosts = new Map<string, number>()
  private readonly rootBypassRefusedHosts = new Map<string, number>()
  private readonly sideloadRefusals = new Map<string, Map<string, number>>()
  private readonly probeFailures = new Map<string, { at: number; hostKey: string; message: string; status?: string | undefined }>()
  private readonly inFlightProbes = new Map<string, Promise<string | undefined>>()

  constructor(opts: ClaudeCliCapabilitiesOptions = {}) {
    this.now = opts.now ?? (() => Date.now())
    this.remoteTtlMs = opts.remoteTtlMs ?? DEFAULT_REMOTE_TTL_MS
    this.sideloadTtlMs = opts.sideloadTtlMs ?? DEFAULT_SIDELOAD_TTL_MS
    this.hostFlagTtlMs = opts.hostFlagTtlMs ?? DEFAULT_HOST_FLAG_TTL_MS
    this.managedMcpFile = opts.managedMcpFile
  }

  private setBoundedHostFlag(map: Map<string, number>, hostKey: string): void {
    const exp = this.now() + this.hostFlagTtlMs
    map.delete(hostKey)
    map.set(hostKey, exp)
    while (map.size > MAX_HOST_FLAGS) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  private hasValidHostFlag(map: Map<string, number>, hostKey: string): boolean {
    const exp = map.get(hostKey)
    if (exp === undefined) return false
    if (this.now() >= exp) {
      map.delete(hostKey)
      return false
    }
    return true
  }

  /** Effective path to enterprise `managed-mcp.json` (honoring any test override). */
  managedMcpFilePath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
    return this.managedMcpFile ?? claudeManagedMcpFilePath(env, platform)
  }

  private sideloadScopeKey(configDir?: string, hostKey?: string): string {
    const scopedDir = configDir?.trim() || 'default'
    const host = hostKey?.trim() || 'local'
    return `${host}\0${scopedDir}`
  }

  private resolveHostKey(binKey?: string, hostKey?: string): string {
    const explicit = hostKey?.trim()
    if (explicit) return explicit
    if (binKey) {
      const remembered = this.binHostKeys.get(binKey)
      if (remembered) return remembered
    }
    return 'local'
  }

  private rememberBinHost(binKey: string, hostKey: string): void {
    this.binHostKeys.delete(binKey)
    this.binHostKeys.set(binKey, hostKey)
    while (this.binHostKeys.size > MAX_BIN_FACTS * 2) {
      const oldest = this.binHostKeys.keys().next().value
      if (oldest === undefined) break
      this.binHostKeys.delete(oldest)
    }
  }

  private touchBin(binKey: string): BinaryFacts {
    let facts = this.byBin.get(binKey)
    if (!facts) {
      facts = { refusedFlags: new Set<string>() }
    } else {
      this.byBin.delete(binKey)
    }
    this.byBin.set(binKey, facts)
    while (this.byBin.size > MAX_BIN_FACTS) {
      const oldest = this.byBin.keys().next().value
      if (oldest === undefined) break
      this.byBin.delete(oldest)
    }
    return facts
  }

  private getValidFacts(binKey: string): BinaryFacts | undefined {
    const facts = this.byBin.get(binKey)
    if (!facts) return undefined
    if (facts.expiresAt !== undefined && this.now() >= facts.expiresAt) {
      this.byBin.delete(binKey)
      return undefined
    }
    return facts
  }

  private readonly dynamicBinKeys = new Set<string>()

  private markDynamicBinKey(binKey: string): void {
    this.dynamicBinKeys.delete(binKey)
    this.dynamicBinKeys.add(binKey)
    while (this.dynamicBinKeys.size > MAX_BIN_FACTS * 2) {
      const oldest = this.dynamicBinKeys.values().next().value
      if (oldest === undefined) break
      this.dynamicBinKeys.delete(oldest)
    }
  }

  /** Clear cached binary facts and host-scoped refusal flags on explicit force recheck. */
  clearForForceRecheck(hostKey = 'local', binKey?: string): void {
    if (binKey) {
      this.byBin.delete(binKey)
      this.probeFailures.delete(binKey)
    } else {
      this.byBin.clear()
      this.probeFailures.clear()
    }
    this.enterpriseMcpHosts.delete(hostKey)
    this.rootBypassRefusedHosts.delete(hostKey)
    const hostPrefix = `${hostKey}\0`
    for (const k of [...this.sideloadRefusals.keys()]) {
      if (k.startsWith(hostPrefix)) this.sideloadRefusals.delete(k)
    }
  }

  /** Derive a fingerprint-backed key for local binaries (or `remote.id:bin[|args=...]` for SSH remotes). */
  async resolveBinKey(target: ClaudeCapabilityTarget): Promise<string | undefined> {
    if (target.binKey) {
      const host = target.hostKey ?? target.remote?.id
      if (host) this.rememberBinHost(target.binKey, host)
      return target.binKey
    }
    const parserSuffix = customParserKeySuffix(target)
    if (target.remote) {
      const remoteBin = normalizeRemoteBinKeyPart(target.binPath ?? target.command ?? 'claude')
      const argsSuffix = target.prefixArgs && target.prefixArgs.length > 0
        ? `|args=${target.prefixArgs.join('\0')}`
        : ''
      const key = `${target.remote.id}:${remoteBin}${argsSuffix}${parserSuffix}`
      this.rememberBinHost(key, target.hostKey ?? target.remote.id)
      return key
    }
    const binPath = target.binPath ?? (target.command ? resolveClaudeLocalBin(target.command, target.env) : undefined)
    if (!binPath) return undefined
    const fp = await statExecutableFingerprint(binPath, { bypassCache: target.bypassFingerprintCache === true })
    let key = fp ? fp.stamp : binPath
    if (fp?.dynamicShim) {
      // Dynamic version-manager shims (mise/asdf/volta/fnm) have a static file stamp whose resolved
      // CLI version depends on project cwd (.tool-versions/mise.toml) and env overrides.
      const envEntries = target.env
        ? Object.entries(target.env)
            .filter(([k]) => /^(?:PATH|MISE_|ASDF_|VOLTA_|FNM_|NVM_|NODENV_|CLAUDE_)/i.test(k))
            .sort(([a], [b]) => a.localeCompare(b))
        : []
      const envHash = envEntries.length > 0
        ? createHash('sha256').update(JSON.stringify(envEntries)).digest('hex').slice(0, 12)
        : ''
      key = `${key}|shim|cwd=${target.cwd ?? ''}|env=${envHash}`
    }
    if (target.prefixArgs && target.prefixArgs.length > 0) {
      const extraParts: string[] = []
      for (const arg of target.prefixArgs) {
        // When a wrapper script (e.g. fake CLI under `node <script>`) rides in prefixArgs,
        // include its BigInt fingerprint so in-place script rewrites immediately invalidate cached facts.
        const argFp = await statExecutableFingerprint(arg, { bypassCache: target.bypassFingerprintCache === true })
        extraParts.push(argFp ? argFp.stamp : arg)
      }
      key = `${key}|args=${extraParts.join('\0')}`
    }
    if (parserSuffix) {
      key = `${key}${parserSuffix}`
    }
    if (fp?.dynamicShim) {
      this.markDynamicBinKey(key)
    }
    return key
  }

  /** Record a version learned from `detect()` or live `system/init.claude_code_version`. */
  recordObservedVersion(
    binKey: string,
    version: string,
    opts?: { ttlMs?: number | undefined; rawVersion?: string | undefined; command?: string | undefined; customParser?: ((raw: string) => string | undefined) | undefined },
  ): string | undefined {
    if (!binKey || !version) return undefined
    const parsed = opts?.customParser?.(version)
      ?? parseClaudeCliVersion(version, opts?.command ? { command: opts.command } : undefined)
      ?? extractStrictSemver(version)
    if (!parsed) return undefined
    const facts = this.touchBin(binKey)
    // If an in-place upgrade changed the version under a non-fingerprinted key (e.g. SSH remote or dynamic shim),
    // clear prior refused flags so the upgraded binary never inherits stale negative verdicts.
    if (facts.version !== undefined && facts.version !== parsed) {
      facts.refusedFlags.clear()
    }
    facts.version = parsed
    this.probeFailures.delete(binKey)
    if (opts?.rawVersion) facts.rawVersion = opts.rawVersion
    const effectiveTtlMs = opts?.ttlMs !== undefined && Number.isFinite(opts.ttlMs) && opts.ttlMs > 0
      ? opts.ttlMs
      : this.dynamicBinKeys.has(binKey)
        ? DYNAMIC_SHIM_VERSION_TTL_MS
        : undefined
    if (effectiveTtlMs !== undefined) {
      facts.expiresAt = this.now() + effectiveTtlMs
    } else {
      delete facts.expiresAt
    }
    return parsed
  }

  getCachedVersion(binKey: string): string | undefined {
    return this.getValidFacts(binKey)?.version
  }

  /** Record a reactively refused CLI option or control capability against `binKey`. */
  recordFlagRefusal(binKey: string | undefined, option: string): void {
    const clean = option.trim()
    if (!binKey || !clean) return
    const facts = this.touchBin(binKey)
    if (facts.expiresAt === undefined && this.dynamicBinKeys.has(binKey)) {
      facts.expiresAt = this.now() + DYNAMIC_SHIM_VERSION_TTL_MS
    }
    facts.refusedFlags.add(clean)
    facts.refusedFlags.add(clean.toLowerCase())
  }

  isFlagRefused(binKey: string | undefined, option: string, configDir?: string, hostKey?: string): boolean {
    const normalized = option.trim()
    const lower = normalized.toLowerCase()
    if (binKey) {
      const facts = this.getValidFacts(binKey)
      if (facts && (facts.refusedFlags.has(normalized) || facts.refusedFlags.has(lower))) {
        return true
      }
    }
    const effectiveHost = this.resolveHostKey(binKey, hostKey)
    if (this.hasSideloadRefusal(configDir, normalized, effectiveHost)) {
      return true
    }
    return false
  }

  isEnterpriseManagedMcpRefused(hostKey = 'local', opts?: { checkLocalFile?: boolean | undefined }): boolean {
    if (this.hasValidHostFlag(this.enterpriseMcpHosts, hostKey)) return true
    if (hostKey === 'local' && opts?.checkLocalFile !== false) {
      return hasEnterpriseManagedMcpFile({ ...(this.managedMcpFile ? { filePath: this.managedMcpFile } : {}) })
    }
    return false
  }

  isRootBypassRefused(hostKey = 'local'): boolean {
    return this.hasValidHostFlag(this.rootBypassRefusedHosts, hostKey)
  }

  hasSideloadRefusal(configDir: string | undefined, option?: string, hostKey = 'local'): boolean {
    const scopeKey = this.sideloadScopeKey(configDir, hostKey)
    const map = this.sideloadRefusals.get(scopeKey)
    if (!map) return false
    const now = this.now()
    for (const [opt, exp] of [...map]) {
      if (now >= exp) map.delete(opt)
    }
    if (map.size === 0) {
      this.sideloadRefusals.delete(scopeKey)
      return false
    }
    if (!option) return true
    return map.has(option) || map.has(option.toLowerCase())
  }

  /** Synchronous fast-path feature check against already-observed version and refusals. */
  checkFeatureSync(feature: ClaudeCliFeature, binKey: string | undefined, configDir?: string, hostKey?: string): ClaudeFeatureSupport {
    const effectiveHost = this.resolveHostKey(binKey, hostKey)
    const optNames = CLAUDE_FEATURE_OPTION_NAMES[feature]
    for (const opt of optNames) {
      if (this.isFlagRefused(binKey, opt, configDir, effectiveHost)) return 'unsupported'
    }
    if (!binKey) return 'unknown'
    const version = this.getCachedVersion(binKey)
    if (!version) return 'unknown'
    return hasReachedCliVersion(version, CLAUDE_CLI_FEATURE_FLOORS[feature]) ? 'supported' : 'unsupported'
  }

  /** Probe local or remote CLI version within a bounded wait budget; failed probes are never cached. */
  async probeVersionForTarget(
    target: ClaudeCapabilityTarget,
    budgetMs = 1_500,
  ): Promise<{ version?: string; binKey?: string }> {
    const deadline = this.now() + budgetMs
    const binKey = await withinBudget(this.resolveBinKey(target), budgetMs, target.signal)
    if (!binKey) return {}
    const cached = this.getCachedVersion(binKey)
    if (cached) return { version: cached, binKey }
    if (target.startProbe === false || target.signal?.aborted) return { binKey }

    let running = this.inFlightProbes.get(binKey)
    if (!running) {
      const effectiveHost = this.resolveHostKey(binKey, target.hostKey ?? target.remote?.id)
      const recordProbeFailure = (message: string, status?: string): void => {
        const cleanMsg = redactDiagnosticText(message, 300)
        this.probeFailures.delete(binKey)
        this.probeFailures.set(binKey, {
          at: this.now(),
          hostKey: effectiveHost,
          message: cleanMsg || 'Claude CLI version probe failed',
          ...(status ? { status } : {}),
        })
        while (this.probeFailures.size > MAX_BIN_FACTS) {
          const oldest = this.probeFailures.keys().next().value
          if (oldest === undefined) break
          this.probeFailures.delete(oldest)
        }
        target.diagnostics?.record(
          'claude_version_probe_failed',
          'warn',
          cleanMsg || 'Claude CLI version probe failed',
          { hostKey: effectiveHost, ...(status ? { status } : {}) },
        )
      }
      const customParser = resolveTargetCustomParser(target)
      const promise = (async (): Promise<string | undefined> => {
        try {
          if (target.remote) {
            const remoteBin = target.binPath ?? (target.command ? await target.remote.which(target.command) : undefined)
            if (!remoteBin) return undefined
            const probed = await probeRemoteCliVersion({
              remote: target.remote,
              agentId: 'claude',
              executable: remoteBin,
              ...(target.versionArgs && target.versionArgs.length > 0 ? { versionArgs: target.versionArgs } : {}),
              ...(target.prefixArgs && target.prefixArgs.length > 0 ? { prefixArgs: target.prefixArgs } : {}),
              ...(customParser ? { customParser } : {}),
              ...(target.env ? { env: target.env } : {}),
              ...(target.cwd ? { cwd: target.cwd } : {}),
              timeoutMs: 8_000,
            })
            if (!probed.ok || !probed.parsedVersion) {
              recordProbeFailure(
                `Remote Claude CLI version probe failed (${probed.status})${probed.exitCode !== undefined && probed.exitCode !== null ? ` [exit ${probed.exitCode}]` : ''}`,
                probed.status,
              )
              return undefined
            }
            this.recordObservedVersion(binKey, probed.parsedVersion, {
              ttlMs: this.remoteTtlMs,
              rawVersion: probed.rawVersion,
              command: remoteBin,
              ...(customParser ? { customParser } : {}),
            })
            return probed.parsedVersion
          }
          const binPath = target.binPath ?? (target.command ? resolveClaudeLocalBin(target.command, target.env) : undefined)
          if (!binPath) return undefined
          const probed = await probeCliVersion({
            agentId: 'claude',
            executable: binPath,
            ...(target.versionArgs && target.versionArgs.length > 0 ? { versionArgs: target.versionArgs } : {}),
            ...(target.prefixArgs && target.prefixArgs.length > 0 ? { prefixArgs: target.prefixArgs } : {}),
            ...(customParser ? { customParser } : {}),
            ...(target.env ? { env: target.env } : {}),
            ...(target.cwd ? { cwd: target.cwd } : {}),
            timeoutMs: 8_000,
            bypassCache: target.bypassFingerprintCache === true,
          })
          if (!probed.ok || !probed.parsedVersion) {
            recordProbeFailure(
              `Claude CLI version probe failed (${probed.status})${probed.exitCode !== undefined && probed.exitCode !== null ? ` [exit ${probed.exitCode}]` : ''}`,
              probed.status,
            )
            return undefined
          }
          if (probed.fingerprint?.dynamicShim) {
            this.markDynamicBinKey(binKey)
          }
          this.recordObservedVersion(binKey, probed.parsedVersion, {
            ...(probed.fingerprint?.dynamicShim ? { ttlMs: DYNAMIC_SHIM_VERSION_TTL_MS } : {}),
            rawVersion: probed.rawVersion,
            command: binPath,
            ...(customParser ? { customParser } : {}),
          })
          return probed.parsedVersion
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err ?? 'unknown error')
          recordProbeFailure(`Claude CLI version probe threw: ${errMsg}`, 'error')
          return undefined
        }
      })().finally(() => {
        if (this.inFlightProbes.get(binKey) === promise) {
          this.inFlightProbes.delete(binKey)
        }
      })
      running = promise
      this.inFlightProbes.set(binKey, running)
    }

    const remaining = deadline - this.now()
    if (remaining > 0) {
      await withinBudget(running, remaining, target.signal)
    }
    const version = this.getCachedVersion(binKey)
    return { ...(version ? { version } : {}), binKey }
  }

  /** Budgeted 3-valued check for an optional Claude Code CLI flag / protocol feature. */
  async checkFeature(
    feature: ClaudeCliFeature,
    target: ClaudeCapabilityTarget,
    budgetMs = 1_500,
  ): Promise<ClaudeFeatureSupport> {
    const deadline = this.now() + budgetMs
    const binKey = await withinBudget(this.resolveBinKey(target), budgetMs, target.signal)
    if (!binKey) return 'unknown'
    const hostKey = this.resolveHostKey(binKey, target.hostKey ?? target.remote?.id)
    // Reactive refusals short-circuit immediately without waiting for any probe.
    const optNames = CLAUDE_FEATURE_OPTION_NAMES[feature]
    for (const opt of optNames) {
      if (this.isFlagRefused(binKey, opt, target.configDir, hostKey)) return 'unsupported'
    }
    const cached = this.getCachedVersion(binKey)
    if (cached) {
      return hasReachedCliVersion(cached, CLAUDE_CLI_FEATURE_FLOORS[feature]) ? 'supported' : 'unsupported'
    }
    if (target.startProbe === false || target.signal?.aborted) return 'unknown'
    const remaining = deadline - this.now()
    if (remaining > 0) {
      await this.probeVersionForTarget({ ...target, binKey }, remaining)
    }
    return this.checkFeatureSync(feature, binKey, target.configDir, hostKey)
  }

  /**
   * Learn reactive refusals from CLI stderr / startup error messages and classify version-gated model errors.
   * Never logs secrets; stores only flag names / host keys / configDir TTLs.
   */
  observeExit(
    stderrOrError: string | Error,
    ctx: { binKey?: string | undefined; configDir?: string | undefined; hostKey?: string | undefined } = {},
  ): ClaudeExitObservation {
    const text = typeof stderrOrError === 'string' ? stderrOrError : stderrOrError.message
    const obs: ClaudeExitObservation = {}
    if (!text) return obs
    const hostKey = this.resolveHostKey(ctx.binKey, ctx.hostKey)
    if (ctx.binKey && ctx.hostKey) {
      this.rememberBinHost(ctx.binKey, ctx.hostKey)
    }

    const unknownFlag = extractUnknownCliFlag(text)
    if (unknownFlag) {
      obs.unknownFlag = unknownFlag
      if (ctx.binKey) {
        this.recordFlagRefusal(ctx.binKey, unknownFlag)
      }
    }

    if (ENTERPRISE_MCP_REFUSAL_RE.test(text)) {
      obs.enterpriseManagedMcp = true
      this.setBoundedHostFlag(this.enterpriseMcpHosts, hostKey)
    }

    const sideloadMatch = MANAGED_SIDELOAD_REFUSAL_RE.exec(text)
    if (sideloadMatch?.[1]) {
      const options = sideloadMatch[1]
        .split(SIDELOAD_SPLIT_RE)
        .map((s) => s.trim())
        .filter(Boolean)
      if (options.length > 0) {
        obs.sideloadRefusedOptions = options
        this.recordSideloadRefusal(this.sideloadScopeKey(ctx.configDir, hostKey), options)
      }
    } else if (GENERIC_SIDELOAD_REFUSAL_RE.test(text)) {
      const options = ['--plugin-dir', '--mcp-config', 'CLAUDE_CODE_PLUGIN_DIRS']
      obs.sideloadRefusedOptions = options
      this.recordSideloadRefusal(this.sideloadScopeKey(ctx.configDir, hostKey), options)
    }

    if (ROOT_BYPASS_REFUSAL_RE.test(text)) {
      obs.rootBypassRefused = true
      this.setBoundedHostFlag(this.rootBypassRefusedHosts, hostKey)
    }

    if (DONT_ASK_INVALID_RE.test(text)) {
      obs.dontAskInvalid = true
      if (ctx.binKey) {
        this.recordFlagRefusal(ctx.binKey, 'dontAsk')
      }
    }

    const tooOldMatch = CLI_TOO_OLD_MODEL_RE.exec(text)
    if (tooOldMatch?.[1]) {
      obs.cliTooOld = { requiredVersion: tooOldMatch[1] }
    }

    return obs
  }

  private recordSideloadRefusal(scopeKey: string, options: readonly string[]): void {
    const expiresAt = this.now() + this.sideloadTtlMs
    let map = this.sideloadRefusals.get(scopeKey)
    if (!map) {
      map = new Map<string, number>()
    } else {
      this.sideloadRefusals.delete(scopeKey)
    }
    this.sideloadRefusals.set(scopeKey, map)
    while (this.sideloadRefusals.size > MAX_SIDELOAD_SCOPES) {
      const oldest = this.sideloadRefusals.keys().next().value
      if (oldest === undefined) break
      this.sideloadRefusals.delete(oldest)
    }
    for (const opt of options) {
      map.set(opt, expiresAt)
      map.set(opt.toLowerCase(), expiresAt)
    }
  }

  /** Non-secret structured snapshot of cached binary versions, refused flags, and active host/org refusals. */
  snapshot(): ClaudeCapabilitiesSnapshot {
    const now = this.now()
    const binaries: Array<{ key: string; version?: string; refusedFlags: string[] }> = []
    for (const [key, facts] of [...this.byBin.entries()]) {
      if (facts.expiresAt !== undefined && now >= facts.expiresAt) {
        this.byBin.delete(key)
        continue
      }
      const uniqueFlags = [...new Set([...facts.refusedFlags].map((f) => f.toLowerCase()))].sort()
      binaries.push({
        key,
        ...(facts.version ? { version: facts.version } : {}),
        refusedFlags: uniqueFlags,
      })
    }
    const enterpriseMcpHosts: string[] = []
    for (const [host, exp] of [...this.enterpriseMcpHosts.entries()]) {
      if (now >= exp) this.enterpriseMcpHosts.delete(host)
      else enterpriseMcpHosts.push(host)
    }
    const rootBypassRefusedHosts: string[] = []
    for (const [host, exp] of [...this.rootBypassRefusedHosts.entries()]) {
      if (now >= exp) this.rootBypassRefusedHosts.delete(host)
      else rootBypassRefusedHosts.push(host)
    }
    const sideloadRefusals: Array<{ scope: string; options: string[] }> = []
    for (const [scope, map] of [...this.sideloadRefusals.entries()]) {
      for (const [opt, exp] of [...map.entries()]) {
        if (now >= exp) map.delete(opt)
      }
      if (map.size === 0) {
        this.sideloadRefusals.delete(scope)
        continue
      }
      const opts = [...new Set([...map.keys()].map((o) => o.toLowerCase()))].sort()
      sideloadRefusals.push({ scope, options: opts })
    }
    return { binaries, enterpriseMcpHosts, rootBypassRefusedHosts, sideloadRefusals }
  }

  /** Structured non-secret runtime diagnostics derived from observed capability refusals. */
  diagnostics(binKey?: string, hostKey?: string): CliDiagnostic[] {
    const snap = this.snapshot()
    const out: CliDiagnostic[] = []
    const effectiveHost = hostKey ?? (binKey ? this.binHostKeys.get(binKey) : undefined)
    const now = this.now()

    const relevantBins = binKey
      ? snap.binaries.filter((b) => b.key === binKey)
      : snap.binaries
    const refusedFlags = [...new Set(relevantBins.flatMap((b) => b.refusedFlags))].sort()
    if (refusedFlags.length > 0) {
      out.push({
        code: 'claude_flags_refused',
        level: 'info',
        message: `Claude CLI refused optional flags: ${refusedFlags.join(', ')}`.slice(0, 300),
        at: now,
        detail: { refusedFlags },
      })
    }

    const relevantEnterpriseHosts = effectiveHost
      ? snap.enterpriseMcpHosts.filter((h) => h === effectiveHost)
      : snap.enterpriseMcpHosts
    if (relevantEnterpriseHosts.length > 0) {
      out.push({
        code: 'claude_enterprise_managed_mcp',
        level: 'info',
        message: 'Enterprise managed-mcp.json detected; omitted --strict-mcp-config and applied scoped tool filtering.',
        at: now,
        detail: { hosts: [...relevantEnterpriseHosts] },
      })
    }

    const relevantRootHosts = effectiveHost
      ? snap.rootBypassRefusedHosts.filter((h) => h === effectiveHost)
      : snap.rootBypassRefusedHosts
    if (relevantRootHosts.length > 0) {
      out.push({
        code: 'claude_root_bypass_refused',
        level: 'warn',
        message: 'Claude CLI refused --dangerously-skip-permissions as root; degraded to acceptEdits.',
        at: now,
        detail: { hosts: [...relevantRootHosts] },
      })
    }

    const relevantSideload = effectiveHost
      ? snap.sideloadRefusals.filter((s) => s.scope.startsWith(`${effectiveHost}\0`))
      : snap.sideloadRefusals
    const refusedSideloadOpts = [...new Set(relevantSideload.flatMap((s) => s.options))].sort()
    if (refusedSideloadOpts.length > 0) {
      out.push({
        code: 'claude_sideload_refused',
        level: 'warn',
        message: `Organization policy (disableSideloadFlags) disabled: ${refusedSideloadOpts.join(', ')}`.slice(0, 300),
        at: now,
        detail: { options: refusedSideloadOpts },
      })
    }

    const relevantProbeFailures = [...this.probeFailures.entries()]
      .filter(([key, f]) => {
        if (binKey && key !== binKey) return false
        if (effectiveHost && f.hostKey !== effectiveHost) return false
        return true
      })
    const latestProbeFailure = relevantProbeFailures.at(-1)?.[1]
    if (latestProbeFailure) {
      out.push({
        code: 'claude_version_probe_failed',
        level: 'warn',
        message: latestProbeFailure.message,
        at: latestProbeFailure.at,
        detail: {
          hostKey: latestProbeFailure.hostKey,
          ...(latestProbeFailure.status ? { status: latestProbeFailure.status } : {}),
        },
      })
    }

    return out
  }

  /** Reset all cached versions, refusals, and host flags. */
  clear(): void {
    this.byBin.clear()
    this.dynamicBinKeys.clear()
    this.binHostKeys.clear()
    this.enterpriseMcpHosts.clear()
    this.rootBypassRefusedHosts.clear()
    this.sideloadRefusals.clear()
    this.probeFailures.clear()
    this.inFlightProbes.clear()
  }
}
