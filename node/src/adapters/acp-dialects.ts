/**
 * Declarative ACP launch registry, multi-agent dialect hooks, and user-defined custom ACP agents.
 * Adapted from Orca's `src/main/acp/launch/acp-launch-registry.ts` and `src/main/acp/acp-dialects/`
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 *
 * Adding a new ACP-compliant coding agent is a declarative entry here instead of a bespoke adapter file.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AgentModeDecl, ExecutorNativeCapabilities } from '@anywhereai/protocol'
import {
  cleanEnv,
  getCachedShellSearchDirs,
  getCommonSearchDirs,
  resolveSpawnLaunch,
  stripAnsiAndCr,
  windowsLocalAppDataBinDirectories,
} from './env.ts'
import {
  STRUCTURED_EXTENDABLE_IDS,
  applyProfileToAcpSpec,
  buildDeclarativeAuthParser,
  isBundledDshRuntimeCommand,
  isBundledDshRuntimePath,
  resolveVersionedAcpSpec,
  validateAgentProfilePatch,
  validateVersionRules,
  type AgentCapabilityOverrides,
  type AgentProfileConfig,
  type AgentProfileVersionRule,
  type DeclarativeAuthCheck,
  type DeclarativeFullAccessMode,
  type ResolvedStructuredProfile,
} from './agent-profiles.ts'
import type { ModelInfo, PermissionTier, RemoteSpawnTransport } from './types.ts'
import { mergeOpenCodeConfigJson } from './cli-specs.ts'
import {
  cursorMinimumVersion,
  normalizeCursorCliVersion,
  parseAntigravityCliVersion,
  type AgentCliMinimumVersionPolicy,
} from './cli-version.ts'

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

export interface AcpRpcRequester {
  request(method: string, params?: unknown, opts?: { timeoutMs?: number }): Promise<unknown>
}

export interface AcpTransformedCatalog {
  models: ModelInfo[]
  model?: string
  effort?: string
}

export interface AcpDialectHooks {
  /** Normalize vendor-specific `tool_call_update.rawOutput` fields (e.g. OpenCode metadata.{exit,output}, Antigravity combinedOutput). */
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
  /**
   * Whether the platform may approve ACP `kind: read|search|think` permission requests without asking.
   * Defaults to true: a lookup is never worth blocking a turn on; set false for an agent whose "read"
   * kind can still mutate something.
   */
  autoApproveReadTools?: boolean
  /** True when a `session/request_permission` payload is actually a user question (never auto-approve even in full mode). */
  isQuestionPermission?(params: Record<string, unknown>): boolean
  /** True when a `session/request_permission` payload carries a vendor security warning that MUST require human approval even in full mode. */
  requireHumanApproval?(params: Record<string, unknown>): boolean
  /** Vendor-specific incoming JSON-RPC request settler (e.g. Cursor `cursor/create_plan`, Qwen `craft/drainMidTurnQueue`, Devin cloudSetup reject). */
  settleRequest?(
    method: string,
    params: Record<string, unknown> | undefined,
  ):
    | { readonly handled: true; readonly result: unknown; readonly text?: string | undefined }
    | { readonly handled: true; readonly reject: { readonly code: number; readonly message: string } }
    | undefined
  /** Map AnywhereAI permission tiers (`read` / `write` / `full`) to the agent's native ACP mode ids. */
  permissionModes?: AcpPermissionModes
  /** Platform-managed full-access mode appended to advertised modes when full access uses a wire mode + platform auto-approval (e.g. Antigravity `turbo`). */
  fullAccessMode?: AgentModeDecl & { wireModeId?: string; fallbackWireModeIds?: readonly string[] }
  /** Native modes reported statically before a session opens (prevents duplicate Plan buttons on cold draft screens). */
  defaultModes?: readonly AgentModeDecl[]
  /** Slash command names filtered out of `available_commands_update` (e.g. `logout` on shared host accounts, `/clear` breaking history). */
  withheldCommands?: readonly string[]
  /** Alternative slash command for compaction when the agent does not use `/compact` (e.g. `/compress`). */
  compactCommand?: string
  /** Group or enrich flat raw ACP model lists (e.g. Antigravity `<family>-<effort>` -> model + efforts[]). */
  transformModels?(models: readonly ModelInfo[], currentModelId?: string): AcpTransformedCatalog
  /** Translate a UI `(model, effort)` selection back to the ACP wire model ID when effort is encoded in model IDs. */
  resolveWireModel?(
    model: string,
    effort: string | undefined,
    rawModels: readonly ModelInfo[],
  ): { modelId: string; separateEffort: boolean } | undefined
  /** Fallback ACP configOption id for reasoning effort when the session's `configOptions` do not advertise one (default `'thought_level'`). */
  effortConfigId?: string
  /** Session-free RPC model discovery run right after `initialize` (e.g. Cursor `cursor/list_available_models`, Grok `x.ai/models/list`). */
  probeInitializeCatalog?(
    init: Record<string, unknown> | undefined,
    rpc: AcpRpcRequester,
  ): Promise<AcpTransformedCatalog | undefined>
  /** True when the CLI drops non-text prompt blocks even if it advertises image support (e.g. Cline 3.0.75). */
  dropsPromptImages?: boolean
  /** Reclassify vendor `-32000` errors that are NOT authentication failures (e.g. Kiro non-auth model errors). */
  nonAuthServerError?(err: { code?: number; message?: string; data?: unknown }): boolean
  /** True when the CLI omits `mcpCapabilities` during `initialize` yet still accepts HTTP MCP servers (e.g. Hermes, Droid). */
  supportsHttpMcpWhenUnadvertised?: boolean
  /** True when the CLI ignores `mcpServers` supplied on `session/new` (e.g. Devin, Auggie, Cline). */
  botToolsOff?: boolean
  /** True when the CLI requires absolute paths for stdio MCP commands (e.g. DSH, Qoder-CN). */
  absoluteMcpCommands?: boolean
  /** Build vendor-specific `_meta` for system prompts/rules on `session/new` vs reopen (`isNewSession === false`). */
  systemPromptMeta?(
    prompt: string,
    isNewSession: boolean,
    initCaps?: Record<string, unknown>,
  ): Record<string, unknown> | undefined
  /** JSON-RPC method used for live mid-turn steering (e.g. `'_session/steering'`, `'mcode/session/steer'`, `'session/steer'`). */
  steerMethod?: string
  /** Probe `session/steer({})` at handshake: `-32602` proves `>= 2.134.0` steering, `-32601` degrades cleanly (CodeBuddy). */
  probeSteerRpc?: boolean
  /** True when a mode switch failed only because a turn is running and should be deferred until turn end (Hermes `-32603`). */
  modeChangeBusy?(err: { code?: number; message?: string }): boolean
  /** True when `session/load`/`session/resume` failed because the session belongs to another folder and should retry via `session/list`. */
  sessionInOtherFolder?(err: { code?: number; message?: string; data?: unknown }): boolean
  /** True when an error or notice proves the session is permanently poisoned and cannot continue (Antigravity 1.5.31 media budget exceeded). */
  isPoisonedSessionError?(err: { code?: number; message?: string; data?: unknown }): boolean
  /** True when the CLI concatenates adjacent prompt text blocks without whitespace (Antigravity 1.5.25). */
  gluesTextBlocks?: boolean
  /** True when leading `/cmd` tokens inside injected context blocks must be escaped with `/\u200b` (Antigravity 1.5.25). */
  escapeContextCommands?: boolean
  /** True when interaction modes (`plan`/`default`) must use `session/set_mode` even though permissions use a separate `configId` (MiniMax Code). */
  useSetModeForInteraction?: boolean
  /**
   * Native JetBrains AIR fork-point support (`_meta.jetbrains.air.fork`):
   * - `true`: supported on all versions (`claude-acp`, `codex-acp`)
   * - `{ minVersion }`: supported at/above `minVersion` (e.g. Antigravity `1.5.28`).
   */
  jetbrainsAirFork?: boolean | { readonly minVersion: string }
}

export type AcpNamesakePolicy =
  | 'skip_refused_version'
  | 'exclude_antigravity_ide'
  | 'exclude_vscode_copilot'

export interface AcpProbeDiscardContext {
  sessionId: string
  homeDir: string
  commandBin?: string
  env: Record<string, string>
  remote?: RemoteSpawnTransport
}

export interface AcpAgentSpec {
  readonly id: string
  readonly name: string
  readonly command: string
  /** Alternative executable names checked in order when scanning/spawning (defaults to `[command]`). */
  readonly commands?: readonly string[]
  /** Subcommands/flags that start the CLI in stdio ACP mode. */
  readonly args: (opts: { mode?: PermissionTier; remote?: boolean; env?: Record<string, string> }) => string[]
  /** Alternative launch args tried once if primary args exit immediately with an unknown-flag error. */
  readonly fallbackArgs?: (opts: { mode?: PermissionTier; remote?: boolean; env?: Record<string, string> }) => string[]
  /** Extra args placed before `--version` (e.g. `['acp']` for Hermes so bare `--version` avoids network update checks). */
  readonly versionArgs?: readonly string[]
  /** Custom version parser for multi-line/banner CLI `--version` output. */
  readonly parseVersion?: (raw: string) => string | undefined
  /** Minimum supported CLI version policy (ascending multi-major floors or family selector function). */
  readonly minimumVersions?: AgentCliMinimumVersionPolicy
  /** Soft advisory floor below which the CLI works with caveats and surfaces an `outdated` warning. */
  readonly outdatedBelow?: string
  /** Opt out of hard minimum-version launch refusal (downgrades `too_old` to advisory `outdated`). */
  readonly ignoreMinimumVersion?: boolean
  /** Strictly refuse launch before spawning when below `minimumVersions` (default: seamless-adapt and upgrade to E_CLI_VERSION_UNSUPPORTED on failure). */
  readonly enforceMinimumVersion?: boolean
  /** True when an unrelated tool on PATH may share the same command name and exit non-zero on `--version` (e.g. FreeSurfer `dsh`). */
  readonly refusedVersionIsAnotherProgram?: boolean
  /** Declarative executable namesake / IDE shim exclusion policy when scanning or spawning. */
  readonly namesakePolicy?: AcpNamesakePolicy
  /** Scrub MSYS / Git Bash `SHELL` values on Windows before spawning (e.g. Cursor Agent). */
  readonly scrubWindowsShell?: boolean
  /** Extra environment variables required for headless ACP operation. */
  readonly env?: Record<string, string>
  /** Environment variable names to strip before launching this CLI (e.g. `COPILOT_ASSISTED_APPROVAL`). */
  readonly stripEnv?: readonly string[]
  /** Extra search directories checked in addition to PATH (e.g. `~/.opencode/bin`). */
  readonly installDirs?: (home: string, env?: NodeJS.ProcessEnv) => string[]
  /** How to discover models before opening a chat session. */
  readonly modelDiscovery?: 'initialize' | 'command' | 'session' | 'none'
  /** Allow falling back to a disposable `session/new` probe if `command`/`initialize` returned no models. */
  readonly fallbackSessionDiscovery?: boolean
  /** Args for `modelDiscovery: 'command'` (e.g. `['models']`) or CLI fallback when session probe fails. */
  readonly modelListArgs?: readonly string[]
  /** Custom parser for stdout of `modelListArgs`. */
  readonly parseModelList?: (stdout: string) => ModelInfo[]
  /** Lightweight non-interactive CLI args to check sign-in status (e.g. `['status', '--format', 'json']`). */
  readonly authCheckArgs?: readonly string[]
  /** Optional timeout (ms) for `authCheckArgs` (overrides default 5s local / 8s remote). */
  readonly authCheckTimeoutMs?: number
  /** Interpret `authCheckArgs` output (and env) into `'yes' | 'no' | 'unknown'`. */
  readonly parseAuthStatus?: (res: {
    code: number | null
    stdout: string
    stderr: string
    env?: NodeJS.ProcessEnv
  }) => 'yes' | 'no' | 'unknown'
  /** Extra CLI args pointing a temporary probe process at an isolated temp directory (e.g. `--session-dir <tmp>`). */
  readonly probeSessionArgs?: (tempDir: string) => string[]
  /** Cleanup hook executed after closing a disposable probe session for CLIs lacking ACP `session/delete`. */
  readonly discardProbeSession?: (ctx: AcpProbeDiscardContext) => Promise<void>
  /** True when the CLI persists every `session/new` and cannot delete disposable probe sessions via ACP `session/delete`. */
  readonly keepsEverySession?: boolean
  /** Custom `clientInfo` sent during `initialize`. */
  readonly clientInfo?: { name: string; version: string }
  /** Human-readable CLI login hint shown in Settings. */
  readonly loginHint?: string
  /** Exact terminal command to launch interactive login (e.g. `agy acp --login`), propagated to Web UI. */
  readonly loginCommand?: string
  /** Terminal command template to resume a session (`{{sessionId}}` placeholder), propagated to Web UI. */
  readonly resumeCommand?: string
  /** Human-readable install command / hint shown for uninstalled agents. */
  readonly installHint?: string
  /** Session interoperability characteristics with the agent's own app/CLI. */
  readonly interop?: AcpInteropInfo
  /** True for user-defined custom ACP agents. */
  readonly custom?: boolean
  /** Built-in ACP spec id this spec was derived from via `extends` (preserves dialect identity checks like `isAntigravity`). */
  readonly extendsId?: string
  /** Declarative capability overrides applied on top of runtime-detected ACP capabilities. */
  readonly capabilityOverrides?: AgentCapabilityOverrides
  /** Audited static native tool capabilities of this ACP dialect (drives adaptive Bot tool injection). */
  readonly nativeCapabilities?: ExecutorNativeCapabilities
  /** Ordered version-gated patch rules evaluated dynamically against detected/server CLI version. */
  readonly versionRules?: readonly AgentProfileVersionRule[]
  readonly dialect?: AcpDialectHooks
}

/** User-defined custom ACP agent persisted in desktop/node config. */
export interface CustomAcpAgentConfig {
  id: string
  name: string
  command: string
  commands?: string[]
  args?: string[]
  /** Optional built-in ACP dialect id to inherit hooks, auth probe, model grouping, and install dirs from. */
  extends?: string
  extraArgs?: string[]
  fullModeArgs?: string[]
  fallbackArgs?: string[]
  versionArgs?: string[]
  env?: Record<string, string>
  loginHint?: string
  loginCommand?: string
  resumeCommand?: string
  installHint?: string
  minimumVersion?: string
  minimumVersions?: string[]
  versionPattern?: string
  ignoreMinimumVersion?: boolean
  enforceMinimumVersion?: boolean
  authCheck?: DeclarativeAuthCheck
  permissionModes?: AcpPermissionModes
  fullAccessMode?: DeclarativeFullAccessMode
  defaultModes?: AgentModeDecl[]
  withheldCommands?: string[]
  compactCommand?: string
  supportsResume?: boolean
  autoApproveInFullMode?: boolean
  autoApproveReadTools?: boolean
  modelDiscovery?: 'initialize' | 'command' | 'session' | 'none'
  fallbackSessionDiscovery?: boolean
  modelListArgs?: string[]
  effortConfigId?: string
  keepsEverySession?: boolean
  clientCapabilities?: Record<string, unknown>
  capabilities?: AgentCapabilityOverrides
  versionRules?: AgentProfileVersionRule[]
}

const isRec = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

/** Strip ANSI escape codes, normalize Windows CRLF, and collapse terminal spinner `\r` overwrites. */
export function stripAnsiAndSpinner(stdout: string): string {
  return stripAnsiAndCr(stdout)
}

function scanBalancedJsonObjectEnd(lines: readonly string[], startIdx: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  let sawOpen = false
  for (let idx = startIdx; idx < lines.length; idx++) {
    const line = lines[idx] ?? ''
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!
      if (inString) {
        if (escaped) {
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (ch === '"') {
          inString = false
        }
        continue
      }
      if (ch === '"') {
        inString = true
      } else if (ch === '{') {
        depth++
        sawOpen = true
      } else if (ch === '}') {
        depth--
        if (sawOpen && depth === 0) {
          return idx
        }
      }
    }
    escaped = false
  }
  // Unterminated JSON block: avoid swallowing subsequent models.
  return startIdx
}

/**
 * Parse `opencode models` / `opencode models --verbose` / `kilo models` / `mimo models` stdout into `ModelInfo[]`.
 * Gracefully handles both plain line listings and `--verbose` JSON metadata blocks following each model ID.
 */
export function parseLineModelListing(stdout: string): ModelInfo[] {
  const seen = new Set<string>()
  const out: ModelInfo[] = []
  const lines = stripAnsiAndCr(stdout).split(/\r?\n/)

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? ''
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith('─') || line.startsWith('Available')) continue
    if (line.startsWith('{') || line.startsWith('}') || line.startsWith('[') || line.startsWith(']') || line.startsWith('"')) {
      continue
    }
    // Strip MiMo's ` — window ...` suffix before taking the leading model ID token.
    const head = line.split(' — ')[0]?.trim() ?? ''
    const token = head.split(/\s+/)[0]
    if (!token || token.length > 200 || !/^[A-Za-z0-9._:@/-]+$/.test(token)) continue

    let metaName: string | undefined
    let efforts: string[] | undefined
    let defaultEffort: string | undefined
    const nextTrimmed = (lines[i + 1] ?? '').trim()
    if (nextTrimmed.startsWith('{')) {
      const start = i + 1
      const end = scanBalancedJsonObjectEnd(lines, start)
      const jsonText = lines.slice(start, end + 1).join('\n')
      i = end
      if (jsonText.length <= 256 * 1024) {
        try {
          const parsed: unknown = JSON.parse(jsonText)
          if (isRec(parsed)) {
            const rawName = typeof parsed['name'] === 'string' && parsed['name'].trim() ? parsed['name'].trim() : undefined
            const slash = token.indexOf('/')
            if (rawName) {
              metaName = slash > 0 ? `${token.slice(0, slash)}/${rawName}` : rawName
            }
            if (isRec(parsed['variants'])) {
              const keys = Object.keys(parsed['variants']).filter((k) => k.trim().length > 0)
              if (keys.length > 0) {
                efforts = keys
                defaultEffort = keys.includes('default') ? 'default' : keys[0]
              }
            }
          }
        } catch {
          // Malformed metadata JSON still preserves the model ID itself.
        }
      }
    }

    if (seen.has(token)) continue
    seen.add(token)
    out.push({
      id: token,
      name: metaName ?? token,
      ...(efforts ? { efforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    })
  }
  return out
}

/** Parse `qwen --list-models` stdout (`Display Name (provider/model)`, `model-id (default)`, or bare `model-id`). */
export function parseQwenModelListing(stdout: string): ModelInfo[] {
  const seen = new Set<string>()
  const out: ModelInfo[] = []
  for (const rawLine of stripAnsiAndSpinner(stdout).split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line || line === 'MODEL' || /^-+$/.test(line) || /^available\b/i.test(line)) continue
    let isDefault = false
    const defMatch = /^(.*\S)\s+\((?:default|current)\)$/i.exec(line)
    if (defMatch) {
      isDefault = true
      line = defMatch[1]!.trim()
    }
    const paren = /^(.*\S)\s+\(([^()\s]+)\)$/.exec(line)
    if (paren) {
      const label = paren[1]!.trim()
      const id = paren[2]!.trim()
      if (!id || id.startsWith('-') || id.endsWith('…') || seen.has(id)) continue
      seen.add(id)
      out.push({ id, name: label || id, ...(isDefault ? { default: true } : {}) })
      continue
    }
    if (/\s/.test(line) || line.startsWith('-') || line.endsWith('…') || /[:.,;]$/.test(line)) continue
    if (seen.has(line)) continue
    seen.add(line)
    out.push({ id: line, name: line, ...(isDefault ? { default: true } : {}) })
  }
  return out
}

/**
 * Merge a default `OPENCODE_CONFIG_CONTENT` JSON patch (e.g. `{ compaction: { background: false } }`
 * for OpenCode >= 2.3.1) into any user-supplied `OPENCODE_CONFIG_CONTENT` without clobbering user
 * fields or corrupting JSONC / non-JSON values.
 */
export function mergeOpenCodeConfigContent(existing: string | undefined, patchJson: string): string {
  return mergeOpenCodeConfigJson(existing, patchJson, { mode: 'preserve-existing' })
}

// ── Antigravity (`agy`) model grouping, listing & probe session cleanup (adapted from Orca) ───────────────────────
const AGY_EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const AGY_COLON_LEVEL_SUFFIX = /^(.+):(none|minimal|low|medium|high|xhigh|max)$/i
const AGY_HYPHEN_LEVEL_SUFFIX = /^(.+)-(none|minimal|low|medium|high|xhigh|max)$/i
const AGY_PLACEHOLDER_MODEL_RE = /^MODEL_PLACEHOLDER_[A-Za-z0-9_]+$/
const AGY_MEDIA_BUDGET_RE = /\bmediaresolve:\s*request inline media budget exceeded\b/i
const AGY_SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const AGY_DB_SUFFIXES = ['.db', '.db-wal', '.db-shm', '.db-journal'] as const

export function isAntigravityPlaceholderModelId(id: string): boolean {
  return AGY_PLACEHOLDER_MODEL_RE.test(id.trim())
}

function parseAntigravityLevelId(
  id: string,
): { family: string; separator: ':' | '-'; level: (typeof AGY_EFFORT_ORDER)[number] } | undefined {
  const colon = AGY_COLON_LEVEL_SUFFIX.exec(id)
  if (colon) {
    return { family: colon[1]!, separator: ':', level: colon[2]!.toLowerCase() as (typeof AGY_EFFORT_ORDER)[number] }
  }
  const hyphen = AGY_HYPHEN_LEVEL_SUFFIX.exec(id)
  if (hyphen) {
    return { family: hyphen[1]!, separator: '-', level: hyphen[2]!.toLowerCase() as (typeof AGY_EFFORT_ORDER)[number] }
  }
  return undefined
}

function stripAntigravityFamilyLabel(name: string, family: string, separator: ':' | '-', level: string): string {
  const strippedParen = name.replace(/\s*\([^()]+\)$/, '').trim()
  if (strippedParen !== name.trim() && strippedParen) return strippedParen
  if (separator === ':') {
    const suffix = `:${level}`
    if (strippedParen.toLowerCase().endsWith(suffix)) {
      const base = strippedParen.slice(0, -suffix.length).trim()
      if (base) return base
    }
  }
  return strippedParen || family
}

/**
 * Group Antigravity's flat `<family>-<level>` and gateway `<family>:<level>` model lists into clean
 * model families with `efforts[]`, filtering out internal `MODEL_PLACEHOLDER_*` enums.
 * Matching Orca's `antigravityModelChoices` / `ANTIGRAVITY_MODEL_VARIANT_FAMILIES`:
 *  - Gateway `<family>:<level>` collapses whenever 2+ colon variants exist (even if `<family>` is also listed).
 *  - Built-in `<family>-<level>` collapses whenever 2+ hyphen variants exist and `<family>` is not itself a model.
 *  - Standalone models stay ungrouped.
 */
export function groupAntigravityModels(
  rawModels: readonly ModelInfo[],
  currentModelId?: string,
): AcpTransformedCatalog {
  const filtered = rawModels.filter((m) => !isAntigravityPlaceholderModelId(m.id))
  const ids = new Set(filtered.map((m) => m.id))
  const colonVariants = new Map<string, Map<string, ModelInfo>>()
  const hyphenVariants = new Map<string, Map<string, ModelInfo>>()

  for (const m of filtered) {
    const parsed = parseAntigravityLevelId(m.id)
    if (!parsed) continue
    const target = parsed.separator === ':' ? colonVariants : hyphenVariants
    let variants = target.get(parsed.family)
    if (!variants) {
      variants = new Map()
      target.set(parsed.family, variants)
    }
    if (!variants.has(parsed.level)) variants.set(parsed.level, m)
  }

  const groupedColon = new Set<string>()
  for (const [family, variants] of colonVariants) {
    if (variants.size > 1) groupedColon.add(family)
  }
  const groupedHyphen = new Set<string>()
  for (const [family, variants] of hyphenVariants) {
    if (!groupedColon.has(family) && !ids.has(family) && variants.size > 1) {
      groupedHyphen.add(family)
    }
  }

  let currentModel = currentModelId && !isAntigravityPlaceholderModelId(currentModelId) ? currentModelId : undefined
  let currentEffort: string | undefined
  if (currentModel) {
    const cm = parseAntigravityLevelId(currentModel)
    if (cm) {
      if (cm.separator === ':' && groupedColon.has(cm.family)) {
        currentModel = cm.family
        currentEffort = cm.level
      } else if (cm.separator === '-' && groupedHyphen.has(cm.family)) {
        currentModel = cm.family
        currentEffort = cm.level
      }
    }
  }

  const emitted = new Set<string>()
  const out: ModelInfo[] = []
  for (const m of filtered) {
    const parsed = parseAntigravityLevelId(m.id)
    // A gateway family's bare base ID row (e.g. `gw/model` alongside `gw/model:low`/`gw/model:high`)
    // collapses into the single grouped family entry so the picker never renders duplicate IDs.
    if (!parsed && groupedColon.has(m.id)) {
      if (emitted.has(m.id)) continue
      emitted.add(m.id)
      const variants = colonVariants.get(m.id)!
      const efforts = AGY_EFFORT_ORDER.filter((lvl) => variants.has(lvl))
      const defaultEffort =
        (currentModel === m.id && currentEffort && efforts.includes(currentEffort as (typeof AGY_EFFORT_ORDER)[number])
          ? currentEffort
          : undefined)
        ?? (efforts.includes('high') ? 'high' : efforts.includes('medium') ? 'medium' : efforts[0])
      out.push({
        id: m.id,
        name: m.name || m.id,
        efforts: [...efforts],
        ...(defaultEffort ? { defaultEffort } : {}),
      })
      continue
    }

    const isGroupedColon = Boolean(parsed && parsed.separator === ':' && groupedColon.has(parsed.family))
    const isGroupedHyphen = Boolean(parsed && parsed.separator === '-' && groupedHyphen.has(parsed.family))
    if (parsed && (isGroupedColon || isGroupedHyphen)) {
      const family = parsed.family
      if (emitted.has(family)) continue
      emitted.add(family)
      const variants = (isGroupedColon ? colonVariants : hyphenVariants).get(family)!
      const efforts = AGY_EFFORT_ORDER.filter((lvl) => variants.has(lvl))
      const baseName = stripAntigravityFamilyLabel(m.name ?? m.id, family, parsed.separator, parsed.level)
      const defaultEffort =
        (currentModel === family && currentEffort && efforts.includes(currentEffort as (typeof AGY_EFFORT_ORDER)[number])
          ? currentEffort
          : undefined)
        ?? (efforts.includes('high') ? 'high' : efforts.includes('medium') ? 'medium' : efforts[0])
      out.push({
        id: family,
        name: baseName,
        efforts: [...efforts],
        ...(defaultEffort ? { defaultEffort } : {}),
      })
    } else {
      if (emitted.has(m.id)) continue
      emitted.add(m.id)
      out.push({ ...m })
    }
  }

  return {
    models: out,
    ...(currentModel ? { model: currentModel } : {}),
    ...(currentEffort ? { effort: currentEffort } : {}),
  }
}

/** Resolve UI `(model, effort)` back to Antigravity's wire model ID (`<family>:<level>` or `<family>-<level>`). */
export function resolveAntigravityWireModel(
  model: string,
  effort: string | undefined,
  rawModels: readonly ModelInfo[],
): { modelId: string; separateEffort: boolean } | undefined {
  const usable = rawModels.filter((m) => !isAntigravityPlaceholderModelId(m.id))
  const byId = new Set(usable.map((m) => m.id))
  const byLower = new Map<string, string>()
  for (const m of usable) {
    const lower = m.id.toLowerCase()
    if (!byLower.has(lower)) byLower.set(lower, m.id)
  }
  const lookup = (candidate: string): string | undefined =>
    byId.has(candidate) ? candidate : byLower.get(candidate.toLowerCase())

  const normEffort = effort?.trim().toLowerCase()
  if (normEffort) {
    const colonCand = lookup(`${model}:${normEffort}`)
    if (colonCand) return { modelId: colonCand, separateEffort: false }
    const hyphenCand = lookup(`${model}-${normEffort}`)
    if (hyphenCand) return { modelId: hyphenCand, separateEffort: false }
  }
  const exact = lookup(model)
  if (exact) return { modelId: exact, separateEffort: false }
  for (const pref of ['high', 'medium', 'low', 'xhigh', 'max', 'minimal', 'none'] as const) {
    const colonCand = lookup(`${model}:${pref}`)
    if (colonCand) return { modelId: colonCand, separateEffort: false }
    const hyphenCand = lookup(`${model}-${pref}`)
    if (hyphenCand) return { modelId: hyphenCand, separateEffort: false }
  }
  const modelLower = model.toLowerCase()
  const anyVariant = usable.find((m) => {
    const lower = m.id.toLowerCase()
    return lower.startsWith(`${modelLower}:`) || lower.startsWith(`${modelLower}-`)
  })
  if (anyVariant) return { modelId: anyVariant.id, separateEffort: false }
  return { modelId: model, separateEffort: false }
}

/** Parse `agy models` stdout (`<id>   <Name>` or `<id>\t<Name>`) into grouped `ModelInfo[]`. */
export function parseAgyModelListing(stdout: string): ModelInfo[] {
  return groupAntigravityModels(parseRawAgyModelListing(stdout)).models
}

/** Keep the exact wire IDs for session/set_model, even when the picker groups variants. */
export function parseRawAgyModelListing(stdout: string): ModelInfo[] {
  const seen = new Set<string>()
  const raw: ModelInfo[] = []
  for (const rawLine of stripAnsiAndSpinner(stdout).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || /^fetching\b/i.test(line)) continue
    const match = /^([A-Za-z0-9._:@/-]+)(?:\t+|\s{2,})(.+)$/.exec(line)
    if (!match) continue
    const id = match[1]!.trim()
    const name = match[2]!.trim()
    if (!id || !name || isAntigravityPlaceholderModelId(id) || seen.has(id)) continue
    seen.add(id)
    raw.push({ id, name })
  }
  return raw
}

/**
 * Choose which `--app-data-dir` `agy acp` should use so AnywhereAI and Antigravity Desktop natively share
 * the exact same conversation store (`~/.gemini/antigravity`) whenever Antigravity Desktop is present.
 * Respects explicit `AGY_APP_DATA_DIR` overrides and avoids touching local `homedir()` for remote SSH spawns.
 */
export function resolveAntigravityAppDataDir(opts: {
  homeDir?: string | undefined
  remote?: boolean | undefined
  env?: Record<string, string> | undefined
} = {}): string | undefined {
  const fromEnv = opts.env?.['AGY_APP_DATA_DIR']?.trim()
    || (!opts.remote ? process.env['AGY_APP_DATA_DIR']?.trim() : undefined)
  if (fromEnv) return fromEnv
  if (opts.remote) return undefined
  const home = opts.homeDir ?? opts.env?.['HOME']?.trim() ?? homedir()
  if (existsSync(join(home, '.gemini', 'antigravity'))) {
    return 'antigravity'
  }
  return undefined
}

/**
 * Clean up an ephemeral `agy acp` listing session once closed, matching Orca's `discardAgyListingSession`.
 * Because local model/command probes run with `--app-data-dir antigravity-cli`, Antigravity Desktop's
 * `~/.gemini/antigravity` summaries index is never polluted with 0-step probe rows.
 */
export async function discardAgyListingSession(ctx: AcpProbeDiscardContext): Promise<void> {
  if (!AGY_SESSION_UUID.test(ctx.sessionId)) return
  const appDataDirs = [...new Set([
    'antigravity-cli',
    ...(ctx.env['AGY_APP_DATA_DIR']?.trim() ? [ctx.env['AGY_APP_DATA_DIR'].trim()] : []),
  ])]
  if (ctx.remote) {
    const safeDirs = appDataDirs.filter((d) => d !== '.' && d !== '..' && /^[A-Za-z0-9._-]+$/.test(d))
    if (safeDirs.length === 0) return
    const cmds = safeDirs.map((dirName) => {
      const base = `"$HOME/.gemini/${dirName}"`
      const files = AGY_DB_SUFFIXES.map((suffix) => `${base}/conversations/${ctx.sessionId}${suffix}`).join(' ')
      return `rm -rf ${files} ${base}/brain/${ctx.sessionId} ${base}/annotations/${ctx.sessionId}.pbtxt`
    })
    await ctx.remote.exec({ command: '/bin/sh', args: ['-c', cmds.join('; ')], timeoutMs: 10_000 }).catch(() => undefined)
    return
  }
  for (const dirName of appDataDirs) {
    const appData = join(ctx.homeDir, '.gemini', dirName)
    const convBase = join(appData, 'conversations', ctx.sessionId)
    if (!(await stat(`${convBase}.db`).catch(() => null))) continue
    await Promise.all([
      ...AGY_DB_SUFFIXES.map((suffix) => rm(`${convBase}${suffix}`, { force: true }).catch(() => undefined)),
      rm(join(appData, 'brain', ctx.sessionId), { recursive: true, force: true }).catch(() => undefined),
      rm(join(appData, 'annotations', `${ctx.sessionId}.pbtxt`), { force: true }).catch(() => undefined),
    ])
  }
}

/** Delete an ephemeral Hermes probe session via `hermes sessions delete --yes <id>`. */
export async function discardHermesListingSession(ctx: AcpProbeDiscardContext): Promise<void> {
  if (!ctx.commandBin || !ctx.sessionId) return
  if (ctx.remote) {
    await ctx.remote.exec({
      command: ctx.commandBin,
      args: ['sessions', 'delete', '--yes', ctx.sessionId],
      env: ctx.env,
      timeoutMs: 10_000,
    }).catch(() => undefined)
    return
  }
  await new Promise<void>((resolve) => {
    try {
      const launch = resolveSpawnLaunch(ctx.commandBin!, ['sessions', 'delete', '--yes', ctx.sessionId])
      const child = spawn(launch.file, launch.args, {
        env: launch.env ? { ...ctx.env, ...launch.env } : ctx.env,
        stdio: 'ignore',
        windowsHide: true,
        ...(launch.options ?? {}),
      })
      const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } resolve() }, 10_000)
      timer.unref?.()
      child.once('error', () => { clearTimeout(timer); resolve() })
      child.once('close', () => { clearTimeout(timer); resolve() })
    } catch {
      resolve()
    }
  })
}

/** Parse `kiro-cli chat --list-models --format json` output (adapted from Orca). */
export function parseKiroModelListing(stdout: string): ModelInfo[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stripAnsiAndSpinner(stdout).trim())
  } catch {
    return []
  }
  if (!isRec(parsed) || !Array.isArray(parsed['models'])) return []
  const out: ModelInfo[] = []
  const seen = new Set<string>()
  for (const item of parsed['models']) {
    if (!isRec(item) || typeof item['model_id'] !== 'string' || !item['model_id'].trim()) continue
    const id = item['model_id'].trim()
    if (seen.has(id)) continue
    seen.add(id)
    const name = typeof item['model_name'] === 'string' && item['model_name'].trim() && item['model_name'].trim() !== id
      ? item['model_name'].trim()
      : id
    out.push({ id, name })
  }
  return out
}

/** Parse `cursor-agent models` stdout (`<id> - <Display Name> (current, default)`) into `ModelInfo[]`. */
export function parseCursorModelListing(stdout: string): ModelInfo[] {
  const seen = new Set<string>()
  const out: ModelInfo[] = []
  for (const rawLine of stripAnsiAndSpinner(stdout).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || /^(?:available models|loading|no models|tip:|not logged in|authentication required)/i.test(line)) continue
    const match = /^([A-Za-z0-9._:@/-]+)\s+-\s+(.+)$/.exec(line)
    if (!match) continue
    const id = match[1]!.trim()
    if (!id || id.length > 200 || seen.has(id)) continue
    seen.add(id)
    const rawRest = match[2]!.trim()
    const tagMatch = /\s*\(([^()]+)\)\s*$/.exec(rawRest)
    const tags = tagMatch ? tagMatch[1]!.toLowerCase().split(',').map((t) => t.trim()) : []
    const isDefault = tags.includes('current') || tags.includes('default')
    const name = (tagMatch && (tags.includes('current') || tags.includes('default'))
      ? rawRest.slice(0, tagMatch.index).trim()
      : rawRest) || id
    out.push({ id, name, ...(isDefault ? { default: true } : {}) })
  }
  return out
}

/** Interpret `cursor-agent status --format json` (or text fallback) into `'yes' | 'no' | 'unknown'`. */
export function parseCursorAuthStatus(res: {
  code: number | null
  stdout: string
  stderr: string
  env?: NodeJS.ProcessEnv
}): 'yes' | 'no' | 'unknown' {
  if (res.env?.['CURSOR_API_KEY']?.trim() || res.env?.['CURSOR_AUTH_TOKEN']?.trim()) return 'yes'
  const cleanOut = stripAnsiAndSpinner(res.stdout).trim()
  if (cleanOut.startsWith('{')) {
    try {
      const parsed = JSON.parse(cleanOut) as unknown
      if (isRec(parsed)) {
        if (parsed['isAuthenticated'] === true || parsed['status'] === 'authenticated') return 'yes'
        if (parsed['isAuthenticated'] === false || parsed['status'] === 'unauthenticated') return 'no'
      }
    } catch { /* fall back to text inspection */ }
  }
  const combined = `${cleanOut}\n${stripAnsiAndSpinner(res.stderr)}`
  if (/not logged in|unauthenticated|authentication required/i.test(combined)) return 'no'
  if (/logged in as|login successful/i.test(combined)) return 'yes'
  return 'unknown'
}

/** Interpret `codebuddy auth status` output into `'yes' | 'no' | 'unknown'`. */
export function parseCodeBuddyAuthStatus(res: {
  code: number | null
  stdout: string
  stderr: string
}): 'yes' | 'no' | 'unknown' {
  const combined = `${stripAnsiAndSpinner(res.stdout)}\n${stripAnsiAndSpinner(res.stderr)}`.trim()
  if (/authentication required|not logged in|please use \/login|unauthenticated/i.test(combined)) return 'no'
  if (res.code === 0 && combined.length > 0 && /logged in|authenticated|email|account|user/i.test(combined)) return 'yes'
  return 'unknown'
}

const AGY_AUTH_TRANSIENT_RE = /tls handshake timeout|timed?\s*out|econnrefused|econnreset|enotfound|eai_again|network\s+error|socket hang up|502\b|503\b|504\b/i
const AGY_AUTH_SIGNED_OUT_RE = /please sign in|launch the cli without arguments to sign in|not logged in|authentication required|unauthenticated|invalid.*token|expired.*token/i

/** Interpret `agy models` output into `'yes' | 'no' | 'unknown'` without false-negative demotions on network errors. */
export function parseAntigravityAuthStatus(res: {
  code: number | null
  stdout: string
  stderr: string
  env?: NodeJS.ProcessEnv
}): 'yes' | 'no' | 'unknown' {
  const cleanOut = stripAnsiAndSpinner(res.stdout).trim()
  const cleanErr = stripAnsiAndSpinner(res.stderr).trim()
  const combined = `${cleanOut}\n${cleanErr}`.trim()
  if (combined && AGY_AUTH_SIGNED_OUT_RE.test(combined)) return 'no'
  if (res.code !== 0 && combined && AGY_AUTH_TRANSIENT_RE.test(combined)) return 'unknown'
  if (res.code === 0 && parseAgyModelListing(cleanOut).length > 0) return 'yes'
  return 'unknown'
}

function stripSpecEnvKeys(
  env: Record<string, string>,
  stripEnv: readonly string[] | undefined,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (!stripEnv || stripEnv.length === 0) return env
  const out = { ...env }
  if (platform === 'win32') {
    const lowerSet = new Set(stripEnv.map((k) => k.toLowerCase()))
    for (const k of Object.keys(out)) {
      if (lowerSet.has(k.toLowerCase())) delete out[k]
    }
  } else {
    for (const k of stripEnv) {
      delete out[k]
    }
  }
  return out
}

/** Run an ACP spec's non-interactive auth check (local or over SSH remote transport). */
export async function probeAcpAuthStatus(
  spec: AcpAgentSpec | undefined,
  bin: string,
  opts: { env?: Record<string, string>; remote?: RemoteSpawnTransport; timeoutMs?: number; platform?: NodeJS.Platform } = {},
): Promise<'yes' | 'no' | 'unknown'> {
  if (!spec?.authCheckArgs || spec.authCheckArgs.length === 0 || !spec.parseAuthStatus) return 'unknown'
  const timeoutMs = opts.timeoutMs ?? spec.authCheckTimeoutMs ?? (opts.remote ? 8_000 : 5_000)
  const platform = opts.platform ?? process.platform
  if (opts.remote) {
    const remoteEnv = opts.env ? stripSpecEnvKeys(opts.env, spec.stripEnv, platform) : undefined
    try {
      const res = await opts.remote.exec({
        command: bin,
        args: [...spec.authCheckArgs],
        ...(remoteEnv ? { env: remoteEnv } : {}),
        timeoutMs,
      })
      return spec.parseAuthStatus({ code: res.code, stdout: res.stdout, stderr: res.stderr, ...(remoteEnv ? { env: remoteEnv } : {}) })
    } catch {
      return 'unknown'
    }
  }
  const env = stripSpecEnvKeys(cleanEnv(process.env, opts.env ?? {}, platform), spec.stripEnv, platform)
  try {
    const fast = spec.parseAuthStatus({ code: null, stdout: '', stderr: '', env })
    if (fast !== 'unknown') return fast
  } catch { /* fall through to CLI probe */ }
  const authCheckArgs = spec.authCheckArgs
  return new Promise<'yes' | 'no' | 'unknown'>((resolve) => {
    try {
      const launch = resolveSpawnLaunch(bin, authCheckArgs)
      const execEnv = stripSpecEnvKeys(launch.env ? { ...env, ...launch.env } : env, spec.stripEnv, platform)
      execFile(
        launch.file,
        launch.args,
        { encoding: 'utf8', timeout: timeoutMs, env: execEnv, windowsHide: true, ...(launch.options ?? {}) },
        (err, stdout, stderr) => {
          const code = err === null
            ? 0
            : typeof (err as { code?: unknown }).code === 'number'
              ? (err as { code: number }).code
              : null
          try {
            resolve(spec.parseAuthStatus!({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), env: execEnv }))
          } catch {
            resolve('unknown')
          }
        },
      )
    } catch {
      resolve('unknown')
    }
  })
}

/** Run a structured profile's declarative `authCheck` (local or over SSH remote transport). */
export async function probeStructuredProfileAuth(
  profile: Pick<ResolvedStructuredProfile, 'id' | 'name' | 'authCheck'> | undefined,
  bin: string,
  opts: { env?: Record<string, string>; remote?: RemoteSpawnTransport; timeoutMs?: number; platform?: NodeJS.Platform } = {},
): Promise<'yes' | 'no' | 'unknown' | undefined> {
  const authCheck = profile?.authCheck
  if (!authCheck || !Array.isArray(authCheck.args) || authCheck.args.length === 0) return undefined
  const synthSpec: AcpAgentSpec = {
    id: profile.id,
    name: profile.name || profile.id,
    command: bin,
    args: () => [],
    authCheckArgs: authCheck.args,
    ...(authCheck.timeoutMs !== undefined ? { authCheckTimeoutMs: authCheck.timeoutMs } : {}),
    parseAuthStatus: buildDeclarativeAuthParser(authCheck),
  }
  return probeAcpAuthStatus(synthSpec, bin, opts)
}

/** Session-free Cursor model catalog via `cursor/list_available_models` (adapted from Orca). */
export async function readCursorModelCatalog(
  _init: Record<string, unknown> | undefined,
  rpc: AcpRpcRequester,
): Promise<AcpTransformedCatalog | undefined> {
  try {
    const reply = await rpc.request('cursor/list_available_models', {}, { timeoutMs: 12_000 })
    if (!isRec(reply) || !Array.isArray(reply['models'])) return undefined
    const models: ModelInfo[] = []
    for (const raw of reply['models']) {
      if (!isRec(raw) || typeof raw['value'] !== 'string' || !raw['value']) continue
      const id = raw['value']
      const name = typeof raw['name'] === 'string' && raw['name'] ? raw['name'] : id
      let efforts: string[] | undefined
      let defaultEffort: string | undefined
      if (Array.isArray(raw['configOptions'])) {
        for (const opt of raw['configOptions']) {
          if (!isRec(opt)) continue
          const cat = typeof opt['category'] === 'string' ? opt['category'] : typeof opt['id'] === 'string' ? opt['id'] : ''
          if (cat !== 'thought_level' && cat !== 'effort' && cat !== 'reasoning_effort') continue
          const rawOpts = Array.isArray(opt['options']) ? opt['options'] : []
          const vals = rawOpts
            .filter(isRec)
            .map((o) => (typeof o['value'] === 'string' ? o['value'] : ''))
            .filter(Boolean)
          if (vals.length > 0) {
            efforts = vals
            if (typeof opt['currentValue'] === 'string' && opt['currentValue']) {
              defaultEffort = opt['currentValue']
            }
          }
          break
        }
      }
      models.push({
        id,
        name,
        ...(efforts ? { efforts } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
      })
    }
    return models.length > 0 ? { models } : undefined
  } catch {
    return undefined
  }
}

/** Session-free Grok model catalog via `init._meta.modelState` or `x.ai/models/list` (adapted from Orca). */
export async function readGrokModelCatalog(
  init: Record<string, unknown> | undefined,
  rpc: AcpRpcRequester,
): Promise<AcpTransformedCatalog | undefined> {
  const parseModelState = (state: unknown): AcpTransformedCatalog | undefined => {
    if (!isRec(state) || !Array.isArray(state['availableModels'])) return undefined
    const models: ModelInfo[] = []
    for (const raw of state['availableModels']) {
      if (!isRec(raw)) continue
      const id = typeof raw['modelId'] === 'string' ? raw['modelId'] : typeof raw['id'] === 'string' ? raw['id'] : undefined
      if (!id) continue
      const name = typeof raw['name'] === 'string' && raw['name'] ? raw['name'] : id
      const meta = isRec(raw['_meta']) ? raw['_meta'] : undefined
      let efforts: string[] | undefined
      let defaultEffort: string | undefined
      if (meta?.['supportsReasoningEffort'] === true) {
        const rawEfforts = Array.isArray(meta['reasoningEfforts']) ? meta['reasoningEfforts'] : []
        const vals: string[] = []
        for (const e of rawEfforts) {
          if (typeof e === 'string' && e) vals.push(e)
          else if (isRec(e)) {
            const eid = typeof e['id'] === 'string' ? e['id'] : typeof e['value'] === 'string' ? e['value'] : ''
            if (eid) {
              vals.push(eid)
              if (e['default'] === true && !defaultEffort) defaultEffort = eid
            }
          }
        }
        efforts = vals.length > 0 ? vals : ['minimal', 'low', 'medium', 'high', 'xhigh']
        if (!defaultEffort && typeof meta['reasoningEffort'] === 'string' && meta['reasoningEffort']) {
          defaultEffort = meta['reasoningEffort']
        }
      }
      models.push({
        id,
        name,
        ...(efforts ? { efforts } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
      })
    }
    return models.length > 0 ? { models } : undefined
  }

  const initMeta = isRec(init?.['_meta']) ? init!['_meta'] : undefined
  const fromInit = parseModelState(initMeta?.['modelState'])
  if (fromInit) return fromInit

  try {
    const reply = await rpc.request('x.ai/models/list', {}, { timeoutMs: 12_000 })
    if (!isRec(reply) || reply['error']) return undefined
    return parseModelState(reply['result'] ?? reply)
  } catch {
    return undefined
  }
}

const OPENCODE_DIALECT: AcpDialectHooks = {
  supportsResume: true,
  autoApproveInFullMode: true,
  steerMethod: '_session/steering',
  clientCapabilities: {
    elicitation: { form: {} },
  },
  sessionInOtherFolder(err) {
    if (err.code !== -32602) return false
    if (isRec(err.data) && typeof err.data['sessionId'] === 'string' && typeof err.data['cwd'] === 'string') {
      return true
    }
    return typeof err.message === 'string' && /\b(?:cwd|directory|folder|other\s+project)\b/i.test(err.message)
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

const ANTIGRAVITY_DIALECT: AcpDialectHooks = {
  supportsResume: true,
  autoApproveInFullMode: true,
  gluesTextBlocks: true,
  escapeContextCommands: true,
  jetbrainsAirFork: { minVersion: '1.5.28' },
  clientCapabilities: {
    elicitation: { form: {} },
  },
  // Verified against agy 1.5.19/1.5.20/1.6.1 over real ACP:
  // - `write` maps to `auto` (safe commands run without prompting; falls back to `accept-edits`/`default` when
  //   `auto` is unavailable due to missing OS terminal sandbox, admin policy, or rollout gating).
  // - `full` / `turbo` combines wire mode `accept-edits` (fallback `default`) with platform-side auto-approval
  //   (`autoApproveInFullMode: true`, never auto-approving user questions), so Turbo never triggers `auto` mode's
  //   OS terminal sandbox / rollout requirement while keeping unrestricted zero-prompt execution.
  permissionModes: { read: 'default', write: 'auto', full: 'accept-edits', fullAtLaunch: true },
  fullAccessMode: {
    id: 'turbo',
    label: 'Turbo',
    description: 'Run all commands without restrictions.',
    wireModeId: 'accept-edits',
    fallbackWireModeIds: ['default'],
  },
  defaultModes: [
    { id: 'default', label: 'Default', description: 'Ask before edits and commands, per your permission settings.' },
    { id: 'accept-edits', label: 'Accept edits', description: 'Approve file edits in the workspace without asking.' },
    { id: 'auto', label: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' },
    { id: 'plan', label: 'Plan', description: 'Plan carefully before executing a task.' },
    { id: 'turbo', label: 'Turbo', description: 'Run all commands without restrictions.' },
  ],
  withheldCommands: ['logout'],
  systemPromptMeta(prompt, isNewSession, initCaps) {
    // agy persists `session/new`'s `systemPrompt.append` in its DB; resending on reopen duplicates it and busts cache.
    if (!isNewSession || !prompt.trim()) return undefined
    const meta = isRec(initCaps?.['_meta']) ? initCaps!['_meta'] : undefined
    const agyMeta = isRec(meta?.['antigravity']) ? meta!['antigravity'] : undefined
    const sp = isRec(agyMeta?.['systemPrompt']) ? agyMeta!['systemPrompt'] : undefined
    if (sp && sp['append'] === false) return undefined
    return { antigravity: { systemPrompt: { append: prompt } } }
  },
  isPoisonedSessionError(err) {
    if (typeof err.message === 'string' && AGY_MEDIA_BUDGET_RE.test(err.message)) return true
    if (typeof err.data === 'string' && AGY_MEDIA_BUDGET_RE.test(err.data)) return true
    if (isRec(err.data)) {
      if (typeof err.data['details'] === 'string' && AGY_MEDIA_BUDGET_RE.test(err.data['details'])) return true
      if (typeof err.data['message'] === 'string' && AGY_MEDIA_BUDGET_RE.test(err.data['message'])) return true
    }
    return false
  },
  normalizeToolOutput(update) {
    const raw = update['rawOutput']
    if (!isRec(raw)) return {}
    const text = typeof raw['combinedOutput'] === 'string'
      ? raw['combinedOutput']
      : typeof raw['combined_output'] === 'string'
        ? raw['combined_output']
        : typeof raw['stdout'] === 'string'
          ? raw['stdout']
          : typeof raw['output'] === 'string'
            ? raw['output']
            : undefined
    const exitCode = typeof raw['exitCode'] === 'number'
      ? raw['exitCode']
      : typeof raw['exit_code'] === 'number'
        ? raw['exit_code']
        : undefined
    return { ...(text !== undefined ? { text } : {}), ...(exitCode !== undefined ? { exitCode } : {}) }
  },
  isQuestionPermission(params) {
    const call = isRec(params['toolCall']) ? params['toolCall'] : undefined
    return typeof call?.['toolCallId'] === 'string' && call['toolCallId'].startsWith('interaction_')
  },
  requireHumanApproval(params) {
    if (isRec(params['_meta']) && Boolean(params['_meta']['agy.security.warning'])) return true
    const call = isRec(params['toolCall']) ? params['toolCall'] : undefined
    if (call && isRec(call['_meta']) && Boolean(call['_meta']['agy.security.warning'])) return true
    const opts = Array.isArray(params['options']) ? params['options'] : []
    return opts.some((o) => isRec(o) && isRec(o['_meta']) && Boolean(o['_meta']['agy.security.warning']))
  },
  transformModels: groupAntigravityModels,
  resolveWireModel: resolveAntigravityWireModel,
}

const GROK_DIALECT: AcpDialectHooks = {
  supportsResume: true,
  autoApproveInFullMode: true,
  systemPromptMeta(prompt) {
    if (!prompt.trim()) return undefined
    return { rules: prompt }
  },
  pickAuthMethod(advertised, env) {
    if (env['XAI_API_KEY']?.trim() && advertised.includes('xai.api_key')) return 'xai.api_key'
    if (advertised.includes('cached_token')) return 'cached_token'
    return undefined
  },
  probeInitializeCatalog: readGrokModelCatalog,
}

const CURSOR_DIALECT: AcpDialectHooks = {
  supportsResume: true,
  autoApproveInFullMode: true,
  // Cursor ACP (`cursor-agent 2026.12.01`) switches from exploded variant IDs to parameterized base model IDs +
  // `thought_level` / parameter configOptions only when `clientCapabilities._meta.parameterizedModelPicker === true`.
  // That matches the parameterized model IDs returned by `cursor/list_available_models`.
  clientCapabilities: {
    _meta: { parameterizedModelPicker: true },
  },
  // Verified against cursor-agent 2026.12.01 ACP: valid wire modes are strictly `agent`, `plan`, `ask`.
  // Full access (`yolo`) combines wire mode `agent` with platform-side auto-approval (`autoApproveInFullMode: true`),
  // while never auto-approving AskQuestion prompts (`cursor/ask_question` or `__ask_question_skip__` fallback).
  permissionModes: { read: 'plan', write: 'agent', full: 'agent' },
  fullAccessMode: {
    id: 'yolo',
    label: 'Full Access',
    description: 'Run tools and commands without approval prompts.',
    wireModeId: 'agent',
  },
  defaultModes: [
    { id: 'ask', label: 'Ask', description: 'Q&A mode - no edits or command execution' },
    { id: 'plan', label: 'Plan', description: 'Read-only mode for planning and designing before implementation' },
    { id: 'agent', label: 'Agent', description: 'Full agent capabilities with tool access' },
    { id: 'yolo', label: 'Full Access', description: 'Run tools and commands without approval prompts.' },
  ],
  isQuestionPermission(params) {
    const opts = Array.isArray(params['options']) ? params['options'] : []
    return opts.some((o) => isRec(o) && o['optionId'] === '__ask_question_skip__')
  },
  settleRequest(method, params) {
    if (method === 'cursor/update_todos' || method === 'cursor/task' || method === 'cursor/generate_image') {
      return { handled: true, result: {} }
    }
    if (method === 'cursor/create_plan') {
      const planText = typeof params?.['plan'] === 'string' && params['plan'].trim()
        ? params['plan'].trim()
        : typeof params?.['overview'] === 'string' && params['overview'].trim()
          ? params['overview'].trim()
          : undefined
      return {
        handled: true,
        result: { outcome: { outcome: 'accepted' } },
        ...(planText ? { text: planText } : {}),
      }
    }
    return undefined
  },
  probeInitializeCatalog: readCursorModelCatalog,
}

const GENERIC_RESUMABLE_DIALECT: AcpDialectHooks = {
  supportsResume: true,
  autoApproveInFullMode: true,
}

const CODEX_ACP_DIALECT: AcpDialectHooks = {
  ...GENERIC_RESUMABLE_DIALECT,
  // Codex ACP exposes base model IDs via `configOptions[model]` and reasoning depth via `configOptions[reasoning_effort]`
  // (while legacy `models.availableModels` / `currentModelId` may still carry composite `model[effort]` or `model/effort` IDs).
  effortConfigId: 'reasoning_effort',
  jetbrainsAirFork: true,
}

export const ACP_LAUNCH_SPECS: readonly AcpAgentSpec[] = [
  {
    id: 'gemini',
    name: 'Gemini CLI',
    command: 'gemini',
    args: ({ mode }) => ['--experimental-acp', ...(mode === 'full' ? ['--yolo'] : [])],
    fallbackArgs: ({ mode }) => ['--acp', '--approval-mode', 'default', ...(mode === 'full' ? ['--yolo'] : [])],
    env: { NO_BROWSER: 'true' },
    minimumVersions: ['0.68.0'],
    versionRules: [
      { whenVersion: '<0.68.0', args: ['--experimental-acp'], fullModeArgs: ['--yolo'], fallbackArgs: ['--acp', '--approval-mode', 'default'] },
      { whenVersion: '>=0.68.0', args: ['--acp', '--approval-mode', 'default'], fullModeArgs: ['--yolo'], fallbackArgs: ['--experimental-acp'] },
    ],
    installDirs: (h) => [join(h, '.local', 'bin'), join(h, '.gemini', 'bin')],
    modelDiscovery: 'initialize',
    fallbackSessionDiscovery: true,
    loginHint: 'Run `gemini` in terminal and sign in with your Google account or GEMINI_API_KEY',
    installHint: 'npm install -g @google/gemini-cli',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Gemini CLI' },
    nativeCapabilities: {
      nativeFs: true,
      nativeExec: true,
      nativeWeb: true,
      nativeBrowser: false,
      nativeSchedule: false,
      nativeReminder: false,
      nativeMonitor: false,
    },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      permissionModes: { read: 'plan', write: 'autoEdit', full: 'yolo', fullAtLaunch: true },
      defaultModes: [
        { id: 'default', label: 'Default' },
        { id: 'autoEdit', label: 'Auto Edit' },
        { id: 'yolo', label: 'YOLO' },
        { id: 'plan', label: 'Plan' },
      ],
    },
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    command: 'agy',
    args: ({ mode, remote, env }) => {
      const appDataDir = resolveAntigravityAppDataDir({ remote, env })
      return [
        'acp',
        ...(appDataDir ? ['--app-data-dir', appDataDir] : []),
        ...(mode === 'full' ? ['--dangerously-skip-permissions'] : []),
      ]
    },
    parseVersion: parseAntigravityCliVersion,
    minimumVersions: ['1.5.5'],
    outdatedBelow: '1.5.15',
    namesakePolicy: 'exclude_antigravity_ide',
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    installDirs: (h) => [
      join(h, '.gemini', 'bin'),
      join(h, '.gemini', 'antigravity', 'bin'),
      join(h, '.antigravity', 'antigravity', 'bin'),
      ...(process.platform === 'darwin' ? [join(h, 'Library', 'Application Support', 'Antigravity', 'bin')] : []),
      ...(process.platform === 'win32' ? windowsLocalAppDataBinDirectories(h, 'agy') : []),
      join(h, '.local', 'bin'),
    ],
    modelDiscovery: 'session',
    modelListArgs: ['models'],
    parseModelList: parseAgyModelListing,
    authCheckArgs: ['models'],
    authCheckTimeoutMs: 12_000,
    parseAuthStatus: parseAntigravityAuthStatus,
    // Keep ephemeral model/command probes in `antigravity-cli` so Antigravity Desktop's summaries DB stays spotless.
    probeSessionArgs: () => ['--app-data-dir', 'antigravity-cli'],
    discardProbeSession: discardAgyListingSession,
    keepsEverySession: true,
    loginHint: 'Run `agy` or `agy acp --login` in terminal to sign in (CLI uses its own keychain login, separate from Antigravity Desktop)',
    loginCommand: 'agy acp --login',
    resumeCommand: 'agy --conversation {{sessionId}}',
    installHint: 'Install Antigravity CLI (`agy`) from Antigravity settings (~/.gemini/bin/agy)',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Antigravity Desktop (~/.gemini/antigravity)' },
    nativeCapabilities: {
      nativeFs: true,
      nativeExec: true,
      nativeWeb: true,
      nativeBrowser: false,
      nativeSchedule: false,
      nativeReminder: false,
      nativeMonitor: false,
    },
    dialect: ANTIGRAVITY_DIALECT,
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    command: 'opencode',
    args: () => ['acp'],
    env: { OPENCODE_CLIENT: 'acp', OPENCODE_ENABLE_QUESTION_TOOL: 'false', OPENCODE_DISABLE_AUTOUPDATE: 'true' },
    minimumVersions: ['1.18.31', '2.0.14'],
    versionRules: [
      { whenVersion: '<2.0.0', modelDiscovery: 'command', modelListArgs: ['models', '--verbose'] },
      { whenVersion: '>=2.0.0', modelDiscovery: 'session' },
      { whenVersion: '>=2.3.1', env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ compaction: { background: false } }) } },
    ],
    installDirs: (h) => [join(h, '.opencode', 'bin'), join(h, '.local', 'bin')],
    modelDiscovery: 'command',
    fallbackSessionDiscovery: true,
    modelListArgs: ['models'],
    parseModelList: parseLineModelListing,
    loginHint: 'Run `opencode auth login` in terminal',
    installHint: 'curl -fsSL https://opencode.ai/install | bash',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'OpenCode' },
    nativeCapabilities: {
      nativeFs: true,
      nativeExec: true,
      nativeWeb: true,
      nativeBrowser: false,
      nativeSchedule: false,
      nativeReminder: false,
      nativeMonitor: false,
    },
    dialect: OPENCODE_DIALECT,
  },
  {
    id: 'opencode2',
    name: 'OpenCode 2',
    command: 'opencode2',
    args: () => ['acp'],
    env: { OPENCODE_CLIENT: 'acp', OPENCODE_DISABLE_AUTOUPDATE: 'true' },
    minimumVersions: ['2.0.14'],
    versionRules: [
      { whenVersion: '>=2.3.1', env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ compaction: { background: false } }) } },
    ],
    installDirs: (h) => [join(h, '.opencode', 'bin'), join(h, '.local', 'bin')],
    modelDiscovery: 'session',
    loginHint: 'Run `opencode2 auth login` in terminal',
    installHint: 'Install OpenCode 2 (`opencode2`)',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'OpenCode 2' },
    nativeCapabilities: {
      nativeFs: true,
      nativeExec: true,
      nativeWeb: true,
      nativeBrowser: false,
      nativeSchedule: false,
      nativeReminder: false,
      nativeMonitor: false,
    },
    dialect: OPENCODE_DIALECT,
  },
  {
    id: 'cursor',
    name: 'Cursor Agent',
    command: 'cursor-agent',
    args: () => ['--disable-auto-update', 'acp'],
    fallbackArgs: () => ['acp'],
    parseVersion: normalizeCursorCliVersion,
    minimumVersions: cursorMinimumVersion,
    stripEnv: ['MSYSTEM', 'EXEPATH'],
    scrubWindowsShell: true,
    installDirs: (h) => [
      join(h, '.local', 'bin'),
      join(h, '.cursor', 'bin'),
      ...(process.platform === 'darwin' ? ['/Applications/Cursor.app/Contents/Resources/app/bin'] : []),
    ],
    modelDiscovery: 'initialize',
    modelListArgs: ['models'],
    parseModelList: parseCursorModelListing,
    authCheckArgs: ['status', '--format', 'json'],
    parseAuthStatus: parseCursorAuthStatus,
    keepsEverySession: true,
    loginHint: 'Run `cursor-agent login` in terminal',
    installHint: 'curl https://cursor.com/install -fsS | bash',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'Cursor Agent' },
    nativeCapabilities: {
      nativeFs: true,
      nativeExec: true,
      nativeWeb: true,
      nativeBrowser: false,
      nativeSchedule: false,
      nativeReminder: false,
      nativeMonitor: false,
    },
    dialect: CURSOR_DIALECT,
  },
  {
    id: 'kimi',
    name: 'Kimi CLI',
    command: 'kimi',
    args: () => ['acp'],
    minimumVersions: ['2.5.0'],
    env: { KIMI_CODE_NO_AUTO_UPDATE: '1', KIMI_CLI_NO_AUTO_UPDATE: '1' },
    installDirs: (h) => [join(h, '.kimi-code', 'bin'), join(h, '.kimi', 'bin'), join(h, '.local', 'bin')],
    modelDiscovery: 'session',
    loginHint: 'Run `kimi login` in terminal',
    installHint: 'curl -L code.kimi.com/install.sh | bash',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Kimi CLI (~/.kimi-code)' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      // Kimi ACP mode semantics: `yolo` still asks before risky commands; `auto` never asks.
      permissionModes: { read: 'default', write: 'yolo', full: 'auto' },
      defaultModes: [
        { id: 'default', label: 'Default' },
        { id: 'yolo', label: 'Auto' },
        { id: 'auto', label: 'Full Access' },
      ],
    },
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy',
    command: 'codebuddy',
    commands: ['codebuddy', 'codebuddy-code'],
    args: () => ['--acp'],
    minimumVersions: ['2.121.0'],
    versionRules: [
      { whenVersion: '<2.121.0', permissionModes: { read: 'plan', write: 'acceptEdits', full: 'bypassPermissions' } },
      {
        whenVersion: '>=2.121.0',
        permissionModes: { read: 'plan', write: 'acceptEdits', full: 'fullAccess' },
        defaultModes: [
          { id: 'default', label: 'Default', description: 'Ask before edits and commands' },
          { id: 'acceptEdits', label: 'Accept Edits', description: 'Auto-approve file edits; commands still ask' },
          { id: 'plan', label: 'Plan', description: 'Read-only planning, no file changes' },
          { id: 'auto', label: 'Auto', description: 'Automatic safety approval' },
          { id: 'fullAccess', label: 'Full Access', description: 'Skip permission prompts' },
        ],
      },
    ],
    installDirs: (h) => [join(h, '.local', 'bin'), join(h, '.codebuddy', 'bin')],
    modelDiscovery: 'session',
    probeSessionArgs: () => ['--no-session-persistence'],
    authCheckArgs: ['auth', 'status'],
    parseAuthStatus: parseCodeBuddyAuthStatus,
    keepsEverySession: true,
    loginHint: 'Run `codebuddy` in terminal and use `/login` to sign in',
    installHint: 'npm install -g @tencent-ai/codebuddy-code',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'CodeBuddy (~/.codebuddy)' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      probeSteerRpc: true,
      steerMethod: 'session/steer',
      // Base fallback for unknown/<2.121.0 stays `bypassPermissions`; >=2.121.0 upgrades `full` to `fullAccess` via versionRules.
      permissionModes: { read: 'plan', write: 'acceptEdits', full: 'bypassPermissions' },
      defaultModes: [
        { id: 'default', label: 'Default', description: 'Ask before edits and commands' },
        { id: 'acceptEdits', label: 'Accept Edits', description: 'Auto-approve file edits; commands still ask' },
        { id: 'plan', label: 'Plan', description: 'Read-only planning, no file changes' },
        { id: 'auto', label: 'Auto', description: 'Automatic safety approval' },
        { id: 'bypassPermissions', label: 'Bypass Permissions', description: 'Skip permission prompts' },
      ],
      withheldCommands: ['clear', 'new', 'fork', 'branch'],
    },
  },
  {
    id: 'qwen-code',
    name: 'Qwen Code',
    command: 'qwen',
    args: () => ['--acp'],
    minimumVersions: ['0.16.0'],
    parseModelList: parseQwenModelListing,
    versionRules: [
      { whenVersion: '<0.30.8', modelDiscovery: 'none', keepsEverySession: true },
      { whenVersion: '>=0.30.8 <1.0.0-0', modelDiscovery: 'session', keepsEverySession: false },
      { whenVersion: '>=1.0.0-0', modelDiscovery: 'command', modelListArgs: ['--list-models'], keepsEverySession: false },
    ],
    installDirs: (h) => [
      join(h, '.local', 'bin'),
      join(h, '.qwen', 'bin'),
      ...(process.platform === 'win32' ? windowsLocalAppDataBinDirectories(h, 'qwen-code') : []),
    ],
    modelDiscovery: 'none',
    keepsEverySession: true,
    loginHint: 'Run `qwen` in terminal to complete authentication',
    installHint: 'npm install -g @qwen-code/qwen-code',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Qwen Code (~/.qwen)' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      isQuestionPermission(params) {
        const call = isRec(params['toolCall']) ? params['toolCall'] : undefined
        const meta = isRec(call?.['_meta']) ? call!['_meta'] : undefined
        return meta?.['qwenInteractionKind'] === 'user_question'
      },
      settleRequest(method) {
        if (method === 'craft/drainMidTurnQueue') {
          return { handled: true, result: { messages: [], hasQueuedPrompt: false } }
        }
        if (method === '_qwencode/start_turn') {
          return { handled: true, result: { accepted: true } }
        }
        return undefined
      },
      normalizeToolOutput(update) {
        const raw = update['rawOutput']
        if (!isRec(raw)) return {}
        if (raw['type'] === 'shell_result') {
          const out = typeof raw['output'] === 'string' ? raw['output'] : ''
          const err = typeof raw['error'] === 'string' && raw['error'].trim() ? raw['error'].trim() : ''
          const text = out && err ? `${out}\n${err}` : (out || err || undefined)
          const exitCode = typeof raw['exitCode'] === 'number' ? raw['exitCode'] : undefined
          return { ...(text !== undefined ? { text } : {}), ...(exitCode !== undefined ? { exitCode } : {}) }
        }
        return {}
      },
      permissionModes: { read: 'default', write: 'auto-edit', full: 'yolo' },
      defaultModes: [
        { id: 'default', label: 'Default' },
        { id: 'auto-edit', label: 'Auto Edit' },
        { id: 'auto', label: 'Auto' },
        { id: 'yolo', label: 'Full Access' },
      ],
      compactCommand: '/compress',
      withheldCommands: ['compress', 'clear', 'reset', 'new'],
    },
  },
  {
    id: 'goose',
    name: 'Goose',
    command: 'goose',
    args: () => ['acp'],
    minimumVersions: ['1.42.0'],
    installDirs: (h) => [join(h, '.local', 'bin'), join(h, '.goose', 'bin'), join(h, '.config', 'goose', 'bin')],
    modelDiscovery: 'session',
    loginHint: 'Run `goose configure` in terminal',
    installHint: 'curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Goose' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      permissionModes: { read: 'approve', write: 'smart_approve', full: 'auto' },
      defaultModes: [
        { id: 'approve', label: 'Approve' },
        { id: 'smart_approve', label: 'Smart Approve' },
        { id: 'auto', label: 'Auto' },
      ],
      withheldCommands: ['clear'],
    },
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot',
    command: 'copilot',
    args: () => ['--acp'],
    minimumVersions: ['1.0.88'],
    namesakePolicy: 'exclude_vscode_copilot',
    stripEnv: ['COPILOT_ALLOW_ALL', 'COPILOT_ASSISTED_APPROVAL'],
    versionRules: [
      { whenVersion: '<1.0.119', autoApproveInFullMode: true },
      { whenVersion: '>=1.0.119', permissionModes: { read: 'off', write: 'auto', full: 'on', configId: 'allow_all' } },
    ],
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'none',
    keepsEverySession: true,
    loginHint: 'Run `copilot login` or `gh auth login` in terminal',
    installHint: 'npm install -g @github/copilot',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'GitHub Copilot CLI' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      useSetModeForInteraction: true,
      steerMethod: '_session/steering',
      withheldCommands: ['allow-all', 'permissions', 'autopilot'],
    },
  },
  {
    id: 'grok',
    name: 'Grok',
    command: 'grok',
    args: ({ mode }) => ['agent', ...(mode === 'full' ? ['--always-approve'] : []), 'stdio'],
    env: { GROK_DISABLE_AUTOUPDATER: '1' },
    installDirs: (h, env = process.env) => [
      ...(env['GROK_HOME']?.trim() ? [join(env['GROK_HOME'].trim(), 'bin')] : []),
      join(h, '.grok', 'bin'),
      join(h, '.local', 'bin'),
    ],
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
    minimumVersions: ['3.0.66'],
    env: { CLINE_SESSION_BACKEND_MODE: 'local' },
    installDirs: (h) => [join(h, '.local', 'bin'), join(h, '.cline', 'bin')],
    modelDiscovery: 'none',
    keepsEverySession: true,
    loginHint: 'Run `cline auth` in terminal',
    installHint: 'npm install -g cline',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Cline' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      dropsPromptImages: true,
      botToolsOff: true,
    },
  },
  {
    id: 'kiro',
    name: 'Kiro CLI',
    command: 'kiro-cli',
    args: () => ['acp', '--agent-engine', 'v3', '--auth-method', 'cli'],
    fallbackArgs: () => ['acp'],
    minimumVersions: ['3.1.0'],
    installDirs: (h, env = process.env) => {
      const localAppData = Object.entries(env).find(([k]) => k.toUpperCase() === 'LOCALAPPDATA')?.[1]?.trim() || join(h, 'AppData', 'Local')
      return [
        join(h, '.local', 'bin'),
        join(h, '.kiro', 'bin'),
        ...(process.platform === 'win32'
          ? [
              join(localAppData, 'Kiro-Cli'),
              ...windowsLocalAppDataBinDirectories(h, 'kiro-cli', env),
            ]
          : []),
      ]
    },
    modelDiscovery: 'command',
    fallbackSessionDiscovery: true,
    modelListArgs: ['chat', '--list-models', '--format', 'json'],
    parseModelList: parseKiroModelListing,
    loginHint: 'Run `kiro-cli login` in terminal',
    installHint: 'Install Kiro CLI (`kiro-cli`)',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Kiro' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      // Kiro reports every model error on -32000 with data.{errorType, retryErrorType}; only ModelRegistryUnauthenticatedError is auth.
      nonAuthServerError(err) {
        if (err.code !== -32000 || !isRec(err.data)) return false
        const retryType = typeof err.data['retryErrorType'] === 'string' ? err.data['retryErrorType'] : undefined
        const errType = typeof err.data['errorType'] === 'string' ? err.data['errorType'] : undefined
        if (retryType === undefined && errType === undefined) return false
        if (errType === 'ModelRegistryUnauthenticatedError' || retryType === 'ModelRegistryUnauthenticatedError') {
          return false
        }
        return true
      },
      systemPromptMeta(prompt) {
        if (!prompt.trim()) return undefined
        return { kiro: { steering: [{ name: 'anywhereai', inclusion: 'always', content: prompt }] } }
      },
    },
  },
  {
    id: 'kilo',
    name: 'Kilo Code',
    command: 'kilo',
    commands: ['kilo', 'kilocode'],
    args: () => ['acp'],
    env: { KILO_ENABLE_QUESTION_TOOL: 'false' },
    installDirs: (h) => [join(h, '.kilo', 'bin'), join(h, '.local', 'bin')],
    modelDiscovery: 'command',
    fallbackSessionDiscovery: true,
    modelListArgs: ['models'],
    parseModelList: parseLineModelListing,
    loginHint: 'Run `kilo auth` in terminal',
    installHint: 'curl -fsSL https://kilo.ai/cli/install | bash',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Kilo Code' },
    dialect: {
      ...OPENCODE_DIALECT,
      defaultModes: [
        { id: 'code', label: 'Code' },
        { id: 'plan', label: 'Plan' },
      ],
    },
  },
  {
    id: 'mimo',
    name: 'MiMo Code',
    command: 'mimo',
    args: () => ['acp'],
    env: { MIMOCODE_ENABLE_QUESTION_TOOL: 'false' },
    installDirs: (h) => [join(h, '.mimocode', 'bin'), join(h, '.local', 'bin')],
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
    versionArgs: ['acp'],
    minimumVersions: ['0.23.0'],
    installDirs: (h, env = process.env) => [
      ...(env['HERMES_HOME']?.trim() ? [join(env['HERMES_HOME'].trim(), 'bin')] : []),
      join(h, '.hermes', 'bin'),
      join(h, '.local', 'bin'),
    ],
    modelDiscovery: 'session',
    discardProbeSession: discardHermesListingSession,
    keepsEverySession: true,
    loginHint: 'Configure Hermes CLI credentials in terminal',
    installHint: 'Install Hermes CLI (`hermes`)',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'Hermes' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      supportsHttpMcpWhenUnadvertised: true,
      isQuestionPermission(params) {
        const call = isRec(params['toolCall']) ? params['toolCall'] : undefined
        return typeof call?.['toolCallId'] === 'string' && /^(?:clarify|model-confirm)-/u.test(call['toolCallId'])
      },
      modeChangeBusy(err) {
        return err.code === -32603 && typeof err.message === 'string' && /when the session is idle/i.test(err.message)
      },
      sessionInOtherFolder(err) {
        return err.code === -32602 || err.code === -32002
      },
      permissionModes: { read: 'ask', write: 'workspace_session', full: 'session' },
      defaultModes: [
        { id: 'ask', label: 'Ask' },
        { id: 'workspace_session', label: 'Accept Edits' },
        { id: 'session', label: 'Full Access' },
      ],
      compactCommand: '/compress',
      withheldCommands: ['compress', 'reset'],
    },
  },
  {
    id: 'devin',
    name: 'Devin CLI',
    command: 'devin',
    args: () => ['acp', '--process-model', 'in-process'],
    minimumVersions: ['3000.14.30821'],
    installDirs: (h, env = process.env) => {
      const localAppData = Object.entries(env).find(([k]) => k.toUpperCase() === 'LOCALAPPDATA')?.[1]?.trim() || join(h, 'AppData', 'Local')
      return [
        join(h, '.local', 'share', 'devin', 'cli', '_versions', 'current', 'bin'),
        join(h, '.local', 'bin'),
        ...(process.platform === 'win32'
          ? [join(localAppData, 'devin', 'cli', 'bin')]
          : []),
      ]
    },
    modelDiscovery: 'session',
    loginHint: 'Run `devin login` in terminal',
    installHint: 'Install Devin CLI (`devin`)',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'Devin CLI' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      botToolsOff: true,
      clientCapabilities: { elicitation: { form: {} } },
      settleRequest(method, params) {
        if (method === 'elicitation/create' && isRec(params?.['_meta'])) {
          const hasCloudSetup = Object.keys(params!['_meta'] as Record<string, unknown>)
            .some((k) => k.startsWith('cognition.ai/cloudSetup'))
          if (hasCloudSetup) {
            return {
              handled: true,
              reject: { code: -32602, message: 'Cloud setup elicitation is not supported in this ACP host' },
            }
          }
        }
        return undefined
      },
      permissionModes: { read: 'ask', write: 'accept-edits', full: 'bypass' },
      defaultModes: [
        { id: 'ask', label: 'Ask' },
        { id: 'accept-edits', label: 'Accept Edits' },
        { id: 'smart', label: 'Smart' },
        { id: 'bypass', label: 'Full Access' },
      ],
      withheldCommands: ['ask', 'plan', 'code', 'smart', 'bypass', 'login', 'logout'],
    },
  },
  {
    id: 'droid',
    name: 'Factory Droid',
    command: 'droid',
    args: () => ['exec', '--output-format', 'acp'],
    minimumVersions: ['0.236.0'],
    env: { DROID_DISABLE_AUTO_UPDATE: 'true', FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false' },
    installDirs: (h) => [join(h, '.local', 'bin'), join(h, '.factory', 'bin')],
    modelDiscovery: 'none',
    keepsEverySession: true,
    loginHint: 'Run `droid login` in terminal',
    installHint: 'curl -fsSL https://app.factory.ai/cli | sh',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'Factory Droid' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      supportsHttpMcpWhenUnadvertised: true,
      permissionModes: { read: 'normal', write: 'auto-medium', full: 'auto-high' },
      defaultModes: [
        { id: 'normal', label: 'Default' },
        { id: 'auto-medium', label: 'Auto' },
        { id: 'auto-high', label: 'Full Access' },
      ],
    },
  },
  {
    id: 'omp',
    name: 'Oh My Pi',
    command: 'omp',
    args: () => ['acp'],
    minimumVersions: ['17.0.5'],
    env: { PI_NO_PTY: '1' },
    installDirs: (h) => [join(h, '.local', 'bin'), join(h, '.omp', 'bin')],
    modelDiscovery: 'session',
    probeSessionArgs: (dir) => ['--session-dir', dir],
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
    minimumVersions: ['1.2.0'],
    installDirs: (h) => [join(h, '.local', 'bin'), join(h, '.augment', 'bin')],
    modelDiscovery: 'session',
    probeSessionArgs: (dir) => ['--session-dir', dir],
    keepsEverySession: true,
    loginHint: 'Run `auggie login` in terminal',
    installHint: 'npm install -g @augmentcode/auggie',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'Augment Code' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      botToolsOff: true,
    },
  },
  {
    id: 'qoder',
    name: 'Qoder CLI',
    command: 'qodercli',
    commands: ['qodercli', 'qoder'],
    args: () => ['--acp'],
    installDirs: (h) => [join(h, '.local', 'bin'), join(h, '.qoder', 'bin')],
    modelDiscovery: 'initialize',
    fallbackSessionDiscovery: true,
    loginHint: 'Run `qodercli` in terminal to sign in',
    installHint: 'Install Qoder CLI (`qodercli`)',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'Qoder CLI' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      absoluteMcpCommands: true,
    },
  },
  {
    id: 'minimax-code',
    name: 'MiniMax Code',
    command: 'mcode',
    args: () => ['acp'],
    minimumVersions: ['0.8.5'],
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'initialize',
    fallbackSessionDiscovery: true,
    loginHint: 'Run `mcode` in terminal to sign in',
    installHint: 'Install MiniMax Code CLI (`mcode`)',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'MiniMax Code' },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      permissionModes: { read: 'default', write: 'auto', full: 'bypass', configId: 'permissionMode' },
      useSetModeForInteraction: true,
      steerMethod: 'mcode/session/steer',
      defaultModes: [
        { id: 'default', label: 'Default' },
        { id: 'plan', label: 'Plan' },
      ],
    },
  },
  {
    id: 'glm-cli',
    name: 'GLM Agent',
    command: 'glm-acp-agent',
    args: () => [],
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'initialize',
    fallbackSessionDiscovery: true,
    loginHint: 'Run `glm-acp-agent --setup` in terminal',
    installHint: 'Install GLM Agent (`glm-acp-agent`)',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'GLM Agent' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'mistral-vibe',
    name: 'Mistral Vibe',
    command: 'vibe-acp',
    args: () => [],
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'initialize',
    fallbackSessionDiscovery: true,
    loginHint: 'Run `vibe` in terminal to sign in',
    installHint: 'Install Mistral Vibe CLI (`vibe-acp`)',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'Mistral Vibe' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'junie',
    name: 'Junie',
    command: 'junie',
    args: () => ['--acp=true'],
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'initialize',
    fallbackSessionDiscovery: true,
    loginHint: 'Run `junie` in terminal to sign in',
    installHint: 'Install JetBrains Junie CLI (`junie`)',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'Junie' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'iflow',
    name: 'iFlow CLI',
    command: 'iflow',
    args: () => ['--experimental-acp'],
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'initialize',
    fallbackSessionDiscovery: true,
    loginHint: 'Run `iflow` in terminal to sign in',
    installHint: 'Install iFlow CLI (`iflow`)',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'iFlow CLI' },
    dialect: GENERIC_RESUMABLE_DIALECT,
  },
  {
    id: 'claude-acp',
    name: 'Claude Code (ACP)',
    command: 'claude-agent-acp',
    args: () => [],
    env: { DISABLE_AUTOUPDATER: '1' },
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'initialize',
    fallbackSessionDiscovery: true,
    loginHint: 'Uses Claude Code CLI sign-in (`claude login`)',
    installHint: 'npm install -g @zed-industries/claude-code-acp',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Claude Code (~/.claude)' },
    nativeCapabilities: {
      nativeFs: true,
      nativeExec: true,
      nativeWeb: true,
      nativeBrowser: false,
      nativeSchedule: false,
      nativeReminder: false,
      nativeMonitor: false,
    },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      jetbrainsAirFork: true,
    },
  },
  {
    id: 'codex-acp',
    name: 'Codex (ACP)',
    command: 'codex-acp',
    args: () => [],
    installDirs: (h) => [join(h, '.local', 'bin')],
    modelDiscovery: 'initialize',
    fallbackSessionDiscovery: true,
    loginHint: 'Uses Codex CLI sign-in (`codex login`)',
    installHint: 'npm install -g @zed-industries/codex-acp',
    interop: { exportToDesktop: 'native', importFromDesktop: true, storeLabel: 'Codex' },
    nativeCapabilities: {
      nativeFs: true,
      nativeExec: true,
      nativeWeb: true,
      nativeBrowser: false,
      nativeSchedule: false,
      nativeReminder: false,
      nativeMonitor: false,
    },
    dialect: CODEX_ACP_DIALECT,
  },
  {
    id: 'dsh-acp',
    name: 'DeepSeek Harness',
    command: 'dsh',
    args: () => ['--profile', 'acp'],
    minimumVersions: ['0.2.1-rc.5'],
    refusedVersionIsAnotherProgram: true,
    namesakePolicy: 'skip_refused_version',
    installDirs: (h) => [
      join(h, '.local', 'bin'),
      join(h, '.dsh', 'bin'),
      ...(process.platform === 'win32'
        ? [
            ...windowsLocalAppDataBinDirectories(h, 'DeepSeek Harness'),
            ...windowsLocalAppDataBinDirectories(h, 'DSH'),
          ]
        : []),
    ],
    modelDiscovery: 'initialize',
    fallbackSessionDiscovery: true,
    loginHint: 'Configure a model provider in DeepSeek Harness (`dsh`)',
    installHint: 'Install DeepSeek Harness CLI (`dsh` >= 0.2.1-rc.5) and ensure `dsh` is on PATH',
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: 'DeepSeek Harness' },
    nativeCapabilities: {
      nativeFs: true,
      nativeExec: true,
      nativeWeb: true,
      nativeBrowser: true,
      nativeSchedule: false,
      nativeReminder: false,
      nativeMonitor: false,
    },
    dialect: {
      ...GENERIC_RESUMABLE_DIALECT,
      absoluteMcpCommands: true,
    },
  },
] as const

const BY_ID = new Map<string, AcpAgentSpec>(ACP_LAUNCH_SPECS.map((s) => [s.id, s]))

export { isBundledDshRuntimePath }

const RESERVED_CUSTOM_IDS = new Set(['dsh', 'ds-bot', 'claude', 'codex', 'chief', 'super'])
const CUSTOM_ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/

export function validateCustomAcpAgent(raw: unknown): CustomAcpAgentConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error('Invalid custom ACP agent config'), { code: 'E_VALIDATION' })
  }
  const r = raw as Record<string, unknown>
  const id = typeof r['id'] === 'string' ? r['id'].trim().toLowerCase() : ''
  if (!CUSTOM_ID_RE.test(id) || RESERVED_CUSTOM_IDS.has(id) || BY_ID.has(id)) {
    throw Object.assign(new Error(`Invalid or reserved ACP agent id: ${id || '(empty)'}`), { code: 'E_VALIDATION' })
  }
  let extendsId: string | undefined
  let parentSpec: AcpAgentSpec | undefined
  if (r['extends'] !== undefined) {
    const ext = typeof r['extends'] === 'string' ? r['extends'].trim().toLowerCase() : ''
    const found = BY_ID.get(ext)
    if (!ext || !found) {
      throw Object.assign(new Error(`Unknown ACP agent dialect in extends: ${ext || '(empty)'}`), { code: 'E_VALIDATION' })
    }
    extendsId = ext
    parentSpec = found
  }
  const name = typeof r['name'] === 'string' ? r['name'].trim() : ''
  if (!name || name.length > 80 || /[\r\n\0]/.test(name)) {
    throw Object.assign(new Error('Agent display name must be 1-80 characters'), { code: 'E_VALIDATION' })
  }
  const patch = validateAgentProfilePatch(r)
  const command = patch.command ?? patch.commands?.[0] ?? (parentSpec ? parentSpec.command : '')
  if (!command || command.length > 512 || command.startsWith('-') || /[\r\n\0]/.test(command)) {
    throw Object.assign(new Error('Agent command must be a valid binary name or path'), { code: 'E_VALIDATION' })
  }
  if (isBundledDshRuntimeCommand(command, patch.env)) {
    throw Object.assign(new Error('Built-in DSH runtime cannot be registered as a custom ACP agent'), { code: 'E_VALIDATION' })
  }
  const versionRules = validateVersionRules(r['versionRules'], patch.env)
  const args = patch.args !== undefined ? patch.args : (extendsId ? undefined : [])
  const loginHint = patch.loginHint ? patch.loginHint.slice(0, 240) : undefined
  return {
    id,
    name,
    command,
    ...(patch.commands ? { commands: patch.commands } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(extendsId ? { extends: extendsId } : {}),
    ...(patch.extraArgs ? { extraArgs: patch.extraArgs } : {}),
    ...(patch.fullModeArgs ? { fullModeArgs: patch.fullModeArgs } : {}),
    ...(patch.fallbackArgs ? { fallbackArgs: patch.fallbackArgs } : {}),
    ...(patch.versionArgs ? { versionArgs: patch.versionArgs } : {}),
    ...(patch.env && Object.keys(patch.env).length > 0 ? { env: patch.env } : {}),
    ...(loginHint ? { loginHint } : {}),
    ...(patch.loginCommand ? { loginCommand: patch.loginCommand } : {}),
    ...(patch.resumeCommand ? { resumeCommand: patch.resumeCommand } : {}),
    ...(patch.installHint ? { installHint: patch.installHint } : {}),
    ...(patch.minimumVersion ? { minimumVersion: patch.minimumVersion } : {}),
    ...(patch.minimumVersions ? { minimumVersions: patch.minimumVersions } : {}),
    ...(patch.versionPattern ? { versionPattern: patch.versionPattern } : {}),
    ...(patch.ignoreMinimumVersion !== undefined ? { ignoreMinimumVersion: patch.ignoreMinimumVersion } : {}),
    ...(patch.enforceMinimumVersion !== undefined ? { enforceMinimumVersion: patch.enforceMinimumVersion } : {}),
    ...(patch.authCheck ? { authCheck: patch.authCheck } : {}),
    ...(patch.permissionModes ? { permissionModes: patch.permissionModes } : {}),
    ...(patch.fullAccessMode ? { fullAccessMode: patch.fullAccessMode } : {}),
    ...(patch.defaultModes ? { defaultModes: patch.defaultModes } : {}),
    ...(patch.withheldCommands ? { withheldCommands: patch.withheldCommands } : {}),
    ...(patch.compactCommand ? { compactCommand: patch.compactCommand } : {}),
    ...(patch.supportsResume !== undefined ? { supportsResume: patch.supportsResume } : {}),
    ...(patch.autoApproveInFullMode !== undefined ? { autoApproveInFullMode: patch.autoApproveInFullMode } : {}),
    ...(patch.autoApproveReadTools !== undefined ? { autoApproveReadTools: patch.autoApproveReadTools } : {}),
    ...(patch.modelDiscovery !== undefined ? { modelDiscovery: patch.modelDiscovery } : {}),
    ...(patch.fallbackSessionDiscovery !== undefined ? { fallbackSessionDiscovery: patch.fallbackSessionDiscovery } : {}),
    ...(patch.modelListArgs ? { modelListArgs: patch.modelListArgs } : {}),
    ...(patch.effortConfigId ? { effortConfigId: patch.effortConfigId } : {}),
    ...(patch.keepsEverySession !== undefined ? { keepsEverySession: patch.keepsEverySession } : {}),
    ...(patch.clientCapabilities ? { clientCapabilities: patch.clientCapabilities } : {}),
    ...(patch.capabilities ? { capabilities: patch.capabilities } : {}),
    ...(versionRules ? { versionRules } : {}),
  }
}

function standaloneBaseSpecFromProfile(profile: AgentProfileConfig): AcpAgentSpec {
  const command = profile.command ?? profile.commands?.[0] ?? profile.id
  return {
    id: profile.id,
    name: profile.name ?? profile.id,
    command,
    args: () => [],
    modelDiscovery: 'initialize',
    fallbackSessionDiscovery: true,
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: profile.name ?? profile.id },
    custom: true,
    dialect: GENERIC_RESUMABLE_DIALECT,
  }
}

export function specFromCustomAcp(cfg: CustomAcpAgentConfig, detectedVersion?: string): AcpAgentSpec {
  const clean = validateCustomAcpAgent(cfg)
  const parent = clean.extends ? BY_ID.get(clean.extends) : undefined
  const base: AcpAgentSpec = parent ?? {
    id: clean.id,
    name: clean.name,
    command: clean.command,
    args: () => [],
    modelDiscovery: 'initialize',
    fallbackSessionDiscovery: true,
    interop: { exportToDesktop: 'cli_only', importFromDesktop: true, storeLabel: clean.name },
    custom: true,
    dialect: GENERIC_RESUMABLE_DIALECT,
  }
  const rawRec = cfg as unknown as Record<string, unknown>
  const hasExplicitCommand = typeof rawRec['command'] === 'string' && rawRec['command'].trim() !== ''
  const profile: AgentProfileConfig = parent && !hasExplicitCommand && !clean.commands
    ? (() => {
        const { command: _inheritedCmd, ...rest } = clean
        return rest
      })()
    : clean
  return applyProfileToAcpSpec(base, profile, detectedVersion)
}

export function getAcpAgentSpec(
  id: string,
  customSpecs?: readonly CustomAcpAgentConfig[],
  profiles?: readonly AgentProfileConfig[],
  detectedVersion?: string,
): AcpAgentSpec | undefined {
  const profile = profiles?.find((p) => p.id === id && p.enabled !== false)
  if (profile) {
    if (STRUCTURED_EXTENDABLE_IDS.has(profile.id) || (profile.extends && STRUCTURED_EXTENDABLE_IDS.has(profile.extends))) {
      return undefined
    }
    const parent = profile.extends ? BY_ID.get(profile.extends) : BY_ID.get(id)
    if (parent) {
      return applyProfileToAcpSpec(parent, profile, detectedVersion)
    }
    const customMatch = customSpecs?.find((c) => c.id === id)
    if (customMatch) {
      return applyProfileToAcpSpec(specFromCustomAcp(customMatch), profile, detectedVersion)
    }
    if (profile.command || (profile.commands && profile.commands.length > 0)) {
      return applyProfileToAcpSpec(standaloneBaseSpecFromProfile(profile), profile, detectedVersion)
    }
    return undefined
  }
  const builtIn = BY_ID.get(id)
  if (builtIn) return detectedVersion ? resolveVersionedAcpSpec(builtIn, detectedVersion) : builtIn
  const custom = customSpecs?.find((c) => c.id === id)
  return custom ? specFromCustomAcp(custom, detectedVersion) : undefined
}

/** Resolve the full merged list of ACP specs: built-ins (with profile overrides), custom specs, and new profile-defined ACP specs. */
export function resolveAllAcpSpecs(
  customSpecs?: readonly CustomAcpAgentConfig[],
  profiles?: readonly AgentProfileConfig[],
): AcpAgentSpec[] {
  const out: AcpAgentSpec[] = []
  const seen = new Set<string>()
  const activeProfiles = (profiles ?? []).filter((p) => p.enabled !== false)
  const profileById = new Map(activeProfiles.map((p) => [p.id, p]))

  for (const builtIn of ACP_LAUNCH_SPECS) {
    const override = profileById.get(builtIn.id)
    out.push(override ? applyProfileToAcpSpec(builtIn, override) : builtIn)
    seen.add(builtIn.id)
  }

  for (const custom of customSpecs ?? []) {
    if (seen.has(custom.id)) continue
    try {
      const base = specFromCustomAcp(custom)
      const override = profileById.get(custom.id)
      out.push(override ? applyProfileToAcpSpec(base, override) : base)
      seen.add(custom.id)
    } catch { /* skip malformed custom spec */ }
  }

  for (const profile of activeProfiles) {
    if (seen.has(profile.id)) continue
    if (STRUCTURED_EXTENDABLE_IDS.has(profile.id) || (profile.extends && STRUCTURED_EXTENDABLE_IDS.has(profile.extends))) {
      continue
    }
    const spec = getAcpAgentSpec(profile.id, customSpecs, activeProfiles)
    if (spec) {
      out.push(spec)
      seen.add(profile.id)
    }
  }
  return out
}

export function commandsForAcpSpec(spec: Pick<AcpAgentSpec, 'command' | 'commands'>): readonly string[] {
  return spec.commands && spec.commands.length > 0 ? spec.commands : [spec.command]
}

export function extraSearchDirsForAcp(
  spec: AcpAgentSpec,
  home = homedir(),
  opts: { includeShellPath?: boolean; env?: NodeJS.ProcessEnv } = {},
): string[] {
  const env = opts.env ?? process.env
  const base = process.platform === 'darwin'
    ? ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin')]
    : process.platform === 'win32'
      ? [join(home, '.local', 'bin')]
      : [join(home, '.local', 'bin'), '/usr/local/bin']
  const seen = new Set<string>()
  const out: string[] = []
  for (const dir of [
    ...(spec.installDirs ? spec.installDirs(home, env) : []),
    ...(opts.includeShellPath !== false ? getCachedShellSearchDirs() : []),
    ...getCommonSearchDirs(home, env, process.platform, { existingOnly: true }),
    ...base,
  ]) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    out.push(dir)
  }
  return out
}
