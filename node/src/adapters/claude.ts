/**
 * Claude Code approval-capable adapter. One process per session, started with
 * `--print --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio`;
 * `control_request can_use_tool` becomes a protocol `app_request` (real options) and the answer goes back as `control_response`.
 *
 * Ported (TypeScript) from DS-Bot ds-bot/src/host/local-agents/claude.js — Apache-2.0, Copyright DS-Bot contributors;
 * see NOTICE. Changes: protocol SessionEventDraft output with `source` envelope instead of DS-Bot's internal events;
 * per-session platform sessionId; idle reclaim (default 600 s, never while tasks/requests are pending); sub-agent
 * (`parent_tool_use_id`) events keep an agentPath; tool results mapped to `tool_call_ended`; typed.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as ClaudeSdkModule from '@anthropic-ai/claude-agent-sdk'
import { boundText, classifyFailure, classifyTool, classifyUpstreamMediaError, DEFAULT_TOOL_OUTPUT_MAX_BYTES, formatAttachmentMediaError, ProtocolError, subagentCallOf, tierForNativeMode, type AgentCapabilities, type CliDiagnostic, type CliProbeStatus, type InputOrigin, type SessionEventDraft, type SlashCommandDecl } from '@anywhereai/protocol'
import { cleanEnv, type resolveSpawnLaunch } from './env.ts'
import { CliDiagnosticsCollector, STRUCTURED_CLI_SPECS } from './cli-specs.ts'
import {
  computeCatalogInputStamp,
  evaluateCliVersionCompat,
  hasReachedCliVersion,
  makeCliTooOldError,
  parseClaudeCliVersion,
  probeCliVersion,
  probeRemoteCliVersion,
  sanitizeEngineVersion,
  statExecutableFingerprint,
} from './cli-version.ts'
import {
  compileVersionPattern,
  loadAgentProfilesFile,
  matchesVersionRange,
  mergeAgentCapabilities,
  resolveStructuredMinimumPolicy,
  resolveStructuredProfile,
  type AgentProfileConfig,
  type ResolvedStructuredProfile,
} from './agent-profiles.ts'
import { probeStructuredProfileAuth } from './acp-dialects.ts'
import {
  CLAUDE_CLI_FEATURE_FLOORS,
  ClaudeCliCapabilities,
  computeEnterpriseBotDisallowedTools,
  extractLeadingRunnerArgs,
  isRunningAsRoot,
  isSdkCliMismatchError,
  resolveClaudeLocalBin,
  sanitizeClaudeConfigDir,
  selectMainThreadContextWindow,
  stripRejectedClaudeApiKey,
} from './claude-capabilities.ts'
import {
  CLAUDE_EFFORTS,
  CLAUDE_PERMISSION_TIER_TO_MODE,
  CLAUDE_READ_TOOLS,
  CLAUDE_STATIC_MODELS,
  applyClaudeAutoUpdaterSuppression,
  applyClaudePermissionModeWithLadder,
  buildClaudeOneShotArgs,
  createClaudePermissionLadderState,
  filterRefusedOptionalArgs,
  isClaudePermissionMode,
  isTransientControlError,
  isUnsafeBatchLaunchError,
  isUnsupportedControlError,
  mapClaudeModelEntries,
  onChildClosedAfterExit,
  resetClaudePermissionLadderOnModelChange,
  resolveLaunchWithEffectivePath,
  runClaudeOneShotWithCompatRetry,
  terminateLocalChildWithKillEscalation,
  type ClaudeOneShotCompatState,
  type ClaudeRawModelEntry,
} from './claude-shared.ts'
import { DraftEmitter } from './emitter.ts'
import { clampChars } from '../link/sanitize.ts'
import { ClaudeStreamProjection } from './claude-stream.ts'
import { claudeQuestions, claudeQuestionInput } from './claude-questions.ts'
import { CLAUDE_MODES, discoverClaudeFilesystemCommands, mergeClaudeCommands, parseClaudeCommandsChanged, reconcileClaudeInitSkills, type RawClaudeSdkCommand } from './claude-commands.ts'
import { buildClaudeUserContent, claudeConfigDirFor, ClaudeSdkSession, classifyClaudeTaskFrame, forkClaudeSessionTranscript } from './claude-sdk.ts'
import { spawnSupervisedProcess, type SupervisedProcess } from '../runtime/supervisor.ts'
import type { OwnershipHandle, ProviderOwnershipJournal } from '../runtime/ownership-journal.ts'
import { writeClaudeCustomTitle } from '../discovery/native-sync.ts'
import type { AgentAdapter, AgentAdapterMetadata, CliCompatibilityInfo, OpenOptions, AnswerInput, AdapterSession, DetectResult, ModelInfo, LaunchSpec, CatalogInfo, SubagentListOutcome, RemoteSpawnTransport, LocalAttachment, CommandListResult, ConfigureSessionOptions, ExecuteCommandOptions, ExecuteCommandResult, ForkOptions, LiveCapabilitySnapshot, PermissionTier, SideAskOptions, SideAskResult } from './types.ts'
import { CLAUDE_STEWARD_DISALLOWED_TOOLS, evaluateBotToolPermission, extractNonMcpNativeTools, isBotRuntimeReadOnlyClamped, isBotRuntimeReadOnlyLocked, isHeadlessBotRuntime, resolveBotWorkingDir, type ResolvedBotRuntime } from '../bot-executor-isolation.ts'
import { stripLocalAttachments } from '../attachments.ts'
import { extractToolCallDescription } from './background-helpers.ts'
import { lineSplitter } from './jsonrpc.ts'

/** Claude Code tools that only read; everything else may change files or run something (single source of truth in `claude-shared.ts`). */
export const READ_TOOLS: ReadonlySet<string> = CLAUDE_READ_TOOLS
/** Semantic kind of a permission-prompted call (replaces the read/other split; `READ_TOOLS` stays exported for callers). */
const approvalKind = (tool: string, input: unknown): 'read' | 'edit' | 'run' | 'search' | 'web' | 'other' => classifyTool(tool, input).kind

export { CLAUDE_EFFORTS }

const MODEL_CACHE_MS = 5 * 60_000
const REMOTE_VERSION_TTL_MS = 5 * 60_000
const MAX_ONE_SHOT_LINE_CHARS = 4 * 1024 * 1024

export interface ClaudeCatalogProbeResult {
  models?: ModelInfo[]
  commands?: RawClaudeSdkCommand[]
}

export interface ClaudeCatalogCaches {
  readonly modelCache: Map<string, { at: number; value: ModelInfo[] }>
  readonly commandCache: Map<string, { at: number; value: RawClaudeSdkCommand[] }>
  readonly catalogInFlight: Map<string, Promise<ClaudeCatalogProbeResult>>
}

export function createClaudeCatalogCaches(): ClaudeCatalogCaches {
  return {
    modelCache: new Map(),
    commandCache: new Map(),
    catalogInFlight: new Map(),
  }
}

async function computeClaudeCatalogStamp(opts: {
  bin: string
  spec: LaunchSpec
  profileExtraArgs?: readonly string[] | undefined
  claudeRoot?: string | undefined
  remote?: RemoteSpawnTransport | undefined
}): Promise<string> {
  if (opts.remote) {
    return `remote:${opts.remote.id}:${opts.bin}:${JSON.stringify(opts.spec.env ?? {})}:${JSON.stringify(opts.spec.args ?? [])}:${JSON.stringify(opts.profileExtraArgs ?? [])}`
  }
  const configDir = claudeConfigDirFor(opts.spec, opts.claudeRoot)
  const configPaths = [
    join(configDir, 'settings.json'),
    join(configDir, 'cache', 'gateway-models.json'),
  ]
  for (const arg of opts.spec.args ?? []) {
    if (arg && !arg.startsWith('-') && existsSync(arg)) configPaths.push(arg)
  }
  const extraParts: string[] = []
  if (opts.spec.args?.length) extraParts.push(`args:${opts.spec.args.join('\0')}`)
  if (opts.profileExtraArgs?.length) extraParts.push(`extraArgs:${opts.profileExtraArgs.join('\0')}`)
  return computeCatalogInputStamp({
    binPath: opts.bin,
    configPaths,
    env: opts.spec.env,
    ...(extraParts.length > 0 ? { extra: extraParts.join('|') } : {}),
  })
}

interface CatalogProbeAttemptResult {
  models?: ModelInfo[]
  commands?: RawClaudeSdkCommand[]
  stderr: string
  exitCode: number | null
  launchFailed?: boolean
  unsafeBatch?: boolean
}

function runSingleCatalogProbeAttempt(opts: {
  bin: string
  spec: LaunchSpec
  remote?: RemoteSpawnTransport | undefined
  compat: ClaudeOneShotCompatState
  timeoutMs: number
  signal?: AbortSignal | undefined
  resolveLaunch?: typeof resolveSpawnLaunch | undefined
}): Promise<CatalogProbeAttemptResult> {
  if (opts.signal?.aborted) {
    return Promise.resolve({ stderr: '', exitCode: null })
  }
  const probeArgs = buildClaudeOneShotArgs({
    prefixArgs: opts.spec.args,
    mode: 'stream-json',
    compat: opts.compat,
    permissionMode: 'plan',
    includeStrictMcpControl: true,
    includeSettingsControl: true,
  })
  const rawSpecEnv = opts.spec.env ?? {}
  const explicitKeys = new Set(Object.keys(rawSpecEnv))
  const env = applyClaudeAutoUpdaterSuppression(
    opts.remote
      ? { ...rawSpecEnv }
      : sanitizeClaudeConfigDir(stripRejectedClaudeApiKey(cleanEnv(process.env, rawSpecEnv), { explicitKeys })),
    rawSpecEnv,
  )

  return new Promise((resolve) => {
    let done = false
    let stderr = ''
    let exitCode: number | null = null
    let listModelsDone = false
    let initDone = false
    let listModelsResult: ModelInfo[] | undefined
    let initModelsResult: ModelInfo[] | undefined
    let initCommandsResult: RawClaudeSdkCommand[] | undefined
    let timer: NodeJS.Timeout | undefined
    let graceTimer: NodeJS.Timeout | undefined
    let supervised: SupervisedProcess | undefined
    let child: ChildProcess | undefined
    let cleanupClose: (() => void) | undefined
    let abortAttached = false

    const detachAbort = (): void => {
      if (abortAttached) {
        abortAttached = false
        opts.signal?.removeEventListener('abort', onAbort)
      }
    }

    const stopProc = (): void => {
      if (supervised) {
        void supervised.stop({ immediate: true }).catch(() => undefined)
        supervised = undefined
      } else if (child) {
        terminateLocalChildWithKillEscalation(child, { endStdin: true })
        child = undefined
      }
    }

    const finish = (override?: Partial<CatalogProbeAttemptResult>): void => {
      if (done) return
      done = true
      if (timer !== undefined) clearTimeout(timer)
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      cleanupClose?.()
      cleanupClose = undefined
      detachAbort()
      stopProc()
      const models = listModelsResult && listModelsResult.length > 0
        ? listModelsResult
        : (initModelsResult && initModelsResult.length > 0 ? initModelsResult : undefined)
      resolve({
        ...(models ? { models } : {}),
        ...(initCommandsResult ? { commands: initCommandsResult } : {}),
        stderr,
        exitCode,
        ...(override ?? {}),
      })
    }

    const onAbort = (): void => finish()
    if (opts.signal?.aborted) {
      resolve({ stderr: '', exitCode: null })
      return
    }
    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true })
      abortAttached = true
    }

    const maybeFinishOrGrace = (): void => {
      if (listModelsDone && initDone) {
        finish()
        return
      }
      if ((listModelsDone || initDone) && graceTimer === undefined) {
        graceTimer = setTimeout(() => finish(), 400)
        graceTimer.unref?.()
      }
    }

    try {
      if (opts.remote) {
        supervised = opts.remote.spawn({
          command: opts.bin,
          args: probeArgs,
          env,
          persistent: false,
        })
        child = supervised.child
      } else {
        const launch = resolveLaunchWithEffectivePath(opts.bin, probeArgs, env, opts.resolveLaunch)
        child = spawn(launch.file, launch.args, {
          env: launch.env ? { ...env, ...launch.env } : env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          ...(launch.options ?? {}),
        })
      }
    } catch (err) {
      finish({
        stderr: err instanceof Error ? err.message : String(err ?? ''),
        exitCode: null,
        launchFailed: true,
        ...(isUnsafeBatchLaunchError(err) ? { unsafeBatch: true } : {}),
      })
      return
    }

    timer = setTimeout(() => finish(), opts.timeoutMs)
    timer.unref?.()

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-4_000) })
    child.stdin?.on('error', () => { /* handled via close */ })
    child.on('error', () => finish())
    cleanupClose = onChildClosedAfterExit(child, (code) => { exitCode = code; finish() })
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', lineSplitter((line) => {
      let msg: {
        type?: unknown
        response?: {
          subtype?: unknown
          request_id?: unknown
          response?: { models?: unknown; commands?: unknown }
        }
      }
      try { msg = JSON.parse(line) } catch { return }
      if (msg.type !== 'control_response') return
      const r = msg.response
      const rid = typeof r?.request_id === 'string' ? r.request_id : ''
      if (rid === 'anywhere-list-models' || (!rid && Array.isArray(r?.response?.models) && !listModelsDone)) {
        listModelsDone = true
        if (r?.subtype === 'success' && Array.isArray(r.response?.models)) {
          const mapped = mapClaudeModelEntries(r.response.models as ClaudeRawModelEntry[])
          if (mapped.length > 0) listModelsResult = mapped
        }
        maybeFinishOrGrace()
      } else if (rid === 'anywhere-init' || (!rid && Array.isArray(r?.response?.commands) && !initDone)) {
        initDone = true
        if (r?.subtype === 'success') {
          if (Array.isArray(r.response?.commands)) {
            initCommandsResult = r.response.commands as RawClaudeSdkCommand[]
          }
          if (Array.isArray(r.response?.models)) {
            const mapped = mapClaudeModelEntries(r.response.models as ClaudeRawModelEntry[])
            if (mapped.length > 0) initModelsResult = mapped
          }
        }
        maybeFinishOrGrace()
      }
    }, MAX_ONE_SHOT_LINE_CHARS))

    const sendPipelined = (): void => {
      if (done) return
      try {
        // Pipeline both `list_models` and `initialize` immediately on spawn without artificial delays.
        child?.stdin?.write(
          `${JSON.stringify({ type: 'control_request', request_id: 'anywhere-list-models', request: { subtype: 'list_models' } })}\n`
          + `${JSON.stringify({ type: 'control_request', request_id: 'anywhere-init', request: { subtype: 'initialize' } })}\n`,
        )
      } catch {
        finish()
      }
    }
    if (child.pid !== undefined) {
      sendPipelined()
    } else {
      child.once('spawn', sendPipelined)
    }
  })
}

/**
 * Unified pipelined model + command probe for both local and SSH-remote Claude Code CLIs.
 * Sends `list_models` + `initialize` immediately on spawn with `--settings '{"disableAllHooks":true}'`,
 * falls back `list_models` -> `initialize.models` -> static seed, caches per adapter instance by
 * content-hashed input stamp, and reactively retries on enterprise `managed-mcp.json`, Windows `.cmd`
 * `CMD_SAFE` settings rejection, or unknown optional flag refusal.
 */
export async function probeClaudeCatalog(opts: {
  bin: string
  spec: LaunchSpec
  caps: ClaudeCliCapabilities
  caches?: ClaudeCatalogCaches | undefined
  claudeRoot?: string | undefined
  remote?: RemoteSpawnTransport | undefined
  wantModels?: boolean | undefined
  wantCommands?: boolean | undefined
  bypassCache?: boolean | undefined
  profileExtraArgs?: readonly string[] | undefined
  versionArgs?: readonly string[] | undefined
  customParser?: ((raw: string) => string | undefined) | undefined
  diagnostics?: CliDiagnosticsCollector | undefined
  signal?: AbortSignal | undefined
  resolveLaunch?: typeof resolveSpawnLaunch | undefined
}): Promise<ClaudeCatalogProbeResult> {
  if (opts.signal?.aborted) return {}
  const caches = opts.caches ?? createClaudeCatalogCaches()
  const stamp = await computeClaudeCatalogStamp(opts)
  if (opts.signal?.aborted) return {}
  if (opts.bypassCache) {
    caches.modelCache.delete(stamp)
    caches.commandCache.delete(stamp)
  } else {
    const now = Date.now()
    const modelHit = caches.modelCache.get(stamp)
    const cmdHit = caches.commandCache.get(stamp)
    const modelsFresh = modelHit !== undefined && now - modelHit.at < MODEL_CACHE_MS
    const cmdsFresh = cmdHit !== undefined && now - cmdHit.at < MODEL_CACHE_MS
    if ((!opts.wantModels || modelsFresh) && (!opts.wantCommands || cmdsFresh)) {
      return {
        ...(modelsFresh ? { models: modelHit!.value } : {}),
        ...(cmdsFresh ? { commands: cmdHit!.value } : {}),
      }
    }
    const existing = caches.catalogInFlight.get(stamp)
    if (existing) return existing
  }

  const hostKey = opts.remote ? opts.remote.id : 'local'
  const configDir = opts.remote
    ? opts.spec.env?.['CLAUDE_CONFIG_DIR']
    : claudeConfigDirFor(opts.spec, opts.claudeRoot)

  const run = (async (): Promise<ClaudeCatalogProbeResult> => {
    const runnerArgs = extractLeadingRunnerArgs(opts.spec.args)
    const isScriptedNodeShim = !opts.remote && opts.spec.command === process.execPath && Boolean(opts.spec.args?.length)
    const binKey = await opts.caps.resolveBinKey({
      binPath: opts.bin,
      prefixArgs: runnerArgs,
      versionArgs: opts.versionArgs,
      ...(opts.customParser ? { customParser: opts.customParser } : {}),
      remote: opts.remote,
      hostKey,
      signal: opts.signal,
    })
    const timeoutMs = opts.remote ? 5_000 : 12_000
    const finalRes = await runClaudeOneShotWithCompatRetry<ClaudeCatalogProbeResult>({
      caps: opts.caps,
      binKey,
      capTarget: {
        binKey,
        binPath: opts.bin,
        prefixArgs: runnerArgs,
        versionArgs: opts.versionArgs,
        ...(opts.customParser ? { customParser: opts.customParser } : {}),
        remote: opts.remote,
        hostKey,
        configDir,
        env: opts.spec.env,
        // Allow short time-budgeted probe on cold start for real binaries so `--no-session-persistence`
        // is enabled and empty sessions do not pollute `~/.claude/projects`.
        startProbe: !opts.remote && !isScriptedNodeShim && (!runnerArgs || runnerArgs.length === 0),
        signal: opts.signal,
      },
      hostKey,
      configDir,
      isRemote: Boolean(opts.remote),
      includeSettings: true,
      includeStrictMcp: true,
      probeBudgetMs: 800,
      maxAttempts: 5,
      signal: opts.signal,
      diagnostics: opts.diagnostics,
      fallbackValue: {},
      attempt: async (compat) => {
        const res = await runSingleCatalogProbeAttempt({
          bin: opts.bin,
          spec: opts.spec,
          remote: opts.remote,
          compat,
          timeoutMs,
          signal: opts.signal,
          ...(opts.resolveLaunch ? { resolveLaunch: opts.resolveLaunch } : {}),
        })
        if (res.models || res.commands) {
          return {
            done: true,
            value: {
              ...(res.models ? { models: res.models } : {}),
              ...(res.commands ? { commands: res.commands } : {}),
            },
          }
        }
        return {
          done: false,
          stderr: res.stderr,
          exitCode: res.exitCode,
          ...(res.launchFailed ? { launchFailed: true } : {}),
          ...(res.unsafeBatch ? { unsafeBatch: true } : {}),
        }
      },
    })

    const ts = Date.now()
    if (finalRes.models && finalRes.models.length > 0) {
      caches.modelCache.set(stamp, { at: ts, value: finalRes.models })
    }
    if (finalRes.commands !== undefined) {
      caches.commandCache.set(stamp, { at: ts, value: finalRes.commands })
    }
    return finalRes
  })().finally(() => {
    if (caches.catalogInFlight.get(stamp) === run) caches.catalogInFlight.delete(stamp)
  })

  caches.catalogInFlight.set(stamp, run)
  return run
}

function whichRemoteClaudeBin(
  remote: RemoteSpawnTransport,
  cmd: string,
  extraSearchDirs?: readonly string[],
): Promise<string | undefined> {
  return extraSearchDirs && extraSearchDirs.length > 0
    ? remote.which(cmd, extraSearchDirs)
    : remote.which(cmd)
}

/** Dynamic catalogue if the CLI answers (local or SSH remote); otherwise the static alias fallback. */
async function claudeModels(
  spec: LaunchSpec,
  opts: {
    caps: ClaudeCliCapabilities
    caches: ClaudeCatalogCaches
    claudeRoot?: string | undefined
    remote?: RemoteSpawnTransport | undefined
    signal?: AbortSignal | undefined
    background?: boolean | undefined
    bypassCache?: boolean | undefined
    profileExtraArgs?: readonly string[] | undefined
    versionArgs?: readonly string[] | undefined
    customParser?: ((raw: string) => string | undefined) | undefined
    diagnostics?: CliDiagnosticsCollector | undefined
    extraSearchDirs?: readonly string[] | undefined
    resolveRemoteBin?: (() => Promise<string | undefined>) | undefined
  },
): Promise<{ models: ModelInfo[]; live: boolean }> {
  if (opts.signal?.aborted) {
    return { models: CLAUDE_STATIC_MODELS.map((m) => ({ ...m, efforts: [...(m.efforts ?? [])] })), live: false }
  }
  // Never spawn an unsolicited remote `claude --print` process during passive background enrichment on SSH connect;
  // live remote catalog probing runs on-demand when `catalog()` / `listModels()` / `listCommands()` is requested.
  if (opts.remote && opts.background === true) {
    return { models: CLAUDE_STATIC_MODELS.map((m) => ({ ...m, efforts: [...(m.efforts ?? [])] })), live: false }
  }
  const bin = opts.remote
    ? (opts.resolveRemoteBin ? await opts.resolveRemoteBin() : await whichRemoteClaudeBin(opts.remote, spec.command, opts.extraSearchDirs))
    : resolveClaudeLocalBin(spec.command, spec.env, opts.extraSearchDirs)
  if (opts.signal?.aborted) {
    return { models: CLAUDE_STATIC_MODELS.map((m) => ({ ...m, efforts: [...(m.efforts ?? [])] })), live: false }
  }
  if (bin !== undefined) {
    const probed = await probeClaudeCatalog({
      bin,
      spec,
      caps: opts.caps,
      caches: opts.caches,
      claudeRoot: opts.claudeRoot,
      remote: opts.remote,
      wantModels: true,
      bypassCache: opts.bypassCache,
      profileExtraArgs: opts.profileExtraArgs,
      versionArgs: opts.versionArgs,
      ...(opts.customParser ? { customParser: opts.customParser } : {}),
      diagnostics: opts.diagnostics,
      signal: opts.signal,
    })
    if (probed.models !== undefined && probed.models.length > 0) {
      return { models: probed.models, live: true }
    }
  }
  return { models: CLAUDE_STATIC_MODELS.map((m) => ({ ...m, efforts: [...(m.efforts ?? [])] })), live: false }
}

const MODE_FLAG = CLAUDE_PERMISSION_TIER_TO_MODE
const isClaudeMode = isClaudePermissionMode
/** Platform tier implied by a native Claude mode (`bypassPermissions` -> full, `plan` -> read, …). */
const tierOfClaudeMode = (id: string): PermissionTier | undefined => tierForNativeMode('claude', id)

function totals(u: Record<string, number>): { input: number; output: number; cacheRead?: number; cacheWrite?: number } {
  const input = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
  return {
    input, output: u.output_tokens ?? 0,
    ...(u.cache_read_input_tokens ? { cacheRead: u.cache_read_input_tokens } : {}),
    ...(u.cache_creation_input_tokens ? { cacheWrite: u.cache_creation_input_tokens } : {}),
  }
}

type AnswerFn = (allow: boolean, always: boolean, input?: AnswerInput) => void

interface ControlRequestOutcome {
  ok: boolean
  response?: Record<string, unknown>
  error?: string
  errorCode?: string
}

function isUnsupportedSideQuestionError(msg: string, errorCode?: string): boolean {
  const code = (errorCode ?? '').trim().toLowerCase()
  if (code === 'unsupported' || code === 'unknown_subtype' || code === 'unimplemented' || code === 'method_not_found') return true
  return /unknown.*subtype|unsupported|not supported|not implemented|unknown control|invalid.*subtype|side_question/i.test(msg)
}

class ClaudeSession implements AdapterSession {
  readonly sessionId: string
  /** Claude's permission response takes a reason on deny: the user's reply goes to the model with the decision. */
  takesAnswerMessage(requestId: string, denied: boolean): boolean { return denied && this.pending.has(requestId) }
  private readonly emitter: DraftEmitter
  private readonly spec: LaunchSpec
  private readonly idleMs: number
  private readonly ownership: ProviderOwnershipJournal | undefined
  private readonly remote: RemoteSpawnTransport | undefined
  private readonly claudeRoot: string | undefined
  private readonly caps: ClaudeCliCapabilities
  private readonly profile: ResolvedStructuredProfile | undefined
  private readonly onVersionObserved: ((version: string, binKey?: string) => void) | undefined
  private readonly extraSearchDirs: readonly string[] | undefined
  private readonly resolveRemoteBin: (() => Promise<string | undefined>) | undefined
  private readonly diagnostics: CliDiagnosticsCollector | undefined
  private readonly specIncludesProfileArgs: boolean
  private readonly hostKey: string
  private binKey: string | undefined
  private configDir: string | undefined
  private supervised: SupervisedProcess | undefined
  private ownershipHandle: OwnershipHandle | undefined
  private child: ChildProcess | undefined
  private cleanupCloseWatcher: (() => void) | undefined
  private cliSessionId: string | undefined
  private idWaiters: Array<(id: string | undefined) => void> = []
  private dead = false
  private running = false
  private lastTurnAttachments: readonly LocalAttachment[] | undefined
  private steeredPending = false
  private steeredViaCompactionNext = false
  private sawPostCompactSteerActivity = false
  private awaitingLateSteerTurn = false
  private cancelRequested = false
  private startupRequestedBypass = false
  private permissionModeSeq = 0
  private deferredIdleTimer: ReturnType<typeof setTimeout> | undefined
  private idleSettledPendingResult = false
  private idleSettledAt = 0
  private currentTurnHasActivity = false
  /** Active foreground tool calls (separated from background `tasks` so `activeTasks()` tracks real tasks). */
  private readonly activeCalls = new Set<string>()
  private readonly tasks = new Set<string>()
  private readonly fgTasks = new Set<string>()
  /** Display-only fallback descriptions keyed by tool_use_id (attached only when an authoritative `system:task_started` omits description). */
  private readonly toolCallDescriptions = new Map<string, string>()
  private readonly streamedToolInput = new Map<string, string>()
  private readonly pendingStopRequests = new Map<string, (ok: boolean) => void>()
  private readonly pendingSideQuestions = new Map<string, { resolve: (text: string) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>()
  private pending = new Map<string, AnswerFn>()
  private readonly pendingPaths = new Map<string, readonly string[]>()
  private idleTimer: NodeJS.Timeout | undefined
  private started: Promise<void> | undefined
  private exitEmitted = false
  private closedByCaller = false
  private sawInit = false
  private startupRetries = 0
  private useFallbackProfileArgs = false
  private lastAttemptArgvKey: string | undefined
  private openOpts: OpenOptions | undefined
  private initialUserFrame: unknown | undefined
  private activeRetry: Promise<void> | undefined
  private readonly content = new ClaudeStreamProjection()
  private readonly toolParents = new Map<string, string[]>()
  private readonly excludedTaskIds = new Set<string>()
  private readonly subagentCatalog = new Map<string, { taskId: string; name?: string; parentId: string; depth: number; status: 'running' | 'done' | 'failed' | 'stopped' }>()
  private readonly taskToChildId = new Map<string, string>()
  private readonly linkedSubagentIds = new Set<string>()
  private idleWaiters: Array<() => void> = []
  private mode: PermissionTier = 'full'
  private planMode = false
  private modeId = 'acceptEdits'
  private lastNonPlanModeId = 'acceptEdits'
  private currentModelId: string | undefined
  private initModel: string | undefined
  private lastRootResponseModel: string | undefined
  private observedCliVersion: string | undefined
  private effort: string | undefined
  private deferredEffort: string | undefined
  private compacting = false
  private flagSettingsUnsupported = false
  private effortUnsupportedNoticeEmitted = false
  private contextUsageUnsupported = false
  private contextUsageSummaryUnsupported = false
  private readonly permissionLadder = createClaudePermissionLadderState()
  private cwd = ''
  private sdkCommands: RawClaudeSdkCommand[] = []
  private initSlashCommands: string[] = []
  private initSkills: string[] = []
  private fsCommands: SlashCommandDecl[] = []
  private discoveredCommands: SlashCommandDecl[] = []
  private lastCommandsKey = ''
  /** In-flight tracked control requests (`set_model`, `apply_flag_settings`, `set_permission_mode`). */
  private readonly pendingControlRequests = new Map<string, { subtype: string; resolve: (res: ControlRequestOutcome) => void; timer: NodeJS.Timeout }>()
  /** Latest known model context window reported by `result.modelUsage` or `get_context_usage`. */
  private contextWindow: number | undefined
  /** Latest per-call context token count reported by `assistant`/`stream_event` in the current turn. */
  private turnContextTokens: number | undefined
  /** True only once actual per-step `usage.tokens` (never `message_start` prelude) was emitted on root in this turn. */
  private emittedStepTokensThisTurn = false
  /** Tracks whether root `usage.tokens` were already emitted for the most recently settled turn (guards late `result` after `session_state_changed: 'idle'`). */
  private settledTurnTokensEmitted = false
  /** Buffered per-lane assistant usage keyed by `JSON.stringify(path)` so multi-block frames sharing `message.id` emit once. */
  private readonly pendingAssistantUsage = new Map<string, {
    messageId: string
    tokens: ReturnType<typeof totals>
    path: readonly string[]
  }>()
  /** In-flight `get_context_usage` control requests awaiting `control_response` (bounded with timeout). */
  private readonly pendingContextRequests = new Map<string, { withSummary: boolean; timer: NodeJS.Timeout }>()
  /** Isolated per-Bot runtime configuration (Batch 3). Keeps native tools enabled while enforcing sensitive-path & MCP allowlist guards. */
  private botRuntime: ResolvedBotRuntime | undefined
  private sessionAttachmentDir: string | undefined
  /** Temporary 0o600 MCP config file written for incremental `aa` plugin gateway mounting on CLI sessions. */
  private ephemeralPluginMcpPath: string | undefined
  private readonly onToolsUpdated: ((tools: readonly string[]) => void) | undefined
  /** Live MCP server statuses and tool list observed from `system/init` or `mcp_status` control responses. */
  private initTools: string[] = []
  private initMcpServers: Array<{ name: string; status: string; error?: string }> = []
  private controlInitialized = false
  private readonly pendingInitRequests = new Map<string, () => void>()
  private readonly pendingMcpStatusRequests = new Map<string, (res: { ok: boolean; servers: Array<Record<string, unknown>> }) => void>()

  /** Emit a structured session notice (used by adapter fallback observability). */
  emitNotice(notice: { tone: 'info' | 'warn' | 'error'; code?: string; text?: string; details?: Record<string, unknown> }): void {
    this.emitter.emit({
      kind: 'notice',
      tone: notice.tone,
      ...(notice.code ? { code: notice.code } : {}),
      ...(notice.text ? { text: notice.text } : {}),
      ...(notice.details ? { details: notice.details } : {}),
    })
  }

  private clearPendingContextRequests(): void {
    for (const req of this.pendingContextRequests.values()) {
      clearTimeout(req.timer)
    }
    this.pendingContextRequests.clear()
  }

  private clearDeferredIdleTimer(): void {
    if (this.deferredIdleTimer !== undefined) {
      clearTimeout(this.deferredIdleTimer)
      this.deferredIdleTimer = undefined
    }
  }

  private settleTurnFromIdleState(opts?: { skipContextRefresh?: boolean; allowWhenDead?: boolean }): void {
    this.clearDeferredIdleTimer()
    if ((!opts?.allowWhenDead && this.dead) || !this.running) return
    this.flushPendingAssistantUsage()
    this.settledTurnTokensEmitted = this.emittedStepTokensThisTurn
    this.compacting = false
    this.turnContextTokens = undefined
    this.emittedStepTokensThisTurn = false
    this.pendingAssistantUsage.clear()
    this.content.reset()
    this.toolCallDescriptions.clear()
    this.streamedToolInput.clear()
    this.fgTasks.clear()
    const aborted = this.cancelRequested
    this.settleForegroundSubagents(aborted ? 'stopped' : 'done')
    if (this.tasks.size === 0) this.toolParents.clear()
    else this.pruneToolParents(512)
    this.steeredPending = false
    this.steeredViaCompactionNext = false
    this.sawPostCompactSteerActivity = false
    this.activeCalls.clear()
    this.cancelRequested = false
    this.awaitingLateSteerTurn = false
    this.lastTurnAttachments = undefined
    this.initialUserFrame = undefined
    this.running = false
    this.idleSettledPendingResult = !this.dead
    this.idleSettledAt = Date.now()
    this.currentTurnHasActivity = false
    for (const r of this.idleWaiters.splice(0)) r()
    this.emitter.emit({ kind: 'turn_ended', outcome: aborted ? { kind: 'aborted' } : { kind: 'completed' } })
    if (!opts?.skipContextRefresh && !this.dead) {
      this.requestContextUsage()
    }
    if (!this.dead) {
      this.scheduleIdle()
    }
  }

  /** Best-effort query of real context window & usage after a turn settles (parity with `ClaudeSdkSession.refreshContextUsage`). */
  private requestContextUsage(forceBare = false): void {
    if (this.dead || this.contextUsageUnsupported) return
    const summarySupported = !forceBare && !this.contextUsageSummaryUnsupported && (
      (this.observedCliVersion !== undefined
        && hasReachedCliVersion(this.observedCliVersion, CLAUDE_CLI_FEATURE_FLOORS.contextUsageSummary))
      || this.caps.checkFeatureSync('contextUsageSummary', this.binKey, this.configDir, this.hostKey) === 'supported'
    )
    const requestId = `ctx-${randomUUID()}`
    const timer = setTimeout(() => {
      this.pendingContextRequests.delete(requestId)
    }, 10_000)
    timer.unref?.()
    this.pendingContextRequests.set(requestId, { withSummary: summarySupported, timer })
    if (this.pendingContextRequests.size > 16) {
      const oldestKey = this.pendingContextRequests.keys().next().value!
      const oldest = this.pendingContextRequests.get(oldestKey)
      if (oldest) clearTimeout(oldest.timer)
      this.pendingContextRequests.delete(oldestKey)
    }
    this.send({
      type: 'control_request',
      request_id: requestId,
      request: summarySupported
        ? { subtype: 'get_context_usage', detail: 'summary' }
        : { subtype: 'get_context_usage' },
    })
  }

  /** Flush buffered `assistant` message usage (emitted once per unique API `message.id`). */
  private flushPendingAssistantUsage(laneKey?: string): void {
    const keys = laneKey !== undefined ? (this.pendingAssistantUsage.has(laneKey) ? [laneKey] : []) : [...this.pendingAssistantUsage.keys()]
    for (const k of keys) {
      const pending = this.pendingAssistantUsage.get(k)
      if (!pending) continue
      this.pendingAssistantUsage.delete(k)
      const { tokens: t, messageId, path } = pending
      if (t.input <= 0 && t.output <= 0) continue
      if (path.length === 0) {
        if (t.input > 0) this.turnContextTokens = t.input
        this.emittedStepTokensThisTurn = true
        const win = this.contextWindow ?? null
        const pct = t.input > 0 && win !== null && win > 0 ? Math.round((t.input / win) * 1000) / 10 : null
        this.emitter.emit({
          kind: 'usage',
          usage: {
            ...(t.input > 0 ? { context: { tokens: t.input, contextWindow: win, percent: pct } } : {}),
            tokens: t,
            messageId,
          },
        })
      } else {
        this.emitter.emit({
          kind: 'usage',
          usage: { tokens: t, messageId },
        }, path)
      }
    }
  }

  /** Extract main-thread `modelUsage[].contextWindow` and turn `usage` from a `result` frame. */
  private emitResultUsage(ev: Record<string, unknown>): void {
    this.flushPendingAssistantUsage()
    let sawModelWindow = false
    const modelUsage = ev['modelUsage'] as Record<string, unknown> | undefined
    const selectedWin = selectMainThreadContextWindow(modelUsage, {
      initModel: this.initModel,
      responseModel: this.lastRootResponseModel,
    })
    if (selectedWin !== undefined) {
      this.contextWindow = selectedWin
      sawModelWindow = true
    }
    const rawUsage = ev['usage'] as Record<string, number> | undefined
    const t = rawUsage && typeof rawUsage === 'object' ? totals(rawUsage) : undefined
    const alreadyReportedStepTokens = this.emittedStepTokensThisTurn || (!this.running && this.settledTurnTokensEmitted)
    const ctxTokens = this.turnContextTokens ?? (t && t.input > 0 ? t.input : null)
    const win = this.contextWindow ?? null
    // Avoid emitting a redundant duplicate usage event when `assistant` already reported per-call step tokens
    // and `result` carries no `modelUsage.contextWindow` update.
    if (!sawModelWindow && alreadyReportedStepTokens) return
    if (ctxTokens === null && win === null && (!t || (t.input <= 0 && t.output <= 0))) return
    const pct = ctxTokens !== null && win !== null && win > 0 ? Math.round((ctxTokens / win) * 1000) / 10 : null
    // When `assistant` already emitted per-step `tokens` (including before `session_state_changed: 'idle'`),
    // emit only `context` here so cumulative `result.usage` does not double-count turn token spend.
    const includeTokens = !alreadyReportedStepTokens && t !== undefined && (t.input > 0 || t.output > 0)
    if (includeTokens) this.settledTurnTokensEmitted = true
    this.emitter.emit({
      kind: 'usage',
      usage: {
        ...(ctxTokens !== null || win !== null ? { context: { tokens: ctxTokens, contextWindow: win, percent: pct } } : {}),
        ...(includeTokens ? { tokens: t } : {}),
      },
    })
  }

  /** Send a tracked `control_request` and await its `control_response` with timeout & error reporting. */
  private async sendControlRequest(
    subtype: string,
    payload: Record<string, unknown>,
    timeoutMs = 3_000,
  ): Promise<ControlRequestOutcome> {
    if (this.activeRetry) await this.activeRetry.catch(() => undefined)
    if (this.dead || !this.child?.stdin?.writable) {
      return { ok: false, error: 'Claude session is closed', errorCode: 'closed' }
    }
    const requestId = `cfg-${randomUUID()}`
    return new Promise<ControlRequestOutcome>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingControlRequests.delete(requestId)) {
          resolve({ ok: false, error: `Claude ${subtype} timed out`, errorCode: 'timeout' })
        }
      }, timeoutMs)
      timer.unref?.()
      this.pendingControlRequests.set(requestId, {
        subtype,
        resolve: (res) => {
          clearTimeout(timer)
          resolve(res)
        },
        timer,
      })
      this.send({ type: 'control_request', request_id: requestId, request: { subtype, ...payload } })
    })
  }

  constructor(
    sessionId: string,
    spec: LaunchSpec,
    idleMs: number,
    ownership?: ProviderOwnershipJournal,
    remote?: RemoteSpawnTransport,
    claudeRoot?: string,
    onToolsUpdated?: (tools: readonly string[]) => void,
    caps?: ClaudeCliCapabilities,
    profile?: ResolvedStructuredProfile,
    onVersionObserved?: (version: string, binKey?: string) => void,
    extraSearchDirs?: readonly string[],
    resolveRemoteBin?: () => Promise<string | undefined>,
    diagnostics?: CliDiagnosticsCollector,
    specIncludesProfileArgs = false,
  ) {
    this.sessionId = sessionId
    this.emitter = new DraftEmitter(sessionId, Date.now, { bufferEarly: true })
    this.spec = spec
    this.idleMs = idleMs
    this.ownership = ownership
    this.remote = remote
    this.hostKey = remote ? remote.id : 'local'
    this.claudeRoot = claudeRoot
    this.onToolsUpdated = onToolsUpdated
    this.caps = caps ?? new ClaudeCliCapabilities()
    this.profile = profile
    this.onVersionObserved = onVersionObserved
    this.extraSearchDirs = extraSearchDirs
    this.resolveRemoteBin = resolveRemoteBin
    this.diagnostics = diagnostics
    this.specIncludesProfileArgs = specIncludesProfileArgs
  }

  isPlanMode(): boolean { return this.planMode }
  currentModeId(): string { return this.modeId }
  currentModel(): string | undefined { return this.currentModelId }
  currentEffort(): string | undefined { return this.effort }

  engineRef(): string | undefined { return this.cliSessionId }
  whenEngineRef(): Promise<string | undefined> {
    if (this.cliSessionId !== undefined) return Promise.resolve(this.cliSessionId)
    if (this.dead) return Promise.resolve(undefined)
    return new Promise((r) => { this.idWaiters.push(r) })
  }
  state(): 'idle' | 'running' | 'closed' { return this.dead ? 'closed' : this.running ? 'running' : 'idle' }
  canSteer(): boolean { return this.running && !this.dead }
  activeTasks(): number { return this.tasks.size + this.fgTasks.size }
  pendingRequests(): number { return this.pending.size }
  onEvent(cb: (d: SessionEventDraft) => void): () => void { return this.emitter.onEvent(cb) }

  async listSubagents(): Promise<SubagentListOutcome> {
    const parentsWithKids = new Set<string>()
    for (const r of this.subagentCatalog.values()) parentsWithKids.add(r.parentId)
    const rows = [...this.subagentCatalog.entries()].map(([id, r]) => ({
      id,
      ...(r.name !== undefined ? { name: r.name } : {}),
      mode: 'one-shot' as const,
      activity: (r.status === 'running' ? 'running' : 'inactive') as 'running' | 'inactive',
      parentId: r.parentId,
      depth: r.depth,
      hasChildren: parentsWithKids.has(id),
    }))
    return { supported: rows.length > 0, subagents: rows }
  }

  /** Collect active subagent callIds and every ancestor along their paths so bounded eviction never breaks nested routing. */
  private protectedToolParentIds(): Set<string> {
    const keep = new Set<string>()
    for (const [childId, rec] of this.subagentCatalog) {
      if (rec.status !== 'running' && !this.tasks.has(rec.taskId)) continue
      keep.add(childId)
      const ancestors = this.toolParents.get(childId)
      if (ancestors) for (const a of ancestors) keep.add(a)
    }
    return keep
  }

  private recordToolParent(callId: string, path: readonly string[]): void {
    this.toolParents.set(callId, [...path])
    if (this.toolParents.size > 512) {
      this.pruneToolParents(512)
    }
  }

  private pruneToolParents(maxSize: number): void {
    if (!this.running && this.tasks.size === 0) {
      this.toolParents.clear()
      return
    }
    if (this.toolParents.size <= maxSize) return
    const keep = this.protectedToolParentIds()
    for (const key of this.toolParents.keys()) {
      if (this.toolParents.size <= maxSize) break
      if (!keep.has(key)) this.toolParents.delete(key)
    }
  }

  private settleSubagentTask(taskId: string, status: 'done' | 'failed' | 'stopped'): void {
    const childId = this.taskToChildId.get(taskId) ?? (this.subagentCatalog.has(taskId) ? taskId : undefined)
    if (childId !== undefined) {
      const rec = this.subagentCatalog.get(childId)
      if (rec !== undefined) rec.status = status
    }
    if (!this.running && this.tasks.size === 0) {
      this.toolParents.clear()
    }
  }

  private settleForegroundSubagents(status: 'done' | 'failed' | 'stopped'): void {
    for (const rec of this.subagentCatalog.values()) {
      if (rec.status === 'running' && !this.tasks.has(rec.taskId)) {
        rec.status = status
      }
    }
  }

  private settleAllRunningSubagents(status: 'done' | 'failed' | 'stopped'): void {
    for (const rec of this.subagentCatalog.values()) {
      if (rec.status === 'running') rec.status = status
    }
    this.toolParents.clear()
  }

  private ensureSubagentCatalogEntry(childId: string, parentPath: readonly string[], opts: { taskId?: string; name?: string } = {}): void {
    const parentOwnerId = parentPath.length > 0 ? parentPath[parentPath.length - 1]! : this.sessionId
    const existing = this.subagentCatalog.get(childId)
    const taskId = opts.taskId ?? existing?.taskId ?? childId
    const name = opts.name ?? existing?.name ?? this.toolCallDescriptions.get(childId)
    this.taskToChildId.set(taskId, childId)
    this.subagentCatalog.set(childId, {
      taskId,
      ...(name !== undefined ? { name } : {}),
      parentId: existing?.parentId ?? parentOwnerId,
      depth: existing?.depth ?? (parentPath.length + 1),
      status: existing?.status ?? 'running',
    })
    if (!this.linkedSubagentIds.has(childId)) {
      this.linkedSubagentIds.add(childId)
      this.emitter.emit({ kind: 'session_linked', parent: parentOwnerId, child: childId, via: 'tool_call' }, parentPath)
    }
  }

  start(opts: OpenOptions): Promise<void> {
    this.started ??= this.doStart(opts)
    return this.started
  }

  private resolveIds(id: string | undefined): void { for (const r of this.idWaiters.splice(0)) r(id) }
  private resumeLateSteerTurnIfNeeded(path: readonly string[]): void {
    if (path.length > 0 || this.running || !this.awaitingLateSteerTurn) return
    this.awaitingLateSteerTurn = false
    clearTimeout(this.idleTimer)
    this.turnContextTokens = undefined
    this.emittedStepTokensThisTurn = false
    this.settledTurnTokensEmitted = false
    this.pendingAssistantUsage.clear()
    this.currentTurnHasActivity = false
    this.idleSettledPendingResult = false
    this.idleSettledAt = 0
    this.running = true
    this.emitter.emit({ kind: 'turn_started' })
  }
  private send(msg: unknown): void {
    try { this.child?.stdin?.write(`${JSON.stringify(msg)}\n`) } catch { /* handled via child exit / retry */ }
  }
  private pathOf(ev: Record<string, unknown>): string[] {
    const p = ev.parent_tool_use_id
    return typeof p === 'string' && p !== '' ? [...(this.toolParents.get(p) ?? []), p] : []
  }

  private async doStart(opts: OpenOptions): Promise<void> {
    this.openOpts = opts
    this.startupRetries = 0
    this.useFallbackProfileArgs = false
    this.lastAttemptArgvKey = undefined
    this.effortUnsupportedNoticeEmitted = false
    this.botRuntime = opts.botRuntime
    this.sessionAttachmentDir = opts.sessionAttachmentDir
    this.mode = opts.botRuntime ? (opts.botRuntime.permissionMode ?? 'full') : (opts.mode ?? 'full')
    this.cwd = opts.botRuntime ? resolveBotWorkingDir(opts.botRuntime, opts.cwd) : opts.cwd
    this.effort = undefined
    this.deferredEffort = undefined
    this.planMode = opts.botRuntime ? false : (opts.planMode === true || opts.modeId === 'plan' || this.mode === 'read')
    // A resumed CLI does not emit system/init until its first user message. Publish engineRef immediately.
    if (opts.engineRef !== undefined) {
      this.cliSessionId = opts.engineRef
    }
    if (opts.pluginMcp && !this.remote) {
      const serverName = opts.pluginMcp.serverName || 'aa'
      const pluginMcpFile = join(tmpdir(), `aa-plugin-mcp-${randomUUID().slice(0, 12)}.json`)
      writeFileSync(
        pluginMcpFile,
        JSON.stringify({
          mcpServers: {
            [serverName]: {
              type: 'http',
              url: opts.pluginMcp.url,
              headers: { Authorization: `Bearer ${opts.pluginMcp.token}` },
            },
          },
        }),
        { mode: 0o600, flag: 'wx' },
      )
      this.ephemeralPluginMcpPath = pluginMcpFile
    }
    try {
      await this.spawnAttempt(opts, false)
    } catch (err) {
      this.dead = true
      this.cleanupEphemeralPluginMcp()
      throw err
    }
  }

  private resolveBaseSpecArgs(): string[] {
    const raw = this.spec.args ?? []
    if (!this.specIncludesProfileArgs || !this.profile?.args || this.profile.args.length === 0) {
      return [...raw]
    }
    const profArgs = this.profile.args
    if (
      raw.length >= profArgs.length
      && profArgs.every((a, idx) => raw[raw.length - profArgs.length + idx] === a)
    ) {
      return raw.slice(0, raw.length - profArgs.length)
    }
    return [...raw]
  }

  private async spawnAttempt(opts: OpenOptions, isRetry: boolean): Promise<void> {
    if (this.closedByCaller) return
    const mergedSpecEnv: Record<string, string> = {
      ...(this.profile?.env ?? {}),
      ...(this.spec.env ?? {}),
    }
    const explicitEnvKeys = new Set(Object.keys(mergedSpecEnv))
    const baseUserEnv = this.remote
      ? { ...mergedSpecEnv }
      : sanitizeClaudeConfigDir(stripRejectedClaudeApiKey(cleanEnv(process.env, mergedSpecEnv), { explicitKeys: explicitEnvKeys }))
    const effectiveEnv: Record<string, string> = opts.botRuntime
      ? applyClaudeAutoUpdaterSuppression(
          { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1', ...opts.botRuntime.isolatedEnv },
          opts.botRuntime.isolatedEnv,
        )
      : applyClaudeAutoUpdaterSuppression(
          { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1', ...baseUserEnv },
          mergedSpecEnv,
        )

    this.configDir = opts.botRuntime
      ? opts.botRuntime.configDir
      : (effectiveEnv['CLAUDE_CONFIG_DIR'] ?? (this.remote ? undefined : claudeConfigDirFor(this.spec, this.claudeRoot)))

    const bin = this.remote
      ? (this.resolveRemoteBin
          ? await this.resolveRemoteBin()
          : await whichRemoteClaudeBin(this.remote, this.spec.command, this.extraSearchDirs))
      : (resolveClaudeLocalBin(this.spec.command, mergedSpecEnv, this.extraSearchDirs)
          ?? resolveClaudeLocalBin(this.spec.command, effectiveEnv, this.extraSearchDirs))
    if (this.closedByCaller) return
    if (!bin) {
      throw Object.assign(
        new Error(this.remote ? `${this.spec.command}: not found on ${this.remote.label}` : `${this.spec.command}: not found`),
        { code: 'NOT_FOUND' },
      )
    }
    const leadingRunnerArgs = extractLeadingRunnerArgs(this.spec.args)
    const versionArgs = this.profile?.versionArgs
    const customParser = compileVersionPattern(this.profile?.versionPattern)
    this.binKey = await this.caps.resolveBinKey({
      binPath: bin,
      command: this.spec.command,
      prefixArgs: leadingRunnerArgs,
      versionArgs,
      ...(customParser ? { customParser } : {}),
      remote: this.remote,
      hostKey: this.hostKey,
      cwd: this.cwd,
      env: effectiveEnv,
    })
    if (this.closedByCaller) return
    const capTarget = {
      binKey: this.binKey,
      binPath: bin,
      command: this.spec.command,
      prefixArgs: leadingRunnerArgs,
      versionArgs,
      ...(customParser ? { customParser } : {}),
      remote: this.remote,
      hostKey: this.hostKey,
      configDir: this.configDir,
      env: effectiveEnv,
      cwd: this.cwd,
      startProbe: !this.remote && (!leadingRunnerArgs || leadingRunnerArgs.length === 0),
      ...(this.diagnostics ? { diagnostics: this.diagnostics } : {}),
    }
    const allowDangerSupport = await this.caps.checkFeature('allowDangerouslySkipPermissions', capTarget)
    if (this.closedByCaller) return
    const settingSourcesSupport = await this.caps.checkFeature('settingSources', capTarget)
    if (this.closedByCaller) return
    const effortSupport = opts.effort !== undefined ? await this.caps.checkFeature('effortFlag', capTarget) : 'unknown'
    if (this.closedByCaller) return
    const thinkingDisplaySupport = await this.caps.checkFeature('thinkingDisplay', capTarget)
    if (this.closedByCaller) return
    const enterpriseManagedMcp = this.caps.isEnterpriseManagedMcpRefused(this.hostKey, { checkLocalFile: !this.remote })
    const strictMcpRefused = enterpriseManagedMcp || this.caps.isFlagRefused(this.binKey, '--strict-mcp-config', this.configDir, this.hostKey)
    const includePartialRefused = this.caps.isFlagRefused(this.binKey, '--include-partial-messages', this.configDir, this.hostKey)
    const disallowedToolsRefused = this.caps.isFlagRefused(this.binKey, '--disallowedTools', this.configDir, this.hostKey)
    const appendSystemPromptRefused = this.caps.isFlagRefused(this.binKey, '--append-system-prompt', this.configDir, this.hostKey)
    const rootBlocked = (!this.remote && isRunningAsRoot()) || this.caps.isRootBypassRefused(this.hostKey)

    const coreArgs: string[] = ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
    if (!includePartialRefused) {
      coreArgs.push('--include-partial-messages')
    } else {
      this.diagnostics?.record('claude_flag_dropped', 'warn', 'Omitted --include-partial-messages after CLI refusal', { flag: '--include-partial-messages' })
    }
    if (opts.engineRef !== undefined) coreArgs.push('--resume', opts.engineRef)
    const pluginMcpFile = this.ephemeralPluginMcpPath
    const mcpConfigRefused = this.caps.isFlagRefused(this.binKey, '--mcp-config', this.configDir, this.hostKey)

    if (opts.botRuntime) {
      if (mcpConfigRefused) {
        throw Object.assign(
          new Error('Enterprise policy (disableSideloadFlags) blocks --mcp-config required for isolated Bot MCP servers'),
          { code: 'E_CLAUDE_ENTERPRISE_POLICY' },
        )
      }
      if (settingSourcesSupport !== 'unsupported') {
        coreArgs.push('--setting-sources', '')
      } else {
        this.diagnostics?.record('claude_flag_dropped', 'warn', 'Omitted --setting-sources (unsupported by installed Claude CLI)', { flag: '--setting-sources' })
      }
      if (!strictMcpRefused) {
        coreArgs.push('--strict-mcp-config')
      } else {
        this.diagnostics?.record('claude_flag_dropped', 'info', 'Omitted --strict-mcp-config (enterprise MCP or CLI refusal)', { flag: '--strict-mcp-config' })
      }
      coreArgs.push('--mcp-config', opts.botRuntime.mcpConfigPath)
      if (pluginMcpFile) {
        coreArgs.push('--mcp-config', pluginMcpFile)
      }
      const disallowed: string[] = []
      if (opts.botRuntime.executionStance === 'delegate_only') {
        disallowed.push(...CLAUDE_STEWARD_DISALLOWED_TOOLS)
      }
      if (strictMcpRefused) {
        disallowed.push(
          ...computeEnterpriseBotDisallowedTools(
            this.remote ? undefined : this.caps.managedMcpFilePath(),
            opts.botRuntime.allowedMcpServerNames,
          ),
        )
      }
      if (disallowed.length > 0 && !disallowedToolsRefused) {
        coreArgs.push('--disallowedTools', [...new Set(disallowed)].join(','))
      } else if (disallowed.length > 0 && disallowedToolsRefused) {
        this.diagnostics?.record('claude_flag_dropped', 'warn', 'Omitted --disallowedTools after CLI refusal', { flag: '--disallowedTools' })
      }
      if (opts.botRuntime.systemContract) {
        if (appendSystemPromptRefused) {
          const msg = 'Claude Code CLI refused --append-system-prompt, which is required to enforce the isolated Bot system contract. Upgrade Claude Code CLI to a version supporting --append-system-prompt.'
          this.diagnostics?.record('claude_bot_system_contract_refused', 'error', msg, { flag: '--append-system-prompt' })
          const installedVersion = this.observedCliVersion ?? (this.binKey ? this.caps.getCachedVersion(this.binKey) : undefined)
          throw new ProtocolError('E_CLI_VERSION_UNSUPPORTED', msg, {
            agent: 'claude',
            flag: '--append-system-prompt',
            ...(installedVersion ? { installedVersion } : {}),
            upgradeHint: this.profile?.installHint ?? STRUCTURED_CLI_SPECS.claude.installHint,
          })
        }
        coreArgs.push('--append-system-prompt', opts.botRuntime.systemContract)
      }
      const isClampedReadOnly = isBotRuntimeReadOnlyClamped(opts.botRuntime) || isBotRuntimeReadOnlyLocked(opts.botRuntime)
      if (isClampedReadOnly) {
        this.mode = 'read'
        this.planMode = true
        this.modeId = 'plan'
        this.lastNonPlanModeId = 'default'
      } else {
        const requestedBotModeId = opts.botRuntime.permissionModeId ?? opts.modeId
        const logicalModeId = requestedBotModeId && isClaudeMode(requestedBotModeId)
          ? requestedBotModeId
          : MODE_FLAG[this.mode]
        this.planMode = logicalModeId === 'plan' || opts.planMode === true
        this.modeId = this.planMode ? 'plan' : logicalModeId
        const impliedTier = tierOfClaudeMode(this.modeId)
        if (impliedTier !== undefined) this.mode = impliedTier
        this.lastNonPlanModeId = logicalModeId !== 'plan' ? logicalModeId : MODE_FLAG[this.mode === 'read' ? 'full' : this.mode]
      }
      coreArgs.push('--permission-mode', 'default')
    } else {
      if (pluginMcpFile && !mcpConfigRefused) {
        coreArgs.push('--mcp-config', pluginMcpFile)
      } else if (pluginMcpFile && mcpConfigRefused) {
        const serverName = opts.pluginMcp?.serverName || 'aa'
        this.emitter.emit({
          kind: 'notice',
          tone: 'warn',
          code: 'E_CLAUDE_SIDELOAD_REFUSED',
          text: `Organization managed settings (disableSideloadFlags) blocked --mcp-config; plugin MCP server "${serverName}" was not mounted.`,
          details: { serverName },
        })
        this.diagnostics?.record(
          'claude_sideload_refused',
          'warn',
          `Plugin MCP server "${serverName}" omitted due to disableSideloadFlags`,
          { serverName },
        )
      }
      if (opts.system !== undefined && !appendSystemPromptRefused) {
        coreArgs.push('--append-system-prompt', opts.system)
      } else if (opts.system !== undefined && appendSystemPromptRefused) {
        this.diagnostics?.record('claude_flag_dropped', 'warn', 'Omitted --append-system-prompt after CLI refusal', { flag: '--append-system-prompt' })
      }
      let requestedModeId: string
      if (this.planMode) {
        requestedModeId = 'plan'
        this.lastNonPlanModeId = this.mode === 'read' ? 'default' : MODE_FLAG[this.mode]
      } else if (opts.modeId && isClaudeMode(opts.modeId)) {
        requestedModeId = opts.modeId
        this.lastNonPlanModeId = opts.modeId
        this.mode = tierOfClaudeMode(opts.modeId) ?? this.mode
      } else {
        if (opts.modeId && !isRetry) {
          this.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_CLAUDE_MODE_UNKNOWN', text: `Claude Code has no permission mode "${opts.modeId}"; starting in ${MODE_FLAG[this.mode]} (the "${this.mode}" tier) instead.` })
        }
        requestedModeId = MODE_FLAG[this.mode]
        this.lastNonPlanModeId = this.mode === 'read' ? 'default' : MODE_FLAG[this.mode]
      }

      if (requestedModeId === 'bypassPermissions') {
        if (rootBlocked) {
          this.mode = 'write'
          this.planMode = false
          this.modeId = 'acceptEdits'
          this.lastNonPlanModeId = 'acceptEdits'
          coreArgs.push('--permission-mode', 'acceptEdits')
          this.emitter.emit({
            kind: 'notice',
            tone: 'warn',
            code: 'E_CLAUDE_ROOT_BYPASS_DEGRADED',
            text: 'Claude Code does not permit --dangerously-skip-permissions as root; degraded to acceptEdits.',
          })
          this.diagnostics?.record('claude_root_bypass_degraded', 'warn', 'Degraded bypassPermissions to acceptEdits under root')
        } else {
          this.mode = 'full'
          this.planMode = false
          this.modeId = 'bypassPermissions'
          this.lastNonPlanModeId = 'bypassPermissions'
          this.startupRequestedBypass = true
          coreArgs.push('--dangerously-skip-permissions')
        }
      } else {
        this.modeId = requestedModeId
        this.planMode = requestedModeId === 'plan'
        coreArgs.push('--permission-mode', requestedModeId)
        const isScriptedNodeShim = !this.remote && this.spec.command === process.execPath && Boolean(this.spec.args?.length)
        // Fail closed on `unknown` for all real binaries and SSH remotes; keep scripted Node test-shim compatibility.
        if (!rootBlocked && (allowDangerSupport === 'supported' || (isScriptedNodeShim && allowDangerSupport !== 'unsupported'))) {
          coreArgs.push('--allow-dangerously-skip-permissions')
        }
      }
    }

    const effectiveModel = opts.model && opts.model !== 'default' ? opts.model : opts.botRuntime?.providerAuth?.model
    if (effectiveModel !== undefined && effectiveModel !== 'default') coreArgs.push('--model', effectiveModel)

    const hasExplicitThinkingDisplay = [...(this.spec.args ?? []), ...(this.profile?.extraArgs ?? [])]
      .some((a) => a === '--thinking-display' || a.startsWith('--thinking-display='))
    if (thinkingDisplaySupport === 'supported' && !hasExplicitThinkingDisplay) {
      coreArgs.push('--thinking-display', 'summarized')
    }

    if (opts.effort !== undefined) {
      if (effortSupport === 'supported') {
        coreArgs.push('--effort', opts.effort)
        this.effort = opts.effort
        this.deferredEffort = undefined
      } else if (effortSupport === 'unknown') {
        this.effort = undefined
        this.deferredEffort = opts.effort
      } else {
        this.effort = undefined
        this.deferredEffort = undefined
        if (!this.effortUnsupportedNoticeEmitted) {
          this.effortUnsupportedNoticeEmitted = true
          this.emitter.emit({
            kind: 'notice',
            tone: 'warn',
            code: 'E_EFFORT_UNSUPPORTED',
            text: `Claude Code CLI does not support reasoning effort "${opts.effort}"; starting with default effort.`,
            details: { effort: opts.effort },
          })
          this.diagnostics?.record(
            'claude_effort_unsupported',
            'warn',
            `Ignored startup effort "${opts.effort}" (unsupported by installed Claude CLI)`,
            { effort: opts.effort },
          )
        }
      }
    }

    const filteredExtra = this.profile?.extraArgs && this.profile.extraArgs.length > 0
      ? filterRefusedOptionalArgs(
          this.profile.extraArgs,
          (flag) => this.caps.isFlagRefused(this.binKey, flag, this.configDir, this.hostKey),
        )
      : { args: [] as string[], dropped: [] as string[] }
    if (filteredExtra.dropped.length > 0) {
      this.diagnostics?.record(
        'claude_extra_args_dropped',
        'warn',
        `Omitted refused profile extraArgs: ${filteredExtra.dropped.join(', ')}`,
        { dropped: filteredExtra.dropped },
      )
    }
    const fullModeArgs = !opts.botRuntime && this.mode === 'full' && this.profile?.fullModeArgs && this.profile.fullModeArgs.length > 0
      ? this.profile.fullModeArgs
      : []

    const baseSpecArgs = this.resolveBaseSpecArgs()
    const primaryProfileArgs = this.profile?.args ?? []
    const assembleArgs = (useFallback: boolean): string[] => {
      const profArgs = useFallback && this.profile?.fallbackArgs !== undefined
        ? this.profile.fallbackArgs
        : primaryProfileArgs
      const extra = useFallback && primaryProfileArgs.length === 0 ? [] : filteredExtra.args
      return [
        ...baseSpecArgs,
        ...profArgs,
        ...coreArgs,
        ...extra,
        ...fullModeArgs,
        '--permission-prompt-tool', 'stdio',
      ]
    }

    let args = assembleArgs(this.useFallbackProfileArgs)
    let argvKey = JSON.stringify(args)
    if (isRetry && this.lastAttemptArgvKey !== undefined && argvKey === this.lastAttemptArgvKey) {
      if (!this.useFallbackProfileArgs && this.profile?.fallbackArgs !== undefined) {
        const fbArgs = assembleArgs(true)
        const fbKey = JSON.stringify(fbArgs)
        if (fbKey !== this.lastAttemptArgvKey) {
          this.useFallbackProfileArgs = true
          args = fbArgs
          argvKey = fbKey
          this.diagnostics?.record(
            'claude_profile_fallback_args',
            'warn',
            `Retrying Claude CLI startup using profile.fallbackArgs (${this.profile.fallbackArgs.join(' ') || 'empty'})`,
            { fallbackArgs: [...this.profile.fallbackArgs] },
          )
        } else {
          throw Object.assign(new Error('Claude startup retry would produce identical arguments'), { code: 'E_RETRY_UNCHANGED' })
        }
      } else {
        throw Object.assign(new Error('Claude startup retry would produce identical arguments'), { code: 'E_RETRY_UNCHANGED' })
      }
    }
    this.lastAttemptArgvKey = argvKey

    if (this.closedByCaller) return
    let proc: SupervisedProcess
    if (this.remote) {
      proc = this.remote.spawn({
        command: bin,
        args,
        cwd: this.cwd,
        env: effectiveEnv,
        persistent: true,
      })
    } else {
      const launch = resolveLaunchWithEffectivePath(bin, args, effectiveEnv)
      proc = spawnSupervisedProcess({
        command: launch.file,
        args: launch.args,
        cwd: this.cwd,
        env: launch.env ? { ...effectiveEnv, ...launch.env } : effectiveEnv,
        ...(launch.env && Object.keys(launch.env).length > 0 ? { preserveEnv: launch.env } : {}),
        ...(launch.options?.windowsVerbatimArguments !== undefined
          ? { windowsVerbatimArguments: launch.options.windowsVerbatimArguments }
          : {}),
        lifetime: 'session',
        closeRequest: 'stdin-end-and-sigterm',
      })
    }
    if (this.closedByCaller) {
      void proc.stop({ immediate: true }).catch(() => undefined)
      return
    }
    this.supervised = proc
    const child = proc.child
    this.child = child
    if (this.ownership) {
      void proc.pgid.then((pgid) => {
        if (pgid && !this.dead && !this.closedByCaller && this.child === child) {
          this.ownershipHandle = this.ownership!.register({ pgid, agentId: 'claude', sessionId: this.sessionId })
        }
      })
    }
    let stderr = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (c: string) => { stderr = `${stderr}${c}`.slice(-4_000) })

    const exited = (code: number | null, reason?: string): void => {
      if (this.child !== child || this.exitEmitted) return
      const obs = stderr
        ? this.caps.observeExit(stderr, { binKey: this.binKey, configDir: this.configDir, hostKey: this.hostKey })
        : {}

      if (this.openOpts?.botRuntime && this.caps.isFlagRefused(this.binKey, '--mcp-config', this.configDir, this.hostKey)) {
        this.finalizeDead(code, 'Enterprise policy (disableSideloadFlags) blocks --mcp-config required for isolated Bot MCP servers')
        return
      }
      if (
        this.openOpts?.botRuntime?.systemContract
        && this.caps.isFlagRefused(this.binKey, '--append-system-prompt', this.configDir, this.hostKey)
      ) {
        const msg = 'Claude Code CLI refused --append-system-prompt, which is required to enforce the isolated Bot system contract.'
        const installedVersion = this.observedCliVersion ?? (this.binKey ? this.caps.getCachedVersion(this.binKey) : undefined)
        this.diagnostics?.record('claude_bot_system_contract_refused', 'error', msg, { flag: '--append-system-prompt' })
        this.emitter.emit({
          kind: 'notice',
          tone: 'error',
          code: 'E_CLI_VERSION_UNSUPPORTED',
          text: msg,
          details: {
            flag: '--append-system-prompt',
            ...(installedVersion ? { installedVersion } : {}),
            upgradeHint: this.profile?.installHint ?? STRUCTURED_CLI_SPECS.claude.installHint,
          },
        })
        this.finalizeDead(code, msg)
        return
      }

      const hasFallbackArgsRetry = !this.useFallbackProfileArgs && this.profile?.fallbackArgs !== undefined
      const retryable = !this.sawInit
        && this.startupRetries < 3
        && !this.closedByCaller
        && code !== 0
        && this.openOpts !== undefined
        && !obs.cliTooOld
        && Boolean(
          obs.unknownFlag
          || obs.enterpriseManagedMcp
          || obs.rootBypassRefused
          || (obs.sideloadRefusedOptions && obs.sideloadRefusedOptions.length > 0)
          || hasFallbackArgsRetry,
        )
      if (retryable) {
        this.startupRetries += 1
        const prevSup = this.supervised
        this.cleanupCloseWatcher?.()
        this.cleanupCloseWatcher = undefined
        this.child = undefined
        this.supervised = undefined
        this.ownershipHandle?.remove()
        this.ownershipHandle = undefined
        if (prevSup) void prevSup.stop({ immediate: true }).catch(() => undefined)
        for (const ctrl of this.pendingControlRequests.values()) {
          clearTimeout(ctrl.timer)
          ctrl.resolve({ ok: false, error: 'Claude session retrying startup', errorCode: 'closed' })
        }
        this.pendingControlRequests.clear()
        for (const resolveInit of this.pendingInitRequests.values()) resolveInit()
        this.pendingInitRequests.clear()
        for (const resolveMcp of this.pendingMcpStatusRequests.values()) resolveMcp({ ok: false, servers: [] })
        this.pendingMcpStatusRequests.clear()
        this.clearPendingContextRequests()
        this.controlInitialized = false

        const retryReasons = [
          ...(obs.unknownFlag ? [`unknownFlag:${obs.unknownFlag}`] : []),
          ...(obs.enterpriseManagedMcp ? ['enterpriseManagedMcp'] : []),
          ...(obs.rootBypassRefused ? ['rootBypassRefused'] : []),
          ...(obs.sideloadRefusedOptions?.length ? [`sideload:${obs.sideloadRefusedOptions.join(',')}`] : []),
          ...(hasFallbackArgsRetry && !obs.unknownFlag && !obs.enterpriseManagedMcp && !obs.rootBypassRefused && !obs.sideloadRefusedOptions?.length ? ['profileFallbackArgs'] : []),
        ]
        this.diagnostics?.record(
          'claude_startup_retry',
          'warn',
          `Retrying Claude CLI startup (attempt ${this.startupRetries}) after ${retryReasons.join(', ')}`,
          { attempt: this.startupRetries, reasons: retryReasons },
        )

        const retryPromise = this.spawnAttempt(this.openOpts!, true)
          .then(() => {
            if (this.closedByCaller || this.dead) return
            if (this.cancelRequested) {
              this.cancelRequested = false
              if (this.running) {
                this.running = false
                this.currentTurnHasActivity = false
                this.lastTurnAttachments = undefined
                for (const r of this.idleWaiters.splice(0)) r()
                this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
                this.scheduleIdle()
              }
              return
            }
            if (!this.running) return
            if (this.initialUserFrame !== undefined) {
              this.send(this.initialUserFrame)
            }
          })
          .catch((retryErr: unknown) => {
            if (this.closedByCaller) return
            if ((retryErr as { code?: string })?.code === 'E_RETRY_UNCHANGED') {
              const tail = stderr.trim().split('\n').slice(-3).join(' ')
              const combined = [reason, tail].filter(Boolean).join(': ')
              this.finalizeDead(code, combined || undefined)
              return
            }
            const msg = retryErr instanceof Error ? retryErr.message : String(retryErr)
            this.finalizeDead(code, msg)
          })
          .finally(() => {
            if (this.activeRetry === retryPromise) this.activeRetry = undefined
          })
        this.activeRetry = retryPromise
        return
      }

      if (obs.cliTooOld) {
        const installedVersion = this.observedCliVersion
          ?? (this.binKey ? this.caps.getCachedVersion(this.binKey) : undefined)
        this.emitter.emit({
          kind: 'notice',
          tone: 'error',
          code: 'E_CLI_VERSION_UNSUPPORTED',
          text: `Claude Code CLI version ${obs.cliTooOld.requiredVersion} or newer is required for this model.`,
          details: {
            minimumVersion: obs.cliTooOld.requiredVersion,
            ...(installedVersion ? { installedVersion } : {}),
            upgradeHint: this.profile?.installHint ?? STRUCTURED_CLI_SPECS.claude.installHint,
          },
        })
      }
      const tail = stderr.trim().split('\n').slice(-3).join(' ')
      const combined = [reason, tail].filter(Boolean).join(': ')
      this.finalizeDead(code, combined || undefined)
    }

    child.stdin?.on('error', () => {
      /* handled via child close / retry; never flip this.dead prematurely on transient EPIPE */
    })
    this.cleanupCloseWatcher?.()
    this.cleanupCloseWatcher = onChildClosedAfterExit(child, (code, sig) => {
      exited(code, sig ? `signal ${sig}` : undefined)
    })
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', lineSplitter((line) => {
      if (this.child === child) this.onLine(line)
    }))
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => { resolve() })
      child.once('error', (e) => {
        reject(new Error(`${this.spec.command} could not start: ${e.message}`))
      })
    })
    if (this.closedByCaller) {
      this.cleanupCloseWatcher?.()
      this.cleanupCloseWatcher = undefined
      if (this.supervised === proc) this.supervised = undefined
      if (this.child === child) this.child = undefined
      await proc.stop({ immediate: true }).catch(() => undefined)
      return
    }
  }

  private finalizeDead(code: number | null, combined?: string): void {
    if (this.exitEmitted) return
    const hadDeferredIdle = this.deferredIdleTimer !== undefined
    this.clearDeferredIdleTimer()
    this.cleanupCloseWatcher?.()
    this.cleanupCloseWatcher = undefined
    this.exitEmitted = true
    this.dead = true
    if (hadDeferredIdle && code === 0 && this.running) {
      this.settleTurnFromIdleState({ skipContextRefresh: true, allowWhenDead: true })
    }
    this.idleSettledPendingResult = false
    this.idleSettledAt = 0
    this.currentTurnHasActivity = false
    clearTimeout(this.idleTimer)
    this.resolveIds(undefined)
    for (const [reqId, fn] of this.pending) {
      this.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId }, this.pendingPaths.get(reqId))
      fn(false, false)
    }
    this.pending.clear()
    this.pendingPaths.clear()
    for (const resolveStop of this.pendingStopRequests.values()) resolveStop(false)
    this.pendingStopRequests.clear()
    for (const side of this.pendingSideQuestions.values()) {
      clearTimeout(side.timer)
      side.reject(Object.assign(new Error('Claude session exited before side question completed'), { code: 'E_AGENT_UNAVAILABLE' }))
    }
    this.pendingSideQuestions.clear()
    for (const ctrl of this.pendingControlRequests.values()) {
      clearTimeout(ctrl.timer)
      ctrl.resolve({ ok: false, error: 'Claude session exited', errorCode: 'closed' })
    }
    this.pendingControlRequests.clear()
    for (const resolveInit of this.pendingInitRequests.values()) resolveInit()
    this.pendingInitRequests.clear()
    for (const resolveMcp of this.pendingMcpStatusRequests.values()) resolveMcp({ ok: false, servers: [] })
    this.pendingMcpStatusRequests.clear()
    this.clearPendingContextRequests()
    this.tasks.clear()
    this.fgTasks.clear()
    this.activeCalls.clear()
    this.compacting = false
    this.steeredPending = false
    this.steeredViaCompactionNext = false
    this.sawPostCompactSteerActivity = false
    this.settleAllRunningSubagents(code === 0 ? 'done' : 'failed')
    this.cleanupEphemeralPluginMcp()
    const sup = this.supervised
    this.supervised = undefined
    this.child = undefined
    if (sup) void sup.stop({ immediate: true }).catch(() => undefined)
    this.ownershipHandle?.remove()
    this.ownershipHandle = undefined
    if (this.running) {
      this.running = false
      const fallbackReason = this.remote && code === 255
        ? `SSH connection to ${this.remote.label} dropped (exit 255)`
        : `Claude exited (${String(code)})`
      this.emitter.emit({
        kind: 'turn_ended',
        outcome: code === 0
          ? { kind: 'completed' }
          : { kind: 'failed', failure: 'runtime_exited', reason: clampChars(combined || fallbackReason, 8_000) },
      })
    }
    this.emitter.emit({ kind: 'exited', code, ...(combined ? { reason: clampChars(combined, 2_000) } : {}) })
  }

  private cleanupEphemeralPluginMcp(): void {
    if (!this.ephemeralPluginMcpPath) return
    try { unlinkSync(this.ephemeralPluginMcpPath) } catch { /* best-effort cleanup */ }
    this.ephemeralPluginMcpPath = undefined
  }

  private onLine(line: string): void {
    let ev: Record<string, unknown>
    try {
      const p: unknown = JSON.parse(line)
      if (p === null || typeof p !== 'object' || Array.isArray(p)) return
      ev = p as Record<string, unknown>
    } catch { return }
    const path = this.pathOf(ev)
    // A refused `set_permission_mode` (e.g. bypass_not_launched on an older CLI) must not leave the UI showing a mode
    // the CLI is not running: roll the reported mode back to the last one the CLI confirmed and say why.
    if (ev.type === 'control_response') {
      const r = ev.response as { subtype?: unknown; request_id?: unknown; response?: Record<string, unknown>; error?: unknown; error_code?: unknown } | undefined
      const rid = typeof r?.request_id === 'string' ? r.request_id : ''
      const initResolver = this.pendingInitRequests.get(rid)
      if (initResolver !== undefined) {
        this.pendingInitRequests.delete(rid)
        this.controlInitialized = true
        initResolver()
        return
      }
      const mcpResolver = this.pendingMcpStatusRequests.get(rid)
      if (mcpResolver !== undefined) {
        this.pendingMcpStatusRequests.delete(rid)
        const ok = r?.subtype !== 'error'
        const rawServers = ok && Array.isArray(r?.response?.['mcpServers'])
          ? (r!.response!['mcpServers'] as Array<Record<string, unknown>>)
          : []
        mcpResolver({ ok, servers: rawServers })
        return
      }
      const stopResolver = this.pendingStopRequests.get(rid)
      if (stopResolver !== undefined) {
        this.pendingStopRequests.delete(rid)
        stopResolver(r?.subtype !== 'error')
        return
      }
      const sidePending = this.pendingSideQuestions.get(rid)
      if (sidePending !== undefined) {
        this.pendingSideQuestions.delete(rid)
        clearTimeout(sidePending.timer)
        if (r?.subtype === 'error') {
          const errMsg = String(r.error ?? r.error_code ?? 'Claude side question failed').slice(0, 500)
          const errCode = typeof r.error_code === 'string' ? r.error_code : undefined
          const code = isUnsupportedSideQuestionError(errMsg, errCode) ? 'E_FORK_UNSUPPORTED' : 'E_AGENT_UNAVAILABLE'
          sidePending.reject(Object.assign(new Error(errMsg), { code }))
        } else {
          const rawResp = r?.response?.['response']
          const synthetic = r?.response?.['synthetic'] === true
          if (typeof rawResp !== 'string') {
            sidePending.reject(Object.assign(new Error('Claude side question returned no answer'), { code: 'E_FORK_UNSUPPORTED' }))
          } else {
            const text = rawResp.trim()
            if (text === '' || (synthetic && text.startsWith('(API error:'))) {
              sidePending.reject(Object.assign(new Error(text || 'Claude side question returned an empty answer'), { code: 'E_AGENT_UNAVAILABLE' }))
            } else {
              sidePending.resolve(text)
            }
          }
        }
        return
      }
      const ctxReq = this.pendingContextRequests.get(rid)
      if (ctxReq !== undefined) {
        this.pendingContextRequests.delete(rid)
        clearTimeout(ctxReq.timer)
        if (r?.subtype === 'error') {
          const errPayload = {
            error: typeof r.error === 'string' ? r.error : undefined,
            errorCode: typeof r.error_code === 'string' ? r.error_code : undefined,
          }
          if (isTransientControlError(errPayload)) return
          if (ctxReq.withSummary && !this.contextUsageSummaryUnsupported) {
            // Fall back ONCE to bare `get_context_usage` before latching `contextUsageUnsupported = true`.
            this.contextUsageSummaryUnsupported = true
            this.requestContextUsage(true)
            return
          }
          // Latch off get_context_usage on non-transient unsupported control error.
          this.contextUsageUnsupported = true
          return
        }
        if (r?.subtype === 'success' && r.response && typeof r.response === 'object') {
          const total = typeof r.response['totalTokens'] === 'number' && Number.isFinite(r.response['totalTokens']) ? Math.round(r.response['totalTokens']) : undefined
          const rawMax = typeof r.response['rawMaxTokens'] === 'number' && Number.isFinite(r.response['rawMaxTokens']) && r.response['rawMaxTokens'] > 0
            ? Math.round(r.response['rawMaxTokens'])
            : undefined
          const max = rawMax ?? (typeof r.response['maxTokens'] === 'number' && Number.isFinite(r.response['maxTokens']) && r.response['maxTokens'] > 0 ? Math.round(r.response['maxTokens']) : undefined)
          const pct = typeof r.response['percentage'] === 'number' && Number.isFinite(r.response['percentage']) ? r.response['percentage'] : undefined
          if (max !== undefined && max > 0) this.contextWindow = max
          if (total !== undefined && max !== undefined && max > 0) {
            this.emitter.emit({
              kind: 'usage',
              usage: {
                context: { tokens: total, contextWindow: max, percent: pct ?? Math.round((total / max) * 1000) / 10 },
              },
            })
          }
        }
        return
      }
      const ctrl = this.pendingControlRequests.get(rid)
      if (ctrl !== undefined) {
        this.pendingControlRequests.delete(rid)
        if (r?.subtype === 'error') {
          ctrl.resolve({
            ok: false,
            error: String(r.error ?? r.error_code ?? 'unknown error').slice(0, 500),
            ...(typeof r.error_code === 'string' ? { errorCode: r.error_code } : {}),
          })
        } else {
          ctrl.resolve({
            ok: true,
            ...(r?.response && typeof r.response === 'object' ? { response: r.response } : {}),
          })
        }
        return
      }
    }
    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init') {
          this.sawInit = true
          this.initialUserFrame = undefined
          if (typeof ev.session_id === 'string' && ev.session_id !== '') {
            this.cliSessionId = ev.session_id
          }
          if (this.cliSessionId) this.resolveIds(this.cliSessionId)
          if (typeof ev.model === 'string' && ev.model !== '') {
            if (this.initModel !== undefined && this.initModel !== ev.model) {
              resetClaudePermissionLadderOnModelChange(this.permissionLadder)
            }
            this.initModel = ev.model
            this.currentModelId = ev.model
            this.emitter.emit({ kind: 'model', model: ev.model })
          }
          if (typeof ev['claude_code_version'] === 'string' && ev['claude_code_version'].trim() !== '') {
            const parsedVer = parseClaudeCliVersion(ev['claude_code_version'])
            if (parsedVer) {
              this.observedCliVersion = parsedVer
              if (this.binKey) {
                this.caps.recordObservedVersion(this.binKey, parsedVer, {
                  ...(this.remote ? { ttlMs: REMOTE_VERSION_TTL_MS } : {}),
                })
              }
              this.onVersionObserved?.(parsedVer, this.binKey)
            }
          }
          if (this.deferredEffort !== undefined) {
            const deferred = this.deferredEffort
            this.deferredEffort = undefined
            if (this.caps.checkFeatureSync('applyFlagSettings', this.binKey, this.configDir, this.hostKey) !== 'unsupported') {
              void this.setEffort(deferred).catch(() => undefined)
            } else {
              this.emitter.emit({
                kind: 'notice',
                tone: 'warn',
                code: 'E_EFFORT_UNSUPPORTED',
                text: `Claude Code CLI does not support reasoning effort "${deferred}"; using default effort.`,
                details: { effort: deferred },
              })
              this.diagnostics?.record(
                'claude_effort_unsupported',
                'warn',
                `Deferred effort "${deferred}" skipped (apply_flag_settings unsupported)`,
                { effort: deferred },
              )
            }
          }
          const hasSlash = Array.isArray(ev.slash_commands)
          const hasSkills = Array.isArray(ev.skills)
          if (hasSlash) {
            this.initSlashCommands = (ev.slash_commands as unknown[]).filter((x): x is string => typeof x === 'string')
          }
          if (hasSkills) {
            this.initSkills = (ev.skills as unknown[]).filter((x): x is string => typeof x === 'string')
          }
          if (hasSlash || hasSkills) {
            this.rebuildCommands(true)
          }
          if (Array.isArray(ev.tools)) {
            this.initTools = (ev.tools as unknown[]).filter((x): x is string => typeof x === 'string')
            this.onToolsUpdated?.(this.initTools)
          }
          if (Array.isArray(ev.mcp_servers)) {
            this.initMcpServers = (ev.mcp_servers as unknown[])
              .filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object')
              .map((s) => ({
                name: String(s['name'] ?? ''),
                status: String(s['status'] ?? 'unknown'),
                ...(typeof s['error'] === 'string' && s['error'] ? { error: s['error'] } : {}),
              }))
              .filter((s) => s.name !== '')
          }
          if (!this.botRuntime && typeof ev.permissionMode === 'string' && ev.permissionMode !== '') {
            const perm = ev.permissionMode
            const hadStartupBypass = this.startupRequestedBypass
            this.startupRequestedBypass = false
            const nextPlan = perm === 'plan'
            if (!nextPlan) this.lastNonPlanModeId = perm
            if (perm !== this.modeId || nextPlan !== this.planMode) {
              this.modeId = perm
              this.planMode = nextPlan
              const tier = nextPlan ? undefined : tierOfClaudeMode(perm)
              if (tier !== undefined) this.mode = tier
              this.emitter.emit({ kind: 'mode_changed', planMode: nextPlan, modeId: perm, ...(tier !== undefined ? { permissionMode: tier } : {}) })
            }
            // Orca EG/Ntd parity: if enterprise settings silently downgraded startup bypassPermissions,
            // latch bypassDisabled and silently probe auto -> default without clobbering concurrent user mode switches.
            if (hadStartupBypass && !nextPlan && perm !== 'bypassPermissions') {
              this.permissionLadder.bypassDisabled = true
              if (perm === 'default') {
                void this.applyPermissionModeWithLadder('auto', { allowLadder: true, silent: true }).catch(() => undefined)
              }
            }
          }
        } else if (ev.subtype === 'commands_changed') {
          if (Array.isArray(ev['commands'])) {
            const parsedCmds = parseClaudeCommandsChanged(ev['commands'])
            this.sdkCommands = parsedCmds.sdkCommands
            this.initSlashCommands = parsedCmds.slashNames
            this.initSkills = reconcileClaudeInitSkills(this.initSkills, parsedCmds, ev['skills'])
            this.rebuildCommands(true, true)
          }
        } else if (ev.subtype === 'session_state_changed') {
          const stateVal = typeof ev['state'] === 'string' ? ev['state'].trim().toLowerCase() : ''
          if (stateVal === 'running') {
            if (path.length === 0) this.clearDeferredIdleTimer()
            this.resumeLateSteerTurnIfNeeded(path)
            if (path.length === 0 && this.running) {
              this.currentTurnHasActivity = true
              this.idleSettledPendingResult = false
            }
          } else if (stateVal === 'idle' && path.length === 0 && this.running) {
            // Never settle a turn on session_state_changed:idle while a mid-turn steer preemption is pending,
            // except when a compaction-next steer already emitted post-compaction activity in this turn.
            if (this.steeredPending && !(this.steeredViaCompactionNext && this.sawPostCompactSteerActivity)) break
            // Defer idle fallback briefly so an immediately following `result` frame (especially `is_error: true`)
            // remains the authoritative turn ender; if no `result` arrives, the timer settles cleanly.
            if (this.deferredIdleTimer === undefined) {
              this.deferredIdleTimer = setTimeout(() => {
                this.settleTurnFromIdleState()
              }, 200)
              this.deferredIdleTimer.unref?.()
            }
          }
        } else if (ev.subtype === 'compact_boundary') {
          this.compacting = false
          if (this.steeredViaCompactionNext) {
            // Keep `steeredPending = true` across `compact_boundary` so when the pre-compaction turn's
            // `result` arrives, `awaitingLateSteerTurn` arms cleanly for the steered follow-up turn.
            this.sawPostCompactSteerActivity = false
          }
          this.emitter.emit({ kind: 'compaction_ended', outcome: 'completed' })
        } else if (ev.subtype === 'status') {
          if (ev.status === 'requesting') {
            if (path.length === 0) this.clearDeferredIdleTimer()
            this.resumeLateSteerTurnIfNeeded(path)
            if (path.length === 0 && this.running) {
              this.currentTurnHasActivity = true
              this.idleSettledPendingResult = false
            }
          }
          if (ev.status === 'compacting') {
            this.compacting = true
            this.emitter.emit({ kind: 'compaction_started' })
          } else if ('status' in ev) {
            this.compacting = false
          }
          if (!this.botRuntime && typeof ev.permissionMode === 'string' && ev.permissionMode !== '') {
            const perm = ev.permissionMode
            const nextPlan = perm === 'plan'
            if (!nextPlan) this.lastNonPlanModeId = perm
            if (perm !== this.modeId || nextPlan !== this.planMode) {
              this.modeId = perm
              this.planMode = nextPlan
              const tier = nextPlan ? undefined : tierOfClaudeMode(perm)
              if (tier !== undefined) this.mode = tier
              this.emitter.emit({ kind: 'mode_changed', planMode: nextPlan, modeId: perm, ...(tier !== undefined ? { permissionMode: tier } : {}) })
            }
          }
        } else if (ev.subtype === 'local_command_output') {
          if (typeof ev.content === 'string' && ev.content !== '') {
            if (this.running) this.emitter.emit({ kind: 'text_delta', text: ev.content })
            else this.emitter.emit({ kind: 'notice', tone: 'info', text: ev.content.slice(0, 2_000) })
          }
        } else if (ev.subtype === 'task_started' && typeof ev.task_id === 'string') {
          const taskId = ev.task_id
          const classified = classifyClaudeTaskFrame(ev)
          if (classified.suppressed) { this.excludedTaskIds.add(taskId); break }
          const toolUseId = typeof ev.tool_use_id === 'string' && ev.tool_use_id !== '' ? ev.tool_use_id : undefined
          const fallbackDesc = toolUseId ? this.toolCallDescriptions.get(toolUseId) : undefined
          const rawDescription = typeof ev.description === 'string' && ev.description.trim() !== '' ? ev.description.trim() : undefined
          const description = (rawDescription !== undefined ? clampChars(rawDescription, 2_000) : undefined) ?? fallbackDesc
          const childId = classified.isSubagent ? (toolUseId ?? taskId) : undefined
          if (classified.isSubagent && childId !== undefined) {
            this.ensureSubagentCatalogEntry(childId, path, {
              taskId,
              ...(description !== undefined ? { name: description } : {}),
            })
            const rec = this.subagentCatalog.get(childId)
            if (rec) rec.status = 'running'
          }
          const isBg =
            ev.background === true
            || ev.is_backgrounded === true
            || classified.nativeType === 'monitor'
            || classified.taskType === 'workflow'
          if (isBg) {
            this.fgTasks.delete(taskId)
            this.tasks.add(taskId)
          } else {
            this.fgTasks.add(taskId)
          }
          const persistent = ev.persistent === true
          this.emitter.emit({
            kind: 'task_started',
            taskId,
            taskType: classified.taskType,
            ...(classified.nativeType !== undefined ? { nativeType: clampChars(classified.nativeType, 100) } : {}),
            ...(description !== undefined ? { description } : {}),
            ...(toolUseId !== undefined ? { toolCallId: toolUseId } : {}),
            ...(childId !== undefined ? { childSessionId: childId } : {}),
            background: isBg,
            ...(persistent ? { persistent: true } : {}),
            stoppable: true,
          }, path)
        } else if (ev.subtype === 'task_progress' && typeof ev.task_id === 'string') {
          const taskId = ev.task_id
          if (this.excludedTaskIds.has(taskId)) break
          const rawDescription = typeof ev.description === 'string' && ev.description.trim() !== '' ? ev.description.trim() : undefined
          const description = rawDescription !== undefined ? clampChars(rawDescription, 2_000) : undefined
          this.emitter.emit({
            kind: 'task_updated',
            taskId,
            status: 'running',
            ...(description !== undefined ? { description } : {}),
          }, path)
        } else if (ev.subtype === 'task_updated' && typeof ev.task_id === 'string') {
          const taskId = ev.task_id
          if (this.excludedTaskIds.has(taskId)) break
          const patch = (ev.patch && typeof ev.patch === 'object' && !Array.isArray(ev.patch) ? ev.patch : ev) as Record<string, unknown>
          const rawStatus = typeof patch['status'] === 'string' ? patch['status'].toLowerCase() : undefined
          const isBg = patch['is_backgrounded'] === true || patch['background'] === true
          const description = typeof patch['description'] === 'string' && patch['description'].trim() !== '' ? clampChars(patch['description'].trim(), 2_000) : undefined
          if (rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'stopped' || rawStatus === 'killed' || rawStatus === 'cancelled' || rawStatus === 'canceled' || rawStatus === 'done' || rawStatus === 'error') {
            this.tasks.delete(taskId)
            this.fgTasks.delete(taskId)
            const finalStatus = rawStatus === 'completed' || rawStatus === 'done' ? 'completed' : rawStatus === 'failed' || rawStatus === 'error' ? 'failed' : 'stopped'
            const childId = this.taskToChildId.get(taskId)
            if (childId !== undefined) {
              const rec = this.subagentCatalog.get(childId)
              if (rec !== undefined) rec.status = finalStatus === 'completed' ? 'done' : finalStatus
            }
            this.emitter.emit({
              kind: 'task_ended',
              taskId,
              status: finalStatus,
              ...(typeof patch['error'] === 'string' ? { summary: patch['error'] } : {}),
            }, path)
          } else {
            if (isBg) {
              this.fgTasks.delete(taskId)
              this.tasks.add(taskId)
            }
            this.emitter.emit({
              kind: 'task_updated',
              taskId,
              ...(rawStatus === 'running' || rawStatus === 'pending' || rawStatus === 'paused' ? { status: rawStatus } : {}),
              ...(isBg ? { background: true, stoppable: true } : {}),
              ...(description !== undefined ? { description } : {}),
            }, path)
          }
        } else if (ev.subtype === 'background_tasks_changed') {
          const rawList = Array.isArray(ev.tasks) ? ev.tasks : []
          const seenLive = new Set<string>()
          for (const rawItem of rawList) {
            if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue
            const item = rawItem as Record<string, unknown>
            const taskId = typeof item['task_id'] === 'string' ? item['task_id'] : typeof item['id'] === 'string' ? item['id'] : undefined
            if (!taskId || this.excludedTaskIds.has(taskId)) continue
            const rawStatus = typeof item['status'] === 'string' ? item['status'].toLowerCase() : 'running'
            if (rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'stopped' || rawStatus === 'killed' || rawStatus === 'cancelled' || rawStatus === 'canceled') {
              if (this.tasks.delete(taskId)) {
                const finalStatus = rawStatus === 'completed' ? 'completed' : rawStatus === 'failed' ? 'failed' : 'stopped'
                this.settleSubagentTask(taskId, finalStatus === 'completed' ? 'done' : finalStatus)
                this.emitter.emit({ kind: 'task_ended', taskId, status: finalStatus }, path)
              }
              continue
            }
            seenLive.add(taskId)
            if (!this.tasks.has(taskId)) {
              this.fgTasks.delete(taskId)
              this.tasks.add(taskId)
              const classified = classifyClaudeTaskFrame(item)
              const desc = typeof item['description'] === 'string' && item['description'].trim() !== '' ? clampChars(item['description'].trim(), 2_000) : undefined
              this.emitter.emit({
                kind: 'task_started',
                taskId,
                taskType: classified.taskType,
                ...(classified.nativeType ? { nativeType: clampChars(classified.nativeType, 100) } : {}),
                ...(desc ? { description: desc } : {}),
                background: true,
                ...(item['persistent'] === true ? { persistent: true } : {}),
                stoppable: true,
              }, path)
            }
          }
          for (const prevId of [...this.tasks]) {
            if (!seenLive.has(prevId)) {
              this.tasks.delete(prevId)
              this.settleSubagentTask(prevId, 'done')
              this.emitter.emit({ kind: 'task_ended', taskId: prevId, status: 'completed' }, path)
            }
          }
        } else if (ev.subtype === 'task_notification' && typeof ev.task_id === 'string') {
          const taskId = ev.task_id
          const rawSt = typeof ev.status === 'string' ? ev.status.toLowerCase() : ''
          if (this.excludedTaskIds.has(taskId)) {
            if (rawSt !== 'running' && rawSt !== 'in_progress' && rawSt !== 'event' && rawSt !== 'update') {
              this.excludedTaskIds.delete(taskId)
            }
            break
          }
          if (rawSt === 'running' || rawSt === 'in_progress' || rawSt === 'event' || rawSt === 'update') {
            this.emitter.emit({
              kind: 'task_updated',
              taskId,
              status: 'running',
              ...(typeof ev.summary === 'string' && ev.summary.trim() !== '' ? { description: clampChars(ev.summary.trim(), 2_000) } : {}),
            }, path)
            break
          }
          this.tasks.delete(taskId)
          this.fgTasks.delete(taskId)
          const finalStatus = rawSt === 'completed' || rawSt === 'done' ? 'completed' : rawSt === 'stopped' || rawSt === 'killed' || rawSt === 'cancelled' || rawSt === 'canceled' ? 'stopped' : 'failed'
          this.settleSubagentTask(taskId, finalStatus === 'completed' ? 'done' : finalStatus)
          this.emitter.emit({
            kind: 'task_ended',
            taskId,
            status: finalStatus,
            ...(typeof ev.summary === 'string' ? { summary: ev.summary } : {}),
          }, path)
        }
        break
      case 'stream_event':
      case 'assistant': {
        if (path.length === 0) this.clearDeferredIdleTimer()
        this.resumeLateSteerTurnIfNeeded(path)
        if (this.running) {
          this.currentTurnHasActivity = true
          this.idleSettledPendingResult = false
          if (path.length === 0 && !this.compacting && this.steeredViaCompactionNext) {
            this.sawPostCompactSteerActivity = true
          }
        }
        const directMsg = ev.message as { id?: string; model?: string; stop_reason?: string | null; usage?: Record<string, number>; content?: unknown[] } | undefined
        const streamEvent = ev.event as { type?: string; message?: { model?: string; usage?: Record<string, number> } } | undefined
        if (path.length === 0) {
          const respModel = typeof directMsg?.model === 'string' && directMsg.model.trim()
            ? directMsg.model.trim()
            : typeof streamEvent?.message?.model === 'string' && streamEvent.message.model.trim()
              ? streamEvent.message.model.trim()
              : undefined
          if (respModel) this.lastRootResponseModel = respModel
        }
        const isStreamPrelude = directMsg?.usage === undefined && streamEvent?.type === 'message_start'
        const msgUsage = directMsg?.usage ?? (isStreamPrelude ? streamEvent?.message?.usage : undefined)
        if (msgUsage !== undefined) {
          const t = totals(msgUsage)
          if (t.input > 0 || t.output > 0) {
            if (isStreamPrelude) {
              // `message_start` carries prelude context occupancy (output=0); emit context only and do NOT mark
              // step tokens emitted, so `result.usage` still serves as fallback if no finalized `assistant` arrives.
              if (path.length === 0) {
                if (t.input > 0) this.turnContextTokens = t.input
                const win = this.contextWindow ?? null
                const pct = t.input > 0 && win !== null && win > 0 ? Math.round((t.input / win) * 1000) / 10 : null
                if (t.input > 0) {
                  this.emitter.emit({
                    kind: 'usage',
                    usage: { context: { tokens: t.input, contextWindow: win, percent: pct } },
                  })
                }
              }
            } else {
              const msgId = typeof directMsg?.id === 'string' && directMsg.id.trim() !== '' ? directMsg.id.trim() : undefined
              if (msgId !== undefined) {
                // Claude CLI emits one `assistant` frame per content block sharing the same API `message.id`.
                // Buffer per lane and flush once per `message.id` (on non-null `stop_reason`, next `message.id`, or `result`).
                const laneKey = JSON.stringify(path)
                const prev = this.pendingAssistantUsage.get(laneKey)
                if (prev && prev.messageId !== msgId) {
                  this.flushPendingAssistantUsage(laneKey)
                }
                const cur = this.pendingAssistantUsage.get(laneKey)
                const merged: ReturnType<typeof totals> = cur && cur.messageId === msgId
                  ? {
                      input: Math.max(cur.tokens.input, t.input),
                      output: Math.max(cur.tokens.output, t.output),
                      ...(Math.max(cur.tokens.cacheRead ?? 0, t.cacheRead ?? 0) > 0 ? { cacheRead: Math.max(cur.tokens.cacheRead ?? 0, t.cacheRead ?? 0) } : {}),
                      ...(Math.max(cur.tokens.cacheWrite ?? 0, t.cacheWrite ?? 0) > 0 ? { cacheWrite: Math.max(cur.tokens.cacheWrite ?? 0, t.cacheWrite ?? 0) } : {}),
                    }
                  : t
                this.pendingAssistantUsage.set(laneKey, { messageId: msgId, tokens: merged, path: [...path] })
                if (path.length === 0 && merged.input > 0) this.turnContextTokens = merged.input
                if (typeof directMsg?.stop_reason === 'string' && directMsg.stop_reason !== '') {
                  this.flushPendingAssistantUsage(laneKey)
                }
              } else if (path.length === 0) {
                if (t.input > 0) this.turnContextTokens = t.input
                this.emittedStepTokensThisTurn = true
                const win = this.contextWindow ?? null
                const pct = t.input > 0 && win !== null && win > 0 ? Math.round((t.input / win) * 1000) / 10 : null
                this.emitter.emit({
                  kind: 'usage',
                  usage: {
                    ...(t.input > 0 ? { context: { tokens: t.input, contextWindow: win, percent: pct } } : {}),
                    tokens: t,
                  },
                })
              } else {
                this.emitter.emit({ kind: 'usage', usage: { tokens: t } }, path)
              }
            }
          }
        }
        const parentId = typeof ev.parent_tool_use_id === 'string' && ev.parent_tool_use_id !== '' ? ev.parent_tool_use_id : undefined
        if (parentId !== undefined && !this.excludedTaskIds.has(parentId) && !this.subagentCatalog.has(parentId)) {
          this.ensureSubagentCatalogEntry(parentId, path.slice(0, -1))
        }
        for (const body of this.content.project(ev, path)) {
          if (body.kind === 'tool_call_started' && typeof body.callId === 'string') {
            this.activeCalls.add(body.callId)
            this.recordToolParent(body.callId, path)
            const desc = extractToolCallDescription(body.input)
            if (desc) {
              if (this.toolCallDescriptions.size >= 256) this.toolCallDescriptions.delete(this.toolCallDescriptions.keys().next().value!)
              this.toolCallDescriptions.set(body.callId, desc)
            }
            const subCall = typeof body.tool === 'string' ? subagentCallOf(body.tool, body.input) : undefined
            if (subCall?.action === 'spawn') {
              this.ensureSubagentCatalogEntry(body.callId, path, { ...(desc ?? subCall.role ?? subCall.prompt ? { name: desc ?? subCall.role ?? subCall.prompt } : {}) })
            }
          } else if (body.kind === 'tool_call_input_delta' && typeof body.callId === 'string' && typeof body.delta === 'string') {
            const prevBuf = this.streamedToolInput.get(body.callId) ?? ''
            if (prevBuf.length < 65_536) {
              const nextBuf = prevBuf + body.delta
              this.streamedToolInput.set(body.callId, nextBuf)
              const trimmed = nextBuf.trim()
              if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
                const desc = extractToolCallDescription(trimmed)
                if (desc) {
                  if (this.toolCallDescriptions.size >= 256) this.toolCallDescriptions.delete(this.toolCallDescriptions.keys().next().value!)
                  this.toolCallDescriptions.set(body.callId, desc)
                }
                const subRec = this.subagentCatalog.get(body.callId)
                if (subRec && !subRec.name) {
                  const subFallback = desc ?? subagentCallOf('Agent', trimmed)?.role ?? subagentCallOf('Agent', trimmed)?.prompt
                  if (subFallback) subRec.name = subFallback
                }
              }
            }
          } else if (body.kind === 'tool_call_input' && typeof body.callId === 'string') {
            this.streamedToolInput.delete(body.callId)
            const desc = extractToolCallDescription(body.input)
            if (desc) {
              if (this.toolCallDescriptions.size >= 256) this.toolCallDescriptions.delete(this.toolCallDescriptions.keys().next().value!)
              this.toolCallDescriptions.set(body.callId, desc)
            }
            const subRec = this.subagentCatalog.get(body.callId)
            if (subRec && !subRec.name) {
              const subFallback = desc ?? subagentCallOf('Agent', body.input)?.role ?? subagentCallOf('Agent', body.input)?.prompt
              if (subFallback) subRec.name = subFallback
            }
          } else if (body.kind === 'tool_call_ended' && typeof body.callId === 'string') {
            this.activeCalls.delete(body.callId)
            this.streamedToolInput.delete(body.callId)
            const subRec = this.subagentCatalog.get(body.callId)
            if (subRec && subRec.status === 'running' && !this.tasks.has(subRec.taskId)) {
              subRec.status = body.result === 'failed' ? 'failed' : 'done'
            }
            if (!subRec || (subRec.status !== 'running' && !this.tasks.has(subRec.taskId))) {
              this.toolParents.delete(body.callId)
            }
          }
          this.emitter.emit(body, path)
        }
        break
      }
      case 'user': {
        const parentId = typeof ev.parent_tool_use_id === 'string' && ev.parent_tool_use_id !== '' ? ev.parent_tool_use_id : undefined
        if (parentId !== undefined && !this.excludedTaskIds.has(parentId) && !this.subagentCatalog.has(parentId)) {
          this.ensureSubagentCatalogEntry(parentId, path.slice(0, -1))
        }
        const rawContent = (ev.message as { content?: unknown } | undefined)?.content
        const content = Array.isArray(rawContent) ? rawContent : []
        for (const raw of content) {
          if (!raw || typeof raw !== 'object') continue
          const b = raw as Record<string, unknown>
          if (b.type !== 'tool_result') continue
          if (this.running) {
            this.currentTurnHasActivity = true
            this.idleSettledPendingResult = false
          }
          const callId = String(b.tool_use_id ?? '')
          this.activeCalls.delete(callId)
          this.streamedToolInput.delete(callId)
          const subRec = this.subagentCatalog.get(callId)
          if (subRec && subRec.status === 'running' && !this.tasks.has(subRec.taskId)) {
            subRec.status = b.is_error === true ? 'failed' : 'done'
          }
          if (!subRec || (subRec.status !== 'running' && !this.tasks.has(subRec.taskId))) {
            this.toolParents.delete(callId)
          }
          const c = b.content
          const rawText = typeof c === 'string' ? c : JSON.stringify(c ?? '')
          const bounded = boundText(rawText, DEFAULT_TOOL_OUTPUT_MAX_BYTES)
          this.emitter.emit({ kind: 'tool_call_ended', callId, content: [{ type: 'text', text: bounded.text }], result: b.is_error === true ? 'failed' : 'ok' }, path)
        }
        break
      }
      case 'control_cancel_request': {
        const req = (ev.request ?? {}) as Record<string, unknown>
        const requestId = typeof ev.request_id === 'string' && ev.request_id !== ''
          ? ev.request_id
          : typeof req.request_id === 'string' ? req.request_id : ''
        if (requestId !== '' && this.pending.delete(requestId)) {
          const reqPath = this.pendingPaths.get(requestId) ?? path
          this.pendingPaths.delete(requestId)
          this.emitter.emit({ kind: 'app_request_cancelled', requestId }, reqPath)
        }
        break
      }
      case 'control_request': {
        const req = (ev.request ?? {}) as Record<string, unknown>
        const requestId = String(ev.request_id ?? '')
        if (requestId === '') break
        if (req.subtype !== 'can_use_tool') {
          // Orca & Claude Agent SDK parity: NEVER silently drop non-can_use_tool control_requests
          // (e.g. MCP elicitation, hook_callback, future subtypes) or Claude CLI deadlocks awaiting stdin response.
          if (req.subtype === 'elicitation') {
            this.send({
              type: 'control_response',
              response: { subtype: 'success', request_id: requestId, response: { action: 'decline' } },
            })
          } else {
            this.send({
              type: 'control_response',
              response: {
                subtype: 'error',
                request_id: requestId,
                error: `Unsupported control request subtype: ${String(req.subtype ?? 'unknown')}`,
                error_code: 'unsupported_request',
              },
            })
          }
          break
        }
        if (this.running) {
          this.currentTurnHasActivity = true
          this.idleSettledPendingResult = false
          if (path.length === 0 && !this.compacting && this.steeredViaCompactionNext) {
            this.sawPostCompactSteerActivity = true
          }
        }
        const tool = String(req.tool_name ?? 'tool')
        const callId = typeof req.tool_use_id === 'string' && req.tool_use_id !== '' ? req.tool_use_id.slice(0, 200) : undefined
        const isHeadlessWorkerBot = isHeadlessBotRuntime(this.botRuntime)
        const requiresUserInteraction =
          req['requires_user_interaction'] === true
          || req['requiresUserInteraction'] === true
          || tool === 'AskUserQuestion'
          || tool === 'ExitPlanMode'
        if (this.botRuntime && (!requiresUserInteraction || isHeadlessWorkerBot)) {
          // Native-tool-first Bot security boundary: allow authorized MCP servers and native tools per Bot permissionMode;
          // block unapproved personal MCP servers and sensitive host credential/config/system paths in ALL modes.
          const decision = evaluateBotToolPermission(tool, req.input, {
            allowedMcpServerNames: this.botRuntime.allowedMcpServerNames,
            cwd: this.cwd,
            hostHomeDir: this.botRuntime.hostHomeDir,
            botHomeDir: this.botRuntime.homeDir,
            botWorkspaceDir: this.botRuntime.workspaceDir,
            ...(this.sessionAttachmentDir ? { botReadOnlyAttachmentDirs: [this.sessionAttachmentDir] } : {}),
            botKind: this.botRuntime.botKind,
            engine: 'claude',
            permissionMode: this.planMode ? 'read' : this.mode,
            permissionModeId: this.planMode ? 'plan' : this.modeId,
            ...(this.botRuntime.executionStance ? { executionStance: this.botRuntime.executionStance } : {}),
            ...(this.botRuntime.nativeToolPolicy ? { nativeToolPolicy: this.botRuntime.nativeToolPolicy } : {}),
            ...(this.botRuntime.headless !== undefined ? { headless: this.botRuntime.headless } : {}),
            ...(this.botRuntime.codeWritePolicy ? { codeWritePolicy: this.botRuntime.codeWritePolicy } : {}),
            ...(this.botRuntime.docsEnabled !== undefined ? { docsEnabled: this.botRuntime.docsEnabled } : {}),
          })
          if (decision.action !== 'ask') {
            this.send({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: requestId,
                response: decision.allowed
                  ? { behavior: 'allow', updatedInput: req.input ?? {} }
                  : { behavior: 'deny', message: decision.reason ?? `Bot security boundary blocked tool "${tool}".` },
              },
            })
            break
          }
        }
        if (tool === 'AskUserQuestion') {
          let questions
          try {
            questions = claudeQuestions(req.input).questions
          } catch {
            this.emitter.emit({ kind: 'notice', tone: 'error', code: 'E_CLAUDE_QUESTION_SCHEMA' }, path)
            // Always respond to Claude CLI so an invalid question payload never deadlocks the session.
            this.send({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: requestId,
                response: { behavior: 'deny', message: 'Invalid question payload' },
              },
            })
            break
          }
          if (!questions || questions.length === 0) {
            this.emitter.emit({ kind: 'notice', tone: 'error', code: 'E_CLAUDE_QUESTION_SCHEMA' }, path)
            this.send({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: requestId,
                response: { behavior: 'deny', message: 'Invalid question payload' },
              },
            })
            break
          }
          this.pendingPaths.set(requestId, path)
          this.pending.set(requestId,(allow,_always,input)=>{
            const updatedInput=allow?claudeQuestionInput(req.input,input?.answers):undefined
            const reason=input?.message?.trim()
            this.send({type:'control_response',response:{subtype:'success',request_id:requestId,response:allow?{behavior:'allow',updatedInput}:{behavior:'deny',message:reason?`The user declined the question: ${reason}`:'The user declined to answer the question.'}}})
          })
          this.emitter.emit({kind:'app_request',requestId,type:'claude/AskUserQuestion',requestKind:'question',action:clampChars(questions[0]!.text, 2_000),questions,...(callId !== undefined ? { callId } : {})},path)
          break
        }
        this.pendingPaths.set(requestId, path)
        this.pending.set(requestId, (allow, _always, input) => {
          const reason = input?.message?.trim()
          this.send({
            type: 'control_response',
            response: { subtype: 'success', request_id: requestId, response: allow ? { behavior: 'allow', updatedInput: req.input ?? {} } : { behavior: 'deny', message: reason ? `The user denied this action: ${reason}` : 'The user denied this action.' } },
          })
        })
        this.emitter.emit({
          kind: 'app_request', requestId, type: 'can_use_tool', requestKind: 'approval',
          action: clampChars(`Run ${tool}`, 2_000),
          detail: clampChars(JSON.stringify(req.input ?? {}), 2_000),
          ...(callId !== undefined ? { callId } : {}),
          // Claude's stream names exactly allow / deny; we do not invent "always" for it.
          options: [{ id: 'allow', kind: 'allow_once', name: 'Allow', nativeKind: 'allow' }, { id: 'deny', kind: 'deny', name: 'Deny', nativeKind: 'deny' }],
          optionsSource: 'synthesized',
          toolKind: approvalKind(tool, req.input),
        }, path)
        break
      }
      case 'result': {
        this.clearDeferredIdleTimer()
        const sub = typeof ev.subtype === 'string' ? ev.subtype : ''
        const isErrFrame = ev.is_error === true || (sub !== '' && sub !== 'success')
        if (this.running && this.idleSettledPendingResult && !this.currentTurnHasActivity) {
          // Turn 1 settled via `session_state_changed: 'idle'`. Only swallow a delayed non-error
          // Turn-1 `result` within 2s before Turn 2 emits activity; error results or results
          // arriving after 2s belong to Turn 2 and fall through to normal active-turn settlement.
          this.idleSettledPendingResult = false
          if (!isErrFrame && Date.now() - this.idleSettledAt <= 2_000) {
            break
          }
        }
        this.compacting = false
        this.initialUserFrame = undefined
        this.emitResultUsage(ev)
        this.turnContextTokens = undefined
        this.emittedStepTokensThisTurn = false
        this.pendingAssistantUsage.clear()
        this.content.reset()
        this.toolCallDescriptions.clear()
        this.streamedToolInput.clear()
        this.fgTasks.clear()
        if (!this.running) {
          const wasIdleSettled = this.idleSettledPendingResult
          this.idleSettledPendingResult = false
          if (wasIdleSettled && isErrFrame) {
            const lateErrText = clampChars(String(ev.result ?? (sub || 'the agent failed')), 2_000)
            this.emitter.emit({
              kind: 'notice',
              tone: 'error',
              code: 'E_CLAUDE_LATE_TURN_ERROR',
              text: lateErrText,
            })
            this.diagnostics?.record('claude_late_turn_error', 'error', `Late error result arrived after idle settlement: ${lateErrText.slice(0, 200)}`)
          }
          break
        }
        const isErr = isErrFrame
        const errText = clampChars(String(ev.result ?? (sub || 'the agent failed')), 8_000)
        const terminalReason = typeof ev['terminal_reason'] === 'string' ? ev['terminal_reason'] : ''
        const aborted = /^aborted(?:_|$)/i.test(terminalReason)
          || (sub === 'error_during_execution' && /interrupt|abort|cancel/i.test(errText))
        const hasExplicitStopReason = Object.prototype.hasOwnProperty.call(ev, 'stop_reason')
        const stopReason = hasExplicitStopReason ? ev['stop_reason'] : undefined
        const isPreemptedSteerResult = this.steeredPending
          && !this.cancelRequested
          && (
            (!isErr && hasExplicitStopReason && (stopReason === null || stopReason === 'tool_use'))
            || aborted
          )
        if (isPreemptedSteerResult) {
          this.pruneToolParents(512)
          this.steeredPending = false
          this.steeredViaCompactionNext = false
          this.sawPostCompactSteerActivity = false
          break
        }
        this.settleForegroundSubagents(!isErr ? 'done' : aborted ? 'stopped' : 'failed')
        if (this.tasks.size === 0) {
          this.toolParents.clear()
        } else {
          this.pruneToolParents(512)
        }
        const hadSteeredPending = this.steeredPending
        this.steeredPending = false
        this.steeredViaCompactionNext = false
        this.sawPostCompactSteerActivity = false
        this.activeCalls.clear()
        this.cancelRequested = false
        this.awaitingLateSteerTurn = hadSteeredPending && !isErr && !aborted
        this.settledTurnTokensEmitted = true
        this.idleSettledPendingResult = false
        this.currentTurnHasActivity = false
        this.running = false
        for (const r of this.idleWaiters.splice(0)) r()
        const mediaErr = isErr && !aborted
          ? classifyUpstreamMediaError(errText, { executor: 'Claude', attachments: this.lastTurnAttachments })
          : undefined
        this.lastTurnAttachments = undefined
        const outcome = !isErr
          ? { kind: 'completed' as const }
          : aborted
            ? { kind: 'aborted' as const }
            : mediaErr
              ? { kind: 'failed' as const, failure: 'invalid_request' as const, reason: formatAttachmentMediaError(mediaErr) }
              : { kind: 'failed' as const, failure: classifyFailure(errText), reason: errText }
        this.emitter.emit({ kind: 'turn_ended', outcome })
        this.requestContextUsage()
        this.scheduleIdle()
        break
      }
      default: break
    }
  }

  /** Idle reclaim: free the process after `idleMs` without a turn, never while background tasks or requests are active. */
  private scheduleIdle(): void {
    clearTimeout(this.idleTimer)
    if (this.idleMs <= 0 || this.dead) return
    this.idleTimer = setTimeout(() => {
      if (this.dead) return
      if (this.running || this.tasks.size > 0 || this.pending.size > 0) { this.scheduleIdle(); return }
      void this.close()
    }, this.idleMs)
    this.idleTimer.unref()
  }

  async prompt(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<void> {
    if (this.activeRetry) await this.activeRetry.catch(() => undefined)
    if (this.dead) throw new Error('Claude session is closed')
    clearTimeout(this.idleTimer)
    this.clearDeferredIdleTimer()
    const trimmed = text.trim()
    const planMatch = /^\/plan(?:\s+([\s\S]+))?$/i.exec(trimmed)
    if (planMatch) {
      const arg = (planMatch[1] ?? '').trim()
      const wireAtts = stripLocalAttachments(attachments)
      if (!arg || /^(on|off|enter|exit|true|false)$/i.test(arg)) {
        const nextPlan = !arg ? !this.planMode : /^(on|enter|true)$/i.test(arg)
        this.idleSettledPendingResult = false
        this.idleSettledAt = 0
        this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
        this.emitter.emit({ kind: 'turn_started' })
        await this.setPlanMode(nextPlan)
        this.emitter.emit({ kind: 'text_delta', text: nextPlan ? 'Plan mode enabled.' : 'Plan mode disabled.' })
        this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } })
        this.scheduleIdle()
        return
      }
      await this.setPlanMode(true)
      this.steeredPending = false
      this.steeredViaCompactionNext = false
      this.awaitingLateSteerTurn = false
      this.cancelRequested = false
      this.turnContextTokens = undefined
      this.emittedStepTokensThisTurn = false
      this.settledTurnTokensEmitted = false
      this.pendingAssistantUsage.clear()
      this.currentTurnHasActivity = false
      this.running = true
      this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
      this.emitter.emit({ kind: 'turn_started' })
      const frame = { type: 'user', message: { role: 'user', content: buildClaudeUserContent(arg, attachments, { includeAttachmentId: this.botRuntime !== undefined }) } }
      if (!this.sawInit) this.initialUserFrame = frame
      this.send(frame)
      return
    }
    this.steeredPending = false
    this.steeredViaCompactionNext = false
    this.awaitingLateSteerTurn = false
    this.cancelRequested = false
    this.turnContextTokens = undefined
    this.emittedStepTokensThisTurn = false
    this.settledTurnTokensEmitted = false
    this.pendingAssistantUsage.clear()
    this.currentTurnHasActivity = false
    this.running = true
    const wireAtts = stripLocalAttachments(attachments)
    const firstMediaError = attachments?.find((a) => a.imageError)?.imageError
    if (firstMediaError) {
      const msg = formatAttachmentMediaError({ ...firstMediaError, executor: 'Claude' })
      this.running = false
      this.idleSettledPendingResult = false
      this.idleSettledAt = 0
      this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
      this.emitter.emit({ kind: 'turn_started' })
      this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'failed', failure: 'invalid_request', reason: msg } })
      this.scheduleIdle()
      return
    }
    this.lastTurnAttachments = attachments
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
    // The turn boundary is a fact of the engine (print mode starts one per user message).
    this.emitter.emit({ kind: 'turn_started' })
    const frame = { type: 'user', message: { role: 'user', content: buildClaudeUserContent(text, attachments, { includeAttachmentId: this.botRuntime !== undefined }) } }
    if (!this.sawInit) this.initialUserFrame = frame
    this.send(frame)
  }

  async setModel(model: string | null | undefined): Promise<boolean> {
    if (this.dead) return false
    const res = await this.sendControlRequest('set_model', { model: model && model !== 'default' ? model : null })
    if (!res.ok) {
      if (!isTransientControlError(res)) {
        this.emitter.emit({
          kind: 'notice',
          tone: 'warn',
          code: 'E_CLAUDE_CONTROL_REJECTED',
          text: `Claude Code refused model switch to "${model ?? 'default'}": ${String(res.error ?? 'unknown error').slice(0, 300)}`,
        })
      }
      return false
    }
    this.currentModelId = model ?? undefined
    resetClaudePermissionLadderOnModelChange(this.permissionLadder)
    if (model) this.emitter.emit({ kind: 'model', model })
    return true
  }

  private async applyPermissionModeWithLadder(target: string, opts?: { allowLadder?: boolean; silent?: boolean }): Promise<boolean> {
    const seq = ++this.permissionModeSeq
    const previous = this.modeId
    const previousPlan = this.planMode
    const previousLastNonPlan = this.lastNonPlanModeId
    const previousTier = this.mode

    const commitMode = (accepted: string): void => {
      if (seq !== this.permissionModeSeq) return
      this.modeId = accepted
      this.planMode = accepted === 'plan'
      if (!this.planMode) this.lastNonPlanModeId = accepted
      const tier = this.planMode ? undefined : tierOfClaudeMode(accepted)
      const effectiveTier = this.planMode ? undefined : (tier ?? 'write')
      if (effectiveTier !== undefined) this.mode = effectiveTier
      this.emitter.emit({
        kind: 'mode_changed',
        planMode: this.planMode,
        modeId: accepted,
        ...(effectiveTier !== undefined ? { permissionMode: effectiveTier } : {}),
      })
    }

    const outcome = await applyClaudePermissionModeWithLadder({
      target,
      state: this.permissionLadder,
      allowLadder: opts?.allowLadder,
      sendMode: async (mode) => {
        const res = await this.sendControlRequest('set_permission_mode', { mode })
        if (res.ok) return { ok: true }
        return {
          ok: false,
          transient: isTransientControlError(res),
          ...(res.error !== undefined ? { error: res.error } : {}),
          ...(res.errorCode !== undefined ? { errorCode: res.errorCode } : {}),
        }
      },
    })

    if (seq !== this.permissionModeSeq) {
      return false
    }

    if (outcome.ok) {
      commitMode(outcome.mode)
      if (outcome.downgradedFromBypass && !opts?.silent) {
        this.emitter.emit({
          kind: 'notice',
          tone: 'warn',
          code: 'E_CLAUDE_MODE_REJECTED',
          text: `Claude Code refused permission mode "bypassPermissions" (${outcome.downgradedFromBypass.refusalKind}); switched to "${outcome.mode}".`,
        })
      }
      return true
    }

    this.modeId = previous
    this.planMode = previousPlan
    this.lastNonPlanModeId = previousLastNonPlan
    this.mode = previousTier
    if (outcome.transient || opts?.silent) {
      return false
    }

    const tier = this.planMode ? undefined : tierOfClaudeMode(previous)
    this.emitter.emit({
      kind: 'notice',
      tone: 'warn',
      code: 'E_CLAUDE_MODE_REJECTED',
      text: `Claude Code refused permission mode "${target}": ${outcome.error.slice(0, 300)}. Still running ${previous}.`,
    })
    this.emitter.emit({
      kind: 'mode_changed',
      planMode: this.planMode,
      modeId: previous,
      ...(tier !== undefined ? { permissionMode: tier } : {}),
    })
    return false
  }

  async setPermissionTier(tier: PermissionTier): Promise<boolean> {
    if (this.botRuntime) {
      if (isBotRuntimeReadOnlyLocked(this.botRuntime) && tier !== 'read') {
        throw new Error('E_FORBIDDEN: cannot escalate permissions on a read-only locked Bot session')
      }
      // Isolated Bot sessions keep wire `--permission-mode default` so `can_use_tool` always inspects sensitive paths.
      this.mode = tier
      this.planMode = tier === 'read'
      const target = tier === 'read' ? 'plan' : MODE_FLAG[tier]
      this.modeId = target
      if (tier !== 'read') this.lastNonPlanModeId = target
      this.emitter.emit({ kind: 'mode_changed', planMode: this.planMode, modeId: target, permissionMode: tier })
      return true
    }
    const prevMode = this.mode
    if (tier === 'read') {
      const ok = await this.setPlanMode(true)
      if (ok) this.mode = 'read'
      return ok
    }
    if (this.planMode && prevMode !== 'read') {
      this.mode = tier
      this.lastNonPlanModeId = MODE_FLAG[tier]
      return true
    }
    const target = MODE_FLAG[tier]
    return this.applyPermissionModeWithLadder(target, { allowLadder: true })
  }

  async setPlanMode(enabled: boolean): Promise<boolean> {
    if (this.botRuntime) {
      if (!enabled && isBotRuntimeReadOnlyLocked(this.botRuntime)) {
        throw new Error('E_FORBIDDEN: cannot exit read-only plan mode on a read-only locked Bot session')
      }
      // Keep wire `--permission-mode default` so `can_use_tool` always enforces sensitive-path & MCP boundaries.
      this.planMode = enabled
      const target = enabled ? 'plan' : (this.lastNonPlanModeId || MODE_FLAG[this.mode])
      this.modeId = target
      const tier = enabled ? undefined : tierOfClaudeMode(target)
      if (tier !== undefined) this.mode = tier
      this.emitter.emit({ kind: 'mode_changed', planMode: enabled, modeId: target, ...(enabled ? {} : { permissionMode: this.mode }) })
      return true
    }
    const target = enabled ? 'plan' : this.lastNonPlanModeId
    return this.applyPermissionModeWithLadder(target, { allowLadder: !enabled })
  }

  async setModeId(modeId: string | null): Promise<boolean> {
    if (this.botRuntime) {
      if (modeId === 'plan') return this.setPlanMode(true)
      if (modeId === null) return this.setPlanMode(false)
      if (isBotRuntimeReadOnlyLocked(this.botRuntime)) {
        throw new Error('E_FORBIDDEN: cannot escalate permissions on a read-only locked Bot session')
      }
      if (!isClaudeMode(modeId)) {
        this.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_CLAUDE_MODE_UNKNOWN', text: `Claude Code has no permission mode "${modeId}"; keeping ${this.modeId}.` })
        return false
      }
      this.planMode = false
      this.modeId = modeId
      this.lastNonPlanModeId = modeId
      const tier = tierOfClaudeMode(modeId) ?? (modeId === 'auto' || modeId === 'dontAsk' ? 'write' : this.mode)
      this.mode = tier
      this.emitter.emit({ kind: 'mode_changed', planMode: false, modeId, permissionMode: tier })
      return true
    }
    if (modeId === 'plan') return this.setPlanMode(true)
    if (modeId === null) return this.setPlanMode(false)
    if (!isClaudeMode(modeId)) {
      // An unknown id would be rejected by the CLI while the UI showed a mode that is not running: refuse with a notice.
      this.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_CLAUDE_MODE_UNKNOWN', text: `Claude Code has no permission mode "${modeId}"; keeping ${this.modeId}.` })
      return false
    }
    return this.applyPermissionModeWithLadder(modeId, { allowLadder: true })
  }

  async setEffort(effort: string | null | undefined): Promise<boolean> {
    if (this.dead) return false
    if (this.flagSettingsUnsupported || this.caps.checkFeatureSync('applyFlagSettings', this.binKey, this.configDir, this.hostKey) === 'unsupported') {
      this.emitter.emit({
        kind: 'notice',
        tone: 'warn',
        code: 'E_EFFORT_UNSUPPORTED',
        text: `Claude Code CLI does not support live effort switching ("${effort ?? 'default'}").`,
        details: { effort: effort ?? null },
      })
      this.diagnostics?.record(
        'claude_effort_unsupported',
        'warn',
        `Live effort switch "${effort ?? 'default'}" unsupported by installed Claude CLI`,
      )
      return false
    }
    const res = await this.sendControlRequest('apply_flag_settings', { settings: { effortLevel: effort ?? null } })
    if (!res.ok) {
      if (!isTransientControlError(res)) {
        const unsupported = isUnsupportedControlError(res)
        if (unsupported) {
          this.flagSettingsUnsupported = true
          this.caps.recordFlagRefusal(this.binKey, 'apply_flag_settings')
        }
        const reason = String(res.error ?? res.errorCode ?? 'unknown error').slice(0, 300)
        this.emitter.emit({
          kind: 'notice',
          tone: 'warn',
          code: unsupported ? 'E_EFFORT_UNSUPPORTED' : 'E_CLAUDE_CONTROL_REJECTED',
          text: `Claude Code refused effort switch to "${effort ?? 'default'}": ${reason}`,
          details: { effort: effort ?? null, reason },
        })
        this.diagnostics?.record(
          unsupported ? 'claude_effort_unsupported' : 'claude_effort_rejected',
          'warn',
          `Claude Code rejected effort "${effort ?? 'default'}": ${reason.slice(0, 200)}`,
        )
      }
      return false
    }
    this.effort = effort ?? undefined
    if (effort) this.emitter.emit({ kind: 'effort', effort })
    return true
  }

  private rebuildCommands(emitIfChanged: boolean, forceEmit = false): void {
    const merged = mergeClaudeCommands({
      sdkCommands: this.sdkCommands,
      initSlashCommands: this.initSlashCommands,
      initSkills: this.initSkills,
      fsCommands: this.fsCommands,
      withheldCommands: this.profile?.withheldCommands,
    })
    this.discoveredCommands = merged
    if (!emitIfChanged) return
    const hasRuntimeDiscovery = forceEmit || this.sdkCommands.length > 0 || this.fsCommands.length > 0 || this.initSlashCommands.length > 0 || this.initSkills.length > 0
    if (!hasRuntimeDiscovery) return
    const key = JSON.stringify(merged.map((c) => [c.name, c.source, c.scope, c.description]))
    if (key !== this.lastCommandsKey) {
      this.lastCommandsKey = key
      this.emitter.emit({ kind: 'commands_updated', commands: merged, modes: [...CLAUDE_MODES] })
    }
  }

  async listCommands(): Promise<CommandListResult> {
    const configDir = this.remote
      ? this.spec.env?.['CLAUDE_CONFIG_DIR']
      : claudeConfigDirFor(this.spec, this.claudeRoot)
    this.fsCommands = await discoverClaudeFilesystemCommands({
      claudeConfigDir: configDir,
      cwd: this.cwd,
      remote: this.remote,
      env: this.spec.env,
    }).catch(() => [] as SlashCommandDecl[])
    this.rebuildCommands(false)
    return {
      commands: this.discoveredCommands,
      modes: [...CLAUDE_MODES],
      planMode: this.planMode,
      modeId: this.modeId,
      source: 'runtime',
    }
  }

  async executeCommand(opts: ExecuteCommandOptions): Promise<ExecuteCommandResult> {
    if (this.dead) return { ok: false, error: 'Claude session is closed' }
    const cmd = opts.command.trim().replace(/^\/+/, '')
    const cleanArgs = opts.args?.trim() ?? ''
    if (!cmd) return { ok: false, error: 'Command must not be empty' }

    if (cmd === 'plan') {
      if (!cleanArgs) {
        await this.setPlanMode(!this.planMode)
      } else if (/^(on|enter|true)$/i.test(cleanArgs)) {
        await this.setPlanMode(true)
      } else if (/^(off|exit|false)$/i.test(cleanArgs)) {
        await this.setPlanMode(false)
      } else {
        await this.setPlanMode(true)
        if (this.running) {
          const steered = await this.steer(randomUUID(), cleanArgs, { kind: 'user' }, opts.attachments)
          if (!steered) {
            await this.prompt(randomUUID(), cleanArgs, { kind: 'user' }, opts.attachments)
          }
        } else {
          await this.prompt(randomUUID(), cleanArgs, { kind: 'user' }, opts.attachments)
        }
      }
      return {
        ok: true,
        handled: true,
        planMode: this.planMode,
        modeId: this.modeId,
        output: this.planMode ? 'Plan mode enabled' : 'Plan mode disabled',
      }
    }

    if (cmd === 'compact' && this.running) {
      return { ok: false, error: 'Finish the active turn before running /compact' }
    }

    if (cmd === 'model' && cleanArgs !== '') {
      const ok = await this.setModel(cleanArgs)
      return ok
        ? { ok: true, handled: true, output: `Switched model to ${cleanArgs}` }
        : { ok: false, error: `Failed to switch model to ${cleanArgs}` }
    }

    if (cmd === 'effort' && cleanArgs !== '') {
      const ok = await this.setEffort(cleanArgs)
      return ok
        ? { ok: true, handled: true, output: `Effort set to ${cleanArgs}` }
        : { ok: false, error: 'Effort switching is not supported by this Claude Code version' }
    }

    const slashText = cleanArgs ? `/${cmd} ${cleanArgs}` : `/${cmd}`
    if (this.running) {
      const steered = await this.steer(randomUUID(), slashText, { kind: 'user' }, opts.attachments)
      if (!steered) {
        await this.prompt(randomUUID(), slashText, { kind: 'user' }, opts.attachments)
      }
    } else {
      await this.prompt(randomUUID(), slashText, { kind: 'user' }, opts.attachments)
    }
    return { ok: true, handled: true }
  }

  async steer(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<boolean> {
    if (this.activeRetry) await this.activeRetry.catch(() => undefined)
    if (!this.running || this.dead) return false
    if (/^\/compact(?:\s|$)/i.test(text.trim())) return false
    this.clearDeferredIdleTimer()
    this.steeredPending = true
    this.cancelRequested = false
    const wireAtts = stripLocalAttachments(attachments)
    const canUseNext = this.compacting && (
      (this.observedCliVersion !== undefined && hasReachedCliVersion(this.observedCliVersion, CLAUDE_CLI_FEATURE_FLOORS.compactionSteerNext))
      || this.caps.checkFeatureSync('compactionSteerNext', this.binKey, this.configDir, this.hostKey) === 'supported'
    )
    const priority: 'now' | 'next' = canUseNext ? 'next' : 'now'
    this.steeredViaCompactionNext = priority === 'next'
    this.sawPostCompactSteerActivity = false
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
    this.send({ type: 'user', priority, message: { role: 'user', content: buildClaudeUserContent(text, attachments, { includeAttachmentId: this.botRuntime !== undefined }) } })
    return true
  }

  cancel(): Promise<void> {
    const hadDeferredIdle = this.deferredIdleTimer !== undefined
    this.clearDeferredIdleTimer()
    this.cancelRequested = true
    this.initialUserFrame = undefined
    this.steeredPending = false
    this.steeredViaCompactionNext = false
    this.sawPostCompactSteerActivity = false
    this.awaitingLateSteerTurn = false
    if (this.pending.size > 0) {
      for (const [reqId, fn] of [...this.pending]) {
        const path = this.pendingPaths.get(reqId)
        this.pending.delete(reqId)
        this.pendingPaths.delete(reqId)
        this.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId }, path)
        fn(false, false)
      }
    }
    if (hadDeferredIdle && this.running && !this.dead) {
      // CLI already reported `session_state_changed: 'idle'`; settle immediately as aborted
      // instead of waiting indefinitely for an interrupt response that will never arrive.
      this.settleTurnFromIdleState()
      return Promise.resolve()
    }
    if (this.activeRetry && this.running && !this.dead) {
      // Startup retry is in flight with no active child stdin yet; settle as aborted immediately
      // and prevent the retried process from re-sending the cancelled initialUserFrame.
      this.cancelRequested = false
      this.running = false
      this.currentTurnHasActivity = false
      this.lastTurnAttachments = undefined
      for (const r of this.idleWaiters.splice(0)) r()
      this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
      this.scheduleIdle()
      return Promise.resolve()
    }
    this.send({ type: 'control_request', request_id: `int-${String(Date.now())}`, request: { subtype: 'interrupt' } })
    return Promise.resolve()
  }

  /** Stop one live background task (monitor, background bash, background agent) via Claude CLI stream-json `stop_task`. */
  async stopTask(taskId: string): Promise<boolean> {
    if (this.activeRetry) await this.activeRetry.catch(() => undefined)
    if (this.dead || !this.child?.stdin?.writable) return false
    const reqId = `stop-${randomUUID()}`
    const ok = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingStopRequests.delete(reqId)) resolve(false)
      }, 5_000)
      timer.unref()
      this.pendingStopRequests.set(reqId, (accepted) => {
        clearTimeout(timer)
        resolve(accepted)
      })
      this.send({ type: 'control_request', request_id: reqId, request: { subtype: 'stop_task', task_id: taskId } })
    })
    if (ok && (this.tasks.delete(taskId) || this.fgTasks.delete(taskId))) {
      this.settleSubagentTask(taskId, 'stopped')
      this.emitter.emit({ kind: 'task_ended', taskId, status: 'stopped' })
    } else if (ok) {
      this.settleSubagentTask(taskId, 'stopped')
    }
    return ok
  }

  /**
   * Native Claude Code stream-json `side_question` control_request (same channel as CLI `/btw`).
   * Runs concurrently without interrupting the active turn, without tools, and without transcript writes.
   */
  async askSideQuestion(question: string, timeoutMs: number): Promise<string> {
    if (this.activeRetry) await this.activeRetry.catch(() => undefined)
    if (this.dead || !this.child?.stdin?.writable) {
      throw Object.assign(new Error('Claude session is not active'), { code: 'E_FORK_UNSUPPORTED' })
    }
    const reqId = `side-${randomUUID()}`
    const budget = Math.max(1_000, timeoutMs)
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingSideQuestions.delete(reqId)) {
          reject(Object.assign(new Error('Claude side question timed out'), { code: 'TIMEOUT' }))
        }
      }, budget)
      timer.unref()
      this.pendingSideQuestions.set(reqId, { resolve, reject, timer })
      this.send({ type: 'control_request', request_id: reqId, request: { subtype: 'side_question', question } })
    })
  }

  async answer(requestId: string, input: AnswerInput): Promise<boolean> {
    const fn = this.pending.get(requestId)
    if (fn === undefined) return Promise.resolve(false)
    const allow = input.answers !== undefined || (input.optionId !== undefined ? input.optionId === 'allow' : input.decision === 'allow_once' || input.decision === 'allow_always')
    fn(allow, input.decision === 'allow_always', input)
    this.pending.delete(requestId)
    this.pendingPaths.delete(requestId)
    return Promise.resolve(true)
  }

  /**
   * Native fork: Claude's on-disk transcript is the engine conversation. Copy it to a fresh session id (remapping message
   * UUIDs and optionally slicing to the completed turn enclosing `upToAt`) and let the hub open a new session with
   * `engineRef = forkRef`; works for both local and SSH-remote Claude sessions without disturbing an active turn.
   */
  async fork(boundary: 'last_turn_end' | 'now', opts?: ForkOptions): Promise<{ forkRef: string }> {
    return forkClaudeSessionTranscript({
      spec: this.spec,
      claudeRoot: this.claudeRoot,
      remote: this.remote,
      isDead: () => this.dead,
      isRunning: () => this.running,
      currentEngineRef: () => this.cliSessionId,
      whenEngineRef: () => this.whenEngineRef(),
      waitIdle: (ms) => this.waitIdle(ms),
      boundary,
      opts,
    })
  }

  private waitIdle(ms: number): Promise<void> {
    if (!this.running) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const done = (): void => { clearTimeout(timer); this.idleWaiters = this.idleWaiters.filter((x) => x !== onIdle) }
      const onIdle = (): void => { done(); resolve() }
      const timer = setTimeout(() => {
        done()
        reject(Object.assign(new Error('Claude is still working; wait for the current turn to finish and retry'), {
          code: 'E_CONFLICT',
          details: { reason: 'fork_busy' },
        }))
      }, ms)
      timer.unref()
      this.idleWaiters.push(onIdle)
    })
  }

  /** Live MCP server & tool introspection via Claude CLI `control_request` (`initialize` + `mcp_status`). */
  async inspectCapabilities(): Promise<LiveCapabilitySnapshot> {
    if (this.activeRetry) await this.activeRetry.catch(() => undefined)
    if (this.dead) {
      return {
        liveVerified: true,
        sessionDead: true,
        isolated: Boolean(this.botRuntime),
        mountedTools: [],
        mountedMemoryTools: [],
        mcpServerStatuses: [{ name: 'anywhere', status: 'disconnected', error: 'claude session closed', toolCount: 0 }],
      }
    }
    const queryControlInit = (): Promise<void> => new Promise((resolve) => {
      if (this.controlInitialized || this.dead) { resolve(); return }
      const rid = `bot-init-${randomUUID()}`
      const timer = setTimeout(() => { this.pendingInitRequests.delete(rid); resolve() }, 8_000)
      timer.unref?.()
      this.pendingInitRequests.set(rid, () => { clearTimeout(timer); resolve() })
      this.send({ type: 'control_request', request_id: rid, request: { subtype: 'initialize' } })
    })
    const queryMcpOnce = (): Promise<{ ok: boolean; servers: Array<Record<string, unknown>> }> => new Promise((resolve) => {
      if (this.dead) { resolve({ ok: false, servers: [] }); return }
      const rid = `bot-mcp-${randomUUID()}`
      const timer = setTimeout(() => { this.pendingMcpStatusRequests.delete(rid); resolve({ ok: false, servers: [] }) }, 5_000)
      timer.unref?.()
      this.pendingMcpStatusRequests.set(rid, (res) => { clearTimeout(timer); resolve(res) })
      this.send({ type: 'control_request', request_id: rid, request: { subtype: 'mcp_status' } })
    })

    await queryControlInit()
    let rawServers: Array<Record<string, unknown>> = []
    let emptyAttempts = 0
    const deadline = Date.now() + 12_000
    const isPendingMcp = (raw: unknown): boolean => {
      const st = String(raw ?? '').trim().toLowerCase()
      return st === 'pending' || st === 'connecting' || st === 'starting' || st === 'initializing'
    }
    while (!this.dead && Date.now() < deadline) {
      const res = await queryMcpOnce()
      if (!res.ok) break
      rawServers = res.servers
      const anyPending = rawServers.some((s) => isPendingMcp(s['status']))
      if (rawServers.length > 0 && !anyPending) break
      if (!anyPending && rawServers.length === 0) {
        if (this.botRuntime) {
          const hasInitAnywhere = this.initTools.some((t) => /^(?:mcp__anywhere__|mcp_anywhere_|anywhere:|anywhere\/)/i.test(t))
            || this.initMcpServers.some((s) => s.name === 'anywhere' && !isPendingMcp(s.status))
          const hasInitMemory = this.initTools.some((t) => /^(?:mcp__anywhere-memory__|mcp__anywhere_memory__|mcp_anywhere_memory_|anywhere-memory:|anywhere-memory\/)/i.test(t))
            || this.initMcpServers.some((s) => s.name === 'anywhere-memory' && !isPendingMcp(s.status))
          if (hasInitAnywhere && hasInitMemory) break
        } else {
          emptyAttempts++
          if (this.initTools.length > 0 || emptyAttempts >= 3) break
        }
      }
      await new Promise((r) => setTimeout(r, 200))
    }

    const mountedTools: string[] = []
    const mountedMemoryTools: string[] = []
    const mcpServerStatuses: Array<{ name: string; status: string; error?: string; toolCount?: number }> = []
    const seenServers = new Set<string>()

    for (const srv of rawServers) {
      const name = typeof srv['name'] === 'string' ? srv['name'] : ''
      if (!name) continue
      seenServers.add(name)
      const status = typeof srv['status'] === 'string' ? srv['status'].trim().toLowerCase() : 'unknown'
      const errText = typeof srv['error'] === 'string' && srv['error'] ? srv['error'] : undefined
      const rawTools = Array.isArray(srv['tools']) ? (srv['tools'] as Array<Record<string, unknown> | string>) : []
      const names = rawTools
        .map((t) => (typeof t === 'string' ? t : (typeof t?.['name'] === 'string' ? t['name'] : '')))
        .filter(Boolean)
      mcpServerStatuses.push({ name, status, ...(errText ? { error: errText } : {}), toolCount: names.length })
      if (name === 'anywhere') {
        for (const tn of names) mountedTools.push(tn.startsWith('mcp__anywhere__') ? tn : `mcp__anywhere__${tn}`)
      } else if (name === 'anywhere-memory') {
        for (const tn of names) mountedMemoryTools.push(tn.startsWith('mcp__anywhere-memory__') ? tn : `mcp__anywhere-memory__${tn}`)
      }
    }

    // Backfill from `system/init` tools if a fixture/older CLI did not implement `mcp_status`
    // OR returned `status: 'connected'` without enumerating optional `tools[]`.
    if (this.initTools.length > 0 || this.initMcpServers.length > 0) {
      if (mountedTools.length === 0) {
        for (const t of this.initTools) {
          if (/^(?:mcp__anywhere__|mcp_anywhere_|anywhere:|anywhere\/)/i.test(t)) mountedTools.push(t)
        }
      }
      if (mountedMemoryTools.length === 0) {
        for (const t of this.initTools) {
          if (/^(?:mcp__anywhere-memory__|mcp__anywhere_memory__|mcp_anywhere_memory_|anywhere-memory:|anywhere-memory\/)/i.test(t)) {
            mountedMemoryTools.push(t)
          }
        }
      }
      for (const s of this.initMcpServers) {
        if (!seenServers.has(s.name)) {
          seenServers.add(s.name)
          mcpServerStatuses.push(s)
        }
      }
    }

    if (this.botRuntime) {
      for (const reqName of ['anywhere', 'anywhere-memory']) {
        if (!seenServers.has(reqName)) {
          mcpServerStatuses.push({ name: reqName, status: 'missing', error: `required MCP server "${reqName}" not mounted in Claude session`, toolCount: 0 })
        }
      }
    }

    const probedNativeTools = extractNonMcpNativeTools(this.initTools)
    return {
      liveVerified: true,
      isolated: Boolean(this.botRuntime),
      mountedTools,
      mountedMemoryTools,
      ...(probedNativeTools.length > 0 ? { probedNativeTools } : {}),
      mcpServerStatuses,
    }
  }

  probedNativeTools(): string[] {
    return extractNonMcpNativeTools(this.initTools)
  }

  async close(): Promise<void> {
    clearTimeout(this.idleTimer)
    this.clearDeferredIdleTimer()
    this.cleanupCloseWatcher?.()
    this.cleanupCloseWatcher = undefined
    const wasRunning = this.running
    this.closedByCaller = true
    this.exitEmitted = true
    this.dead = true
    this.running = false
    this.idleSettledPendingResult = false
    this.idleSettledAt = 0
    this.currentTurnHasActivity = false
    this.compacting = false
    this.steeredPending = false
    this.steeredViaCompactionNext = false
    this.resolveIds(undefined)
    for (const r of this.idleWaiters.splice(0)) r()
    for (const [reqId, fn] of this.pending) {
      this.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId }, this.pendingPaths.get(reqId))
      fn(false, false)
    }
    for (const resolveStop of this.pendingStopRequests.values()) resolveStop(false)
    this.pendingStopRequests.clear()
    for (const ctrl of this.pendingControlRequests.values()) {
      clearTimeout(ctrl.timer)
      ctrl.resolve({ ok: false, error: 'Claude session closed', errorCode: 'closed' })
    }
    this.pendingControlRequests.clear()
    for (const resolveInit of this.pendingInitRequests.values()) resolveInit()
    this.pendingInitRequests.clear()
    for (const resolveMcp of this.pendingMcpStatusRequests.values()) resolveMcp({ ok: false, servers: [] })
    this.pendingMcpStatusRequests.clear()
    this.clearPendingContextRequests()
    for (const side of this.pendingSideQuestions.values()) {
      clearTimeout(side.timer)
      side.reject(Object.assign(new Error('Claude session closed'), { code: 'E_AGENT_UNAVAILABLE' }))
    }
    this.pendingSideQuestions.clear()
    this.pending.clear()
    this.pendingPaths.clear()
    this.tasks.clear()
    this.fgTasks.clear()
    this.toolCallDescriptions.clear()
    this.streamedToolInput.clear()
    this.settleAllRunningSubagents('stopped')
    if (wasRunning) {
      this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
    }
    this.child = undefined
    const sup = this.supervised
    this.supervised = undefined
    if (sup) await sup.stop().catch(() => undefined)
    if (this.activeRetry) {
      await this.activeRetry.catch(() => undefined)
    }
    const postRetrySup = this.supervised as SupervisedProcess | undefined
    this.supervised = undefined
    this.child = undefined
    if (postRetrySup) await postRetrySup.stop({ immediate: true }).catch(() => undefined)
    this.cleanupEphemeralPluginMcp()
    this.ownershipHandle?.remove()
    this.ownershipHandle = undefined
  }
}

export interface ClaudeAdapterOptions {
  idleReclaimMs?: number
  /** Transport selection: `'auto'` uses `@anthropic-ai/claude-agent-sdk` for real CLIs and supervised stream-json for scripted test shims. */
  transport?: 'auto' | 'sdk' | 'stream-json'
  ownership?: ProviderOwnershipJournal
  queryImpl?: typeof ClaudeSdkModule.query
  /** Optional remote transport (e.g. SSH stdio relay) — forces `stream-json` over remote stdio. */
  remote?: RemoteSpawnTransport
  /** Explicit Claude config dir for native `custom-title` writeback (defaults to `spec.env.CLAUDE_CONFIG_DIR` or `~/.claude`). */
  claudeRoot?: string
  /** Optional declarative profile override (including `versionRules`, `args`, `extraArgs`, `fullModeArgs`, `env`, `minimumVersion`). */
  profile?: AgentProfileConfig
  /** Optional full profiles array (resolved via `profileId ?? 'claude'`). */
  profiles?: readonly AgentProfileConfig[]
  /** Optional live reloader invoked on `refreshVersion()` so edits to `agent-profiles.json` take effect without restart. */
  reloadProfiles?: (() => readonly AgentProfileConfig[]) | undefined
  /** Profile id when resolving from `profiles` (defaults to `'claude'`). */
  profileId?: string
  /** Optional shared multi-version CLI capability tracker. */
  capabilities?: ClaudeCliCapabilities
  /** Enforce hard pre-launch refusal when installed CLI version is below `minimumVersion` (default: seamless-adapt + enrich startup failure). */
  enforceMinimumVersion?: boolean
  /** Additional directories to search when resolving the local or remote Claude CLI executable. */
  extraSearchDirs?: readonly string[] | undefined
}

function runColdClaudeSideQuestionAttempt(opts: {
  bin: string
  spec: LaunchSpec
  remote?: RemoteSpawnTransport
  cwd: string
  engineRef: string
  question: string
  timeoutMs: number
  compat: ClaudeOneShotCompatState
}): Promise<
  | { ok: true; text: string }
  | { ok: false; err: Error; stderr: string; exitCode: number | null; protocolTerminal?: boolean; launchFailed?: boolean; unsafeBatch?: boolean }
> {
  const args = buildClaudeOneShotArgs({
    prefixArgs: opts.spec.args,
    mode: 'stream-json',
    compat: opts.compat,
    permissionMode: 'plan',
    resume: opts.engineRef,
    includeStrictMcpControl: true,
    includeSettingsControl: true,
  })
  const rawSpecEnv = opts.spec.env ?? {}
  const explicitKeys = new Set(Object.keys(rawSpecEnv))
  const env = applyClaudeAutoUpdaterSuppression(
    opts.remote
      ? { ...rawSpecEnv }
      : sanitizeClaudeConfigDir(stripRejectedClaudeApiKey(cleanEnv(process.env, rawSpecEnv), { explicitKeys })),
    rawSpecEnv,
  )

  let proc: SupervisedProcess
  try {
    if (opts.remote) {
      proc = opts.remote.spawn({ command: opts.bin, args, cwd: opts.cwd, env })
    } else {
      const launch = resolveLaunchWithEffectivePath(opts.bin, args, env)
      proc = spawnSupervisedProcess({
        command: launch.file,
        args: launch.args,
        cwd: opts.cwd,
        env: launch.env ? { ...env, ...launch.env } : env,
        ...(launch.env && Object.keys(launch.env).length > 0 ? { preserveEnv: launch.env } : {}),
        ...(launch.options?.windowsVerbatimArguments !== undefined
          ? { windowsVerbatimArguments: launch.options.windowsVerbatimArguments }
          : {}),
        lifetime: 'session',
        closeRequest: 'stdin-end-and-sigterm',
      })
    }
  } catch (e) {
    return Promise.resolve({
      ok: false,
      err: Object.assign(e instanceof Error ? e : new Error(String(e)), { code: 'E_AGENT_UNAVAILABLE' }),
      stderr: '',
      exitCode: null,
      launchFailed: true,
      ...(isUnsafeBatchLaunchError(e) ? { unsafeBatch: true } : {}),
    })
  }

  const child = proc.child
  const initId = `init-${randomUUID()}`
  const sideId = `side-${randomUUID()}`
  const budget = Math.max(1_000, opts.timeoutMs)
  return new Promise((resolve) => {
    let settled = false
    let sideSent = false
    let stderr = ''
    let fallbackTimer: NodeJS.Timeout | undefined
    let cleanupClose: (() => void) | undefined
    const finish = (
      outcome:
        | { ok: true; text: string }
        | { ok: false; err: Error; stderr: string; exitCode: number | null; protocolTerminal?: boolean },
    ): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer)
      cleanupClose?.()
      cleanupClose = undefined
      void proc.stop().catch(() => undefined)
      resolve(outcome)
    }
    const sendSide = (): void => {
      if (settled || sideSent) return
      sideSent = true
      if (fallbackTimer !== undefined) { clearTimeout(fallbackTimer); fallbackTimer = undefined }
      try {
        child.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: sideId, request: { subtype: 'side_question', question: opts.question } })}\n`)
      } catch (e) {
        finish({ ok: false, err: Object.assign(e instanceof Error ? e : new Error(String(e)), { code: 'E_AGENT_UNAVAILABLE' }), stderr, exitCode: null })
      }
    }
    const timer = setTimeout(() => {
      finish({ ok: false, err: Object.assign(new Error('Claude side question timed out'), { code: 'TIMEOUT' }), stderr, exitCode: null, protocolTerminal: true })
    }, budget)
    timer.unref()

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (c: string) => { stderr = `${stderr}${c}`.slice(-4_000) })
    child.stdin?.on('error', () => { /* handled via close */ })
    child.on('error', (e) => finish({ ok: false, err: Object.assign(new Error(`Claude side question failed to start: ${e.message}`), { code: 'E_AGENT_UNAVAILABLE' }), stderr, exitCode: null }))
    cleanupClose = onChildClosedAfterExit(child, (code) => {
      const tail = stderr.trim().split('\n').slice(-2).join(' ')
      finish({ ok: false, err: Object.assign(new Error(tail || `Claude side question process exited (${String(code)})`), { code: 'E_AGENT_UNAVAILABLE' }), stderr, exitCode: code })
    })
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', lineSplitter((line) => {
      let msg: { type?: unknown; response?: { subtype?: unknown; request_id?: unknown; response?: Record<string, unknown>; error?: unknown; error_code?: unknown } }
      try { msg = JSON.parse(line) } catch { return }
      if (msg.type !== 'control_response') return
      const r = msg.response
      const rid = typeof r?.request_id === 'string' ? r.request_id : ''
      if (rid === initId) {
        sendSide()
        return
      }
      if (rid !== sideId) return
      if (r?.subtype === 'error') {
        const errMsg = String(r.error ?? r.error_code ?? 'Claude side question failed').slice(0, 500)
        const errCode = typeof r.error_code === 'string' ? r.error_code : undefined
        const code = isUnsupportedSideQuestionError(errMsg, errCode) ? 'E_FORK_UNSUPPORTED' : 'E_AGENT_UNAVAILABLE'
        finish({ ok: false, err: Object.assign(new Error(errMsg), { code }), stderr, exitCode: null, protocolTerminal: true })
        return
      }
      const rawResp = r?.response?.['response']
      const synthetic = r?.response?.['synthetic'] === true
      if (typeof rawResp !== 'string') {
        finish({ ok: false, err: Object.assign(new Error('Claude side question returned no answer'), { code: 'E_FORK_UNSUPPORTED' }), stderr, exitCode: null, protocolTerminal: true })
        return
      }
      const text = rawResp.trim()
      if (text === '' || (synthetic && text.startsWith('(API error:'))) {
        finish({ ok: false, err: Object.assign(new Error(text || 'Claude side question returned an empty answer'), { code: 'E_AGENT_UNAVAILABLE' }), stderr, exitCode: null, protocolTerminal: true })
        return
      }
      finish({ ok: true, text })
    }, MAX_ONE_SHOT_LINE_CHARS))
    child.once('spawn', () => {
      try {
        child.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: initId, request: { subtype: 'initialize' } })}\n`)
      } catch (e) {
        finish({ ok: false, err: Object.assign(e instanceof Error ? e : new Error(String(e)), { code: 'E_AGENT_UNAVAILABLE' }), stderr, exitCode: null })
        return
      }
      fallbackTimer = setTimeout(sendSide, 400)
      fallbackTimer.unref()
    })
  })
}

async function runColdClaudeSideQuestion(opts: {
  spec: LaunchSpec
  caps: ClaudeCliCapabilities
  remote?: RemoteSpawnTransport
  cwd: string
  engineRef: string
  question: string
  timeoutMs: number
  versionArgs?: readonly string[] | undefined
  customParser?: ((raw: string) => string | undefined) | undefined
  diagnostics?: CliDiagnosticsCollector | undefined
  extraSearchDirs?: readonly string[] | undefined
  resolveRemoteBin?: (() => Promise<string | undefined>) | undefined
}): Promise<string> {
  const bin = opts.remote
    ? (opts.resolveRemoteBin ? await opts.resolveRemoteBin() : await whichRemoteClaudeBin(opts.remote, opts.spec.command, opts.extraSearchDirs))
    : resolveClaudeLocalBin(opts.spec.command, opts.spec.env, opts.extraSearchDirs)
  if (!bin) {
    throw Object.assign(
      new Error(opts.remote ? `${opts.spec.command}: not found on ${opts.remote.label}` : `${opts.spec.command}: not found`),
      { code: 'E_AGENT_UNAVAILABLE' },
    )
  }
  const hostKey = opts.remote ? opts.remote.id : 'local'
  const runnerArgs = extractLeadingRunnerArgs(opts.spec.args)
  const configDir = opts.spec.env?.['CLAUDE_CONFIG_DIR']
  const binKey = await opts.caps.resolveBinKey({
    binPath: bin,
    prefixArgs: runnerArgs,
    versionArgs: opts.versionArgs,
    ...(opts.customParser ? { customParser: opts.customParser } : {}),
    remote: opts.remote,
    hostKey,
  })
  const outcome = await runClaudeOneShotWithCompatRetry<
    { ok: true; text: string } | { ok: false; err: Error }
  >({
    caps: opts.caps,
    binKey,
    capTarget: {
      binKey,
      binPath: bin,
      prefixArgs: runnerArgs,
      versionArgs: opts.versionArgs,
      ...(opts.customParser ? { customParser: opts.customParser } : {}),
      remote: opts.remote,
      hostKey,
      configDir,
      startProbe: !opts.remote && (!runnerArgs || runnerArgs.length === 0),
    },
    hostKey,
    configDir,
    isRemote: Boolean(opts.remote),
    includeSettings: true,
    includeStrictMcp: true,
    probeBudgetMs: 500,
    maxAttempts: 5,
    diagnostics: opts.diagnostics,
    fallbackValue: { ok: false, err: Object.assign(new Error('Claude side question failed'), { code: 'E_AGENT_UNAVAILABLE' }) },
    attempt: async (compat) => {
      const res = await runColdClaudeSideQuestionAttempt({
        bin,
        spec: opts.spec,
        ...(opts.remote ? { remote: opts.remote } : {}),
        cwd: opts.cwd,
        engineRef: opts.engineRef,
        question: opts.question,
        timeoutMs: opts.timeoutMs,
        compat,
      })
      if (res.ok) return { done: true, value: { ok: true, text: res.text } }
      if (res.protocolTerminal) return { done: true, value: { ok: false, err: res.err } }
      return {
        done: false,
        value: { ok: false, err: res.err },
        stderr: res.stderr,
        exitCode: res.exitCode,
        ...(res.launchFailed ? { launchFailed: true } : {}),
        ...(res.unsafeBatch ? { unsafeBatch: true } : {}),
      }
    },
  })
  if (outcome.ok) return outcome.text
  throw outcome.err
}

export async function runClaudeSuggestTitle(opts: {
  bin: string
  spec: LaunchSpec
  caps: ClaudeCliCapabilities
  claudeRoot: string
  snapshot: string
  versionArgs?: readonly string[] | undefined
  customParser?: ((raw: string) => string | undefined) | undefined
  diagnostics?: CliDiagnosticsCollector | undefined
  signal?: AbortSignal | undefined
  resolveLaunch?: typeof resolveSpawnLaunch | undefined
}): Promise<string | undefined> {
  if (opts.signal?.aborted) return undefined
  const prompt = `Give this conversation a concise title (2-6 words in English, or 6-18 characters in Chinese; same language as the conversation). Reply with only the title, no quotes or trailing punctuation.\n\n${opts.snapshot.slice(0, 4_000)}`
  const rawSpecEnv = opts.spec.env ?? {}
  const explicitKeys = new Set(Object.keys(rawSpecEnv))
  const env = applyClaudeAutoUpdaterSuppression(
    sanitizeClaudeConfigDir(stripRejectedClaudeApiKey(cleanEnv(process.env, rawSpecEnv), { explicitKeys })),
    rawSpecEnv,
  )
  const configDir = env['CLAUDE_CONFIG_DIR'] ?? opts.claudeRoot
  const runnerArgs = extractLeadingRunnerArgs(opts.spec.args)
  const binKey = await opts.caps.resolveBinKey({
    binPath: opts.bin,
    prefixArgs: runnerArgs,
    versionArgs: opts.versionArgs,
    ...(opts.customParser ? { customParser: opts.customParser } : {}),
    hostKey: 'local',
    signal: opts.signal,
  })
  if (opts.signal?.aborted) return undefined

  return runClaudeOneShotWithCompatRetry<string | undefined>({
    caps: opts.caps,
    binKey,
    capTarget: {
      binKey,
      binPath: opts.bin,
      prefixArgs: runnerArgs,
      versionArgs: opts.versionArgs,
      ...(opts.customParser ? { customParser: opts.customParser } : {}),
      configDir,
      hostKey: 'local',
      env,
      signal: opts.signal,
    },
    hostKey: 'local',
    configDir,
    isRemote: false,
    checkDontAskAndTools: true,
    includeSettings: true,
    includeStrictMcp: true,
    allowStdinPromptFallback: true,
    probeBudgetMs: 500,
    maxAttempts: 6,
    signal: opts.signal,
    diagnostics: opts.diagnostics,
    fallbackValue: undefined,
    attempt: async (compat) => {
      const args = buildClaudeOneShotArgs({
        prefixArgs: opts.spec.args,
        mode: 'print',
        compat,
        prompt,
        includeStrictMcpControl: true,
        includeSettingsControl: true,
      })
      const res = await new Promise<{
        code: number | null
        stdout: string
        stderr: string
        launchFailed?: boolean
        unsafeBatch?: boolean
      }>((resolve) => {
        let done = false
        let stdout = ''
        let stderr = ''
        let child: ChildProcess | undefined
        let timer: NodeJS.Timeout | undefined
        let cleanupClose: (() => void) | undefined
        let abortAttached = false

        const detachAbort = (): void => {
          if (abortAttached) {
            abortAttached = false
            opts.signal?.removeEventListener('abort', onAbort)
          }
        }

        const finish = (
          code: number | null,
          extra?: { launchFailed?: boolean; unsafeBatch?: boolean },
        ): void => {
          if (done) return
          done = true
          if (timer !== undefined) clearTimeout(timer)
          cleanupClose?.()
          cleanupClose = undefined
          detachAbort()
          if (child) {
            terminateLocalChildWithKillEscalation(child)
            child = undefined
          }
          resolve({ code, stdout, stderr, ...(extra ?? {}) })
        }

        const onAbort = (): void => finish(null)
        if (opts.signal?.aborted) {
          resolve({ code: null, stdout: '', stderr: '' })
          return
        }
        if (opts.signal) {
          opts.signal.addEventListener('abort', onAbort, { once: true })
          abortAttached = true
        }

        try {
          const launch = resolveLaunchWithEffectivePath(opts.bin, args, env, opts.resolveLaunch)
          child = spawn(launch.file, launch.args, {
            env: launch.env ? { ...env, ...launch.env } : env,
            stdio: [compat.passPromptViaStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
            windowsHide: true,
            ...(launch.options ?? {}),
          })
        } catch (err) {
          finish(null, { launchFailed: true, unsafeBatch: isUnsafeBatchLaunchError(err) })
          return
        }

        timer = setTimeout(() => finish(null), 25_000)
        timer.unref?.()
        child.stdout?.setEncoding('utf8')
        child.stdout?.on('data', (chunk: string) => { stdout = `${stdout}${chunk}`.slice(-4_000) })
        child.stderr?.setEncoding('utf8')
        child.stderr?.on('data', (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-4_000) })
        child.stdin?.on('error', () => { /* handled via close */ })
        child.on('error', () => finish(null))
        cleanupClose = onChildClosedAfterExit(child, (code) => finish(code))
        if (compat.passPromptViaStdin && child.stdin) {
          try {
            child.stdin.end(prompt)
          } catch { /* handled via close */ }
        }
      })

      if (res.code === 0) return { done: true, value: res.stdout }
      return {
        done: false,
        stdout: res.stdout,
        stderr: res.stderr,
        exitCode: res.code,
        ...(res.launchFailed ? { launchFailed: true } : {}),
        ...(res.unsafeBatch ? { unsafeBatch: true } : {}),
      }
    },
  })
}

let cachedClaudeSdkAvailable: boolean | undefined
function isClaudeSdkPackageAvailable(): boolean {
  if (cachedClaudeSdkAvailable !== undefined) return cachedClaudeSdkAvailable
  try {
    createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk')
    cachedClaudeSdkAvailable = true
  } catch {
    cachedClaudeSdkAvailable = false
  }
  return cachedClaudeSdkAvailable
}

export function createClaudeAdapter(spec: LaunchSpec, options: ClaudeAdapterOptions = {}): AgentAdapter {
  const envIdleMs = Number.parseInt(process.env.AA_CLI_IDLE_RECLAIM_MS || '', 10)
  const defaultIdleMs = Number.isFinite(envIdleMs) && envIdleMs >= 10_000 ? envIdleMs : 300_000
  const idleMs = options.idleReclaimMs ?? defaultIdleMs
  const caps = options.capabilities ?? new ClaudeCliCapabilities()
  const diagnostics = new CliDiagnosticsCollector()
  const catalogCaches = createClaudeCatalogCaches()
  const profileId = options.profileId ?? options.profile?.id ?? 'claude'
  const explicitProfiles = options.profile ? [options.profile] : options.profiles
  const reloadProfilesFn = options.reloadProfiles ?? (!explicitProfiles ? () => loadAgentProfilesFile() : undefined)
  let profileList: readonly AgentProfileConfig[] | undefined = explicitProfiles ?? reloadProfilesFn?.()
  const sessions = new Map<string, ClaudeSession | ClaudeSdkSession>()
  const capListeners = new Set<() => void>()
  const rememberedNativeTools = new Set<string>()
  const disposeCtrl = new AbortController()
  const hostKey = options.remote ? options.remote.id : 'local'
  let lastObservedVersion: string | undefined
  let lastDetectedBinPath: string | undefined
  let lastDetectedBinKey: string | undefined
  let lastDetectedFingerprint: string | undefined
  let lastCompat: CliCompatibilityInfo | undefined
  let runtimeTransportOverride: 'sdk' | 'cli' | undefined

  const getCombinedDiagnostics = (): CliDiagnostic[] => {
    const byCode = new Map<string, CliDiagnostic>()
    for (const d of caps.diagnostics(lastDetectedBinKey, hostKey)) {
      byCode.set(d.code, d)
    }
    for (const d of diagnostics.snapshot()) {
      byCode.set(d.code, d)
    }
    return [...byCode.values()].slice(-16)
  }

  const notifyCapChanged = (): void => {
    for (const cb of [...capListeners]) {
      try { cb() } catch { /* listener errors must not disrupt adapter */ }
    }
  }

  const resolveActiveProfile = (): ResolvedStructuredProfile | undefined =>
    resolveStructuredProfile(profileId, profileList, lastObservedVersion)

  const mergedProfileEnv = (profile?: ResolvedStructuredProfile): Record<string, string> | undefined =>
    profile?.env || spec.env ? { ...(profile?.env ?? {}), ...(spec.env ?? {}) } : undefined

  const resolveLocalClaudeBin = (cmd: string, env?: Readonly<Record<string, string>>): string | undefined =>
    resolveClaudeLocalBin(cmd, env, options.extraSearchDirs)

  const versionRuleChangedCommand = (profile?: ResolvedStructuredProfile): boolean => {
    const rules = profile?.profile.versionRules
    if (!rules || rules.length === 0) return false
    for (const rule of rules) {
      if (!matchesVersionRange(lastObservedVersion, rule.whenVersion)) continue
      if (rule.command !== undefined || (rule.commands !== undefined && rule.commands.length > 0)) {
        return true
      }
    }
    return false
  }

  const isExplicitResolvedSpecCommand = (profile?: ResolvedStructuredProfile): boolean => {
    if (!spec.command || spec.command === 'claude') return false
    const baseCmds = profile?.profile.commands ?? (profile?.profile.command ? [profile.profile.command] : [])
    return !baseCmds.includes(spec.command)
  }

  const resolveEffectiveCommand = (profile?: ResolvedStructuredProfile): string => {
    const env = mergedProfileEnv(profile)
    const ruleChanged = versionRuleChangedCommand(profile)
    const explicitSpec = isExplicitResolvedSpecCommand(profile)
    if (explicitSpec && !ruleChanged) {
      return spec.command
    }
    if (profile?.commands && profile.commands.length > 0 && !options.remote) {
      for (const cmd of profile.commands) {
        if (resolveLocalClaudeBin(cmd, env)) return cmd
      }
      if (explicitSpec && resolveLocalClaudeBin(spec.command, env)) {
        return spec.command
      }
      return profile.commands[0]!
    }
    return profile?.command ?? spec.command
  }

  const resolveRemoteClaudeBin = async (profile?: ResolvedStructuredProfile): Promise<string | undefined> => {
    if (!options.remote) return undefined
    const ruleChanged = versionRuleChangedCommand(profile)
    const explicitSpec = isExplicitResolvedSpecCommand(profile)
    const candidates: string[] = []
    const addCandidate = (c: string | undefined): void => {
      if (c && !candidates.includes(c)) candidates.push(c)
    }
    if (explicitSpec && !ruleChanged) {
      addCandidate(spec.command)
    }
    if (profile?.commands && profile.commands.length > 0) {
      for (const cmd of profile.commands) addCandidate(cmd)
    } else if (profile?.command) {
      addCandidate(profile.command)
    }
    if (candidates.length === 0 || (explicitSpec && !candidates.includes(spec.command))) {
      addCandidate(spec.command)
    }
    for (const cmd of candidates) {
      const hit = await whichRemoteClaudeBin(options.remote, cmd, options.extraSearchDirs)
      if (hit) return hit
    }
    return undefined
  }

  const buildEffectiveSpec = (profile?: ResolvedStructuredProfile): LaunchSpec => {
    const command = resolveEffectiveCommand(profile)
    const env = mergedProfileEnv(profile)
    const mergedArgs = [
      ...(spec.args ?? []),
      ...(profile?.args ?? []),
    ]
    return {
      command,
      ...(mergedArgs.length > 0 ? { args: mergedArgs } : {}),
      ...(env ? { env } : {}),
    }
  }

  const getClaudeRoot = (profile: ResolvedStructuredProfile | undefined = resolveActiveProfile()): string =>
    claudeConfigDirFor(buildEffectiveSpec(profile), options.claudeRoot)

  const evaluateCompat = (
    version: string | undefined,
    profile?: ResolvedStructuredProfile,
    probeStatus?: CliProbeStatus,
  ): CliCompatibilityInfo => {
    const installHint = profile?.installHint ?? STRUCTURED_CLI_SPECS.claude.installHint
    const minimumVersions = resolveStructuredMinimumPolicy(profile, STRUCTURED_CLI_SPECS.claude.minimumVersions)
    const customParser = compileVersionPattern(profile?.versionPattern)
    const compat = evaluateCliVersionCompat(version, {
      agentId: 'claude',
      agentName: profile?.name ?? STRUCTURED_CLI_SPECS.claude.name,
      ...(customParser ? { customParser } : {}),
      ...(minimumVersions && minimumVersions.length > 0
        ? { minimumVersions }
        : STRUCTURED_CLI_SPECS.claude.outdatedBelow
          ? { outdatedBelow: STRUCTURED_CLI_SPECS.claude.outdatedBelow }
          : {}),
      ...(profile?.ignoreMinimumVersion !== undefined ? { ignoreMinimumVersion: profile.ignoreMinimumVersion } : {}),
      installHint,
    })
    return probeStatus !== undefined ? { ...compat, probeStatus } : compat
  }

  const invalidateAdapterCaches = (): void => {
    catalogCaches.modelCache.clear()
    catalogCaches.commandCache.clear()
  }

  const recordAdapterVersion = (
    rawVer: string | undefined,
    opts?: {
      binPath?: string
      binKey?: string
      fingerprint?: string
      probeStatus?: CliProbeStatus
      probeFailed?: boolean
      notify?: boolean
    },
  ): CliCompatibilityInfo => {
    const prevVer = lastObservedVersion
    const prevStatus = lastCompat?.status
    const prevFp = lastDetectedFingerprint
    if (opts?.binPath) lastDetectedBinPath = opts.binPath
    if (opts?.binKey) lastDetectedBinKey = opts.binKey
    if (opts?.fingerprint) lastDetectedFingerprint = opts.fingerprint
    const cleanVer = sanitizeEngineVersion(rawVer)
    if (opts?.probeFailed) {
      // Never retain a stale version paired with an unknown/failed re-probe.
      lastObservedVersion = undefined
    } else if (cleanVer) {
      lastObservedVersion = cleanVer
    }
    const profile = resolveActiveProfile()
    lastCompat = evaluateCompat(lastObservedVersion, profile, opts?.probeStatus)
    const changed = (
      lastObservedVersion !== prevVer
      || (opts?.fingerprint !== undefined && prevFp !== undefined && opts.fingerprint !== prevFp)
      || (prevStatus !== undefined && lastCompat.status !== prevStatus)
    )
    if (changed) {
      invalidateAdapterCaches()
      if (opts?.notify !== false) notifyCapChanged()
    }
    return lastCompat
  }

  const computeUseSdk = (profile: ResolvedStructuredProfile | undefined = resolveActiveProfile()): boolean =>
    !options.remote && (
      options.transport === 'sdk'
      || options.queryImpl !== undefined
      || (
        options.transport !== 'stream-json'
        && (!spec.args || spec.args.length === 0)
        && (!profile?.args || profile.args.length === 0)
        && isClaudeSdkPackageAvailable()
      )
    )

  const onSessionToolsUpdated = (tools: readonly string[]): void => {
    const filtered = extractNonMcpNativeTools(tools)
    let changed = false
    for (const tn of filtered) {
      if (!rememberedNativeTools.has(tn)) {
        rememberedNativeTools.add(tn)
        changed = true
      }
    }
    if (changed) notifyCapChanged()
  }

  const onSessionVersionObserved = (ver: string, binKey?: string): void => {
    recordAdapterVersion(ver, { ...(binKey ? { binKey } : {}), probeStatus: 'ok', notify: true })
  }

  const runDetect = async (
    opts: { bypassCache?: boolean; notifyOnChange?: boolean } = {},
    reprobeDepth = 0,
  ): Promise<DetectResult> => {
    const activeProfile = resolveActiveProfile()
    const effSpec = buildEffectiveSpec(activeProfile)
    const leadingRunnerArgs = extractLeadingRunnerArgs(effSpec.args)
    const profileVersionArgs = activeProfile?.versionArgs
    const customParser = compileVersionPattern(activeProfile?.versionPattern)

    if (options.remote) {
      const path = await resolveRemoteClaudeBin(activeProfile)
      if (!path) {
        lastObservedVersion = undefined
        lastDetectedBinPath = undefined
        lastDetectedBinKey = undefined
        lastDetectedFingerprint = undefined
        lastCompat = undefined
        return { found: false, signedIn: 'unknown', probeStatus: 'missing' }
      }
      const probed = await probeRemoteCliVersion({
        remote: options.remote,
        agentId: 'claude',
        executable: path,
        ...(profileVersionArgs && profileVersionArgs.length > 0 ? { versionArgs: profileVersionArgs } : {}),
        ...(leadingRunnerArgs && leadingRunnerArgs.length > 0 ? { prefixArgs: leadingRunnerArgs } : {}),
        ...(customParser ? { customParser } : {}),
        ...(effSpec.env ? { env: effSpec.env } : {}),
        timeoutMs: 10_000,
      })
      let parsedVer: string | undefined
      let displayVer: string | undefined
      const binKey = await caps.resolveBinKey({
        binPath: path,
        prefixArgs: leadingRunnerArgs,
        versionArgs: profileVersionArgs,
        ...(customParser ? { customParser } : {}),
        remote: options.remote,
        hostKey,
      })
      if (probed.ok) {
        diagnostics.delete('claude_version_probe_failed')
        parsedVer = probed.parsedVersion
        displayVer = sanitizeEngineVersion(probed.parsedVersion ?? probed.rawVersion)
        if (parsedVer && binKey) {
          caps.recordObservedVersion(binKey, parsedVer, {
            ttlMs: REMOTE_VERSION_TTL_MS,
            rawVersion: probed.rawVersion,
            command: path,
            ...(customParser ? { customParser } : {}),
          })
        }
      } else {
        diagnostics.record(
          'claude_version_probe_failed',
          'warn',
          `Remote Claude CLI version probe failed (${probed.status})${probed.exitCode !== undefined && probed.exitCode !== null ? ` [exit ${probed.exitCode}]` : ''}`,
          {
            hostKey,
            status: probed.status,
            ...(probed.exitCode !== undefined && probed.exitCode !== null ? { exitCode: probed.exitCode } : {}),
          },
        )
      }
      const compat = recordAdapterVersion(parsedVer ?? displayVer, {
        binPath: path,
        ...(binKey ? { binKey } : {}),
        probeStatus: probed.status,
        probeFailed: !probed.ok,
        notify: opts.notifyOnChange === true,
      })
      if (reprobeDepth === 0 && probed.ok) {
        const nextProfile = resolveActiveProfile()
        const nextSpec = buildEffectiveSpec(nextProfile)
        if (nextSpec.command !== effSpec.command) {
          const nextPath = await resolveRemoteClaudeBin(nextProfile)
          if (nextPath && nextPath !== path) {
            return runDetect(opts, 1)
          }
        }
      }
      const resolvedProfile = resolveActiveProfile()
      const detectEnv = buildEffectiveSpec(resolvedProfile).env
      const signedIn = resolvedProfile?.authCheck
        ? (await probeStructuredProfileAuth(resolvedProfile, path, {
            ...(detectEnv ? { env: detectEnv } : {}),
            remote: options.remote,
          })) ?? 'unknown'
        : 'unknown'
      const diags = getCombinedDiagnostics()
      return {
        found: true,
        path,
        signedIn,
        ...(displayVer ? { version: displayVer } : {}),
        compatStatus: compat.status,
        ...(compat.minimumVersion ? { minimumVersion: compat.minimumVersion } : {}),
        ...(compat.warning ? { compatWarning: compat.warning } : {}),
        ...(compat.upgradeHint ? { upgradeHint: compat.upgradeHint } : {}),
        ...(compat.probeStatus ? { probeStatus: compat.probeStatus } : {}),
        ...(diags.length > 0 ? { diagnostics: diags } : {}),
      }
    }

    const path = resolveLocalClaudeBin(effSpec.command, effSpec.env)
    if (path === undefined) {
      lastObservedVersion = undefined
      lastDetectedBinPath = undefined
      lastDetectedBinKey = undefined
      lastDetectedFingerprint = undefined
      lastCompat = undefined
      return { found: false, signedIn: 'unknown', probeStatus: 'missing' }
    }
    const bypassVersionCache = opts.bypassCache === true || (lastCompat !== undefined && lastCompat.probeStatus !== undefined && lastCompat.probeStatus !== 'ok')
    const probed = await probeCliVersion({
      agentId: 'claude',
      executable: path,
      ...(profileVersionArgs && profileVersionArgs.length > 0 ? { versionArgs: profileVersionArgs } : {}),
      ...(leadingRunnerArgs && leadingRunnerArgs.length > 0 ? { prefixArgs: leadingRunnerArgs } : {}),
      ...(customParser ? { customParser } : {}),
      ...(effSpec.env ? { env: effSpec.env } : {}),
      timeoutMs: 8_000,
      bypassCache: bypassVersionCache,
    })
    let parsedVer: string | undefined
    let displayVer: string | undefined
    const binKey = await caps.resolveBinKey({
      binPath: path,
      prefixArgs: leadingRunnerArgs,
      versionArgs: profileVersionArgs,
      ...(customParser ? { customParser } : {}),
      bypassFingerprintCache: opts.bypassCache === true,
    })
    if (probed.ok) {
      parsedVer = probed.parsedVersion
      displayVer = sanitizeEngineVersion(probed.parsedVersion ?? probed.rawVersion)
      if (parsedVer && binKey) {
        caps.recordObservedVersion(binKey, parsedVer, {
          rawVersion: probed.rawVersion,
          command: path,
          ...(customParser ? { customParser } : {}),
        })
      }
    }
    const compat = recordAdapterVersion(parsedVer ?? displayVer, {
      binPath: path,
      ...(binKey ? { binKey } : {}),
      ...(probed.fingerprint ? { fingerprint: probed.fingerprint.stamp } : {}),
      probeStatus: probed.status,
      probeFailed: !probed.ok,
      notify: opts.notifyOnChange === true,
    })
    if (reprobeDepth === 0 && probed.ok) {
      const nextProfile = resolveActiveProfile()
      const nextSpec = buildEffectiveSpec(nextProfile)
      const nextPath = resolveLocalClaudeBin(nextSpec.command, nextSpec.env)
      if (nextPath && nextPath !== path) {
        return runDetect(opts, 1)
      }
    }
    const resolvedProfile = resolveActiveProfile()
    const detectEnv = buildEffectiveSpec(resolvedProfile).env
    const signedIn = resolvedProfile?.authCheck
      ? (await probeStructuredProfileAuth(resolvedProfile, path, {
          ...(detectEnv ? { env: detectEnv } : {}),
        })) ?? 'unknown'
      : 'unknown'
    const diags = getCombinedDiagnostics()
    return {
      found: true,
      path,
      signedIn,
      ...(displayVer ? { version: displayVer } : {}),
      compatStatus: compat.status,
      ...(compat.minimumVersion ? { minimumVersion: compat.minimumVersion } : {}),
      ...(compat.warning ? { compatWarning: compat.warning } : {}),
      ...(compat.upgradeHint ? { upgradeHint: compat.upgradeHint } : {}),
      ...(compat.probeStatus ? { probeStatus: compat.probeStatus } : {}),
      ...(diags.length > 0 ? { diagnostics: diags } : {}),
    }
  }

  return {
    kind: 'claude',
    detect(): Promise<DetectResult> {
      return runDetect({ bypassCache: false, notifyOnChange: false })
    },
    version(): string | undefined {
      return lastObservedVersion
    },
    compatibility(): CliCompatibilityInfo | undefined {
      return lastCompat
    },
    diagnostics(): readonly CliDiagnostic[] {
      return getCombinedDiagnostics()
    },
    async refreshVersion(): Promise<void> {
      const prevVer = lastObservedVersion
      const prevCompat = lastCompat?.status
      const prevFp = lastDetectedFingerprint
      if (reloadProfilesFn) {
        profileList = reloadProfilesFn()
      }
      caps.clearForForceRecheck(hostKey, lastDetectedBinKey)
      if (!options.remote) {
        const effSpec = buildEffectiveSpec(resolveActiveProfile())
        const bin = lastDetectedBinPath ?? resolveLocalClaudeBin(effSpec.command, effSpec.env)
        if (bin) {
          const fp = await statExecutableFingerprint(bin, { bypassCache: true })
          if (fp && prevFp && fp.stamp !== prevFp) {
            invalidateAdapterCaches()
          }
        }
      } else {
        options.remote.invalidateWhichCache?.()
        invalidateAdapterCaches()
      }
      await runDetect({ bypassCache: true, notifyOnChange: false })
      if (
        lastObservedVersion !== prevVer
        || lastCompat?.status !== prevCompat
        || (lastDetectedFingerprint !== undefined && prevFp !== undefined && lastDetectedFingerprint !== prevFp)
      ) {
        runtimeTransportOverride = undefined
        invalidateAdapterCaches()
        notifyCapChanged()
      }
    },
    metadata(): AgentAdapterMetadata {
      const profile = resolveActiveProfile()
      return {
        ...(profile?.loginHint ? { loginHint: profile.loginHint } : {}),
        ...(profile?.loginCommand ? { loginCommand: profile.loginCommand } : {}),
        ...(profile?.resumeCommand ? { resumeCommand: profile.resumeCommand } : {}),
        ...(profile?.defaultModes ? { defaultModes: profile.defaultModes } : {}),
      }
    },
    async listModels(): Promise<ModelInfo[]> {
      for (const s of sessions.values()) {
        if (s instanceof ClaudeSdkSession && s.state() !== 'closed') {
          const live = await s.supportedModels()
          if (live && live.length > 0) return live
        }
      }
      const activeProfile = resolveActiveProfile()
      const effSpec = buildEffectiveSpec(activeProfile)
      const customParser = compileVersionPattern(activeProfile?.versionPattern)
      return (await claudeModels(effSpec, {
        caps,
        caches: catalogCaches,
        claudeRoot: getClaudeRoot(activeProfile),
        remote: options.remote,
        signal: disposeCtrl.signal,
        profileExtraArgs: activeProfile?.extraArgs,
        versionArgs: activeProfile?.versionArgs,
        ...(customParser ? { customParser } : {}),
        diagnostics,
        extraSearchDirs: options.extraSearchDirs,
        ...(options.remote ? { resolveRemoteBin: () => resolveRemoteClaudeBin(activeProfile) } : {}),
      })).models
    },
    async catalog(catalogOpts?: { background?: boolean; bypassCache?: boolean }): Promise<CatalogInfo> {
      if (catalogOpts?.bypassCache !== true) {
        for (const s of sessions.values()) {
          if (s instanceof ClaudeSdkSession && s.state() !== 'closed') {
            const live = await s.supportedModels()
            if (live && live.length > 0) return { models: live, canSwitch: true, source: 'runtime' }
          }
        }
      }
      const activeProfile = resolveActiveProfile()
      const effSpec = buildEffectiveSpec(activeProfile)
      const customParser = compileVersionPattern(activeProfile?.versionPattern)
      const { models, live } = await claudeModels(effSpec, {
        caps,
        caches: catalogCaches,
        claudeRoot: getClaudeRoot(activeProfile),
        remote: options.remote,
        signal: disposeCtrl.signal,
        background: catalogOpts?.background,
        bypassCache: catalogOpts?.bypassCache,
        profileExtraArgs: activeProfile?.extraArgs,
        versionArgs: activeProfile?.versionArgs,
        ...(customParser ? { customParser } : {}),
        diagnostics,
        extraSearchDirs: options.extraSearchDirs,
        ...(options.remote ? { resolveRemoteBin: () => resolveRemoteClaudeBin(activeProfile) } : {}),
      })
      return { models, canSwitch: true, source: live ? 'runtime' : 'static' }
    },
    defaultModel(): string | undefined { return 'default' },
    onCapabilitiesChanged(cb: () => void): () => void {
      capListeners.add(cb)
      return () => { capListeners.delete(cb) }
    },
    capabilities(): AgentCapabilities {
      const liveNative = new Set<string>(rememberedNativeTools)
      for (const s of sessions.values()) {
        if (s.state() === 'closed') continue
        for (const tn of s.probedNativeTools()) liveNative.add(tn)
      }
      const probedNativeTools = [...liveNative]
      const lowerProbed = new Set(probedNativeTools.map((t) => t.toLowerCase()))
      const probedHasBrowser = [...lowerProbed].some((t) => t === 'browser_subagent' || t === 'browser_use' || t.startsWith('browser_') || t.startsWith('playwright_'))
      const probedHasSchedule = lowerProbed.has('schedule') || lowerProbed.has('cron') || lowerProbed.has('cron_create') || lowerProbed.has('schedule_task')
      const probedHasReminder = lowerProbed.has('reminder') || lowerProbed.has('create_reminder')
      const probedHasMonitor = lowerProbed.has('watcher') || lowerProbed.has('monitor') || lowerProbed.has('create_watcher')
      const profile = resolveActiveProfile()
      const effectiveTransport: 'sdk' | 'cli' = runtimeTransportOverride ?? (computeUseSdk(profile) ? 'sdk' : 'cli')
      const base: AgentCapabilities = {
        fork: 'native', ask: ['snapshot'], forkProbe: 'verified', steer: true,
        queue: { supported: true, durable: false }, withdraw: false, discover: true, resume: true,
        transport: effectiveTransport,
        compact: true, contextUsage: true, mcpServers: true, subagents: true,
        terminalHandoff: true, approvalEnforcement: true,
        commands: true, skills: true, planMode: true,
        nativeFs: true,
        nativeExec: true,
        nativeWeb: true,
        nativeBrowser: probedHasBrowser,
        nativeSchedule: probedHasSchedule,
        nativeReminder: probedHasReminder,
        nativeMonitor: probedHasMonitor,
        ...(probedNativeTools.length > 0 ? { probedNativeTools } : {}),
      }
      return profile?.capabilityOverrides ? mergeAgentCapabilities(base, profile.capabilityOverrides) : base
    },
    async askSide(opts: SideAskOptions): Promise<SideAskResult> {
      if (opts.mode !== 'snapshot') {
        throw Object.assign(new Error(`Claude Code side-ask uses native snapshot channel, not '${opts.mode}'`), { code: 'E_FORK_UNSUPPORTED' })
      }
      const activeProfile = resolveActiveProfile()
      const effSpec = buildEffectiveSpec(activeProfile)
      const customParser = compileVersionPattern(activeProfile?.versionPattern)
      const live = (opts.sessionId ? sessions.get(opts.sessionId) : undefined)
        ?? [...sessions.values()].find((s) => s.state() !== 'closed' && opts.engineRef !== undefined && s.engineRef() === opts.engineRef)
      if (live && live.state() !== 'closed') {
        const wasRunning = live.state() === 'running'
        try {
          const text = await live.askSideQuestion(opts.question, opts.timeoutMs)
          return { text: text.slice(0, opts.maxReplyChars), includesInflight: wasRunning }
        } catch (err) {
          const code = (err as { code?: unknown } | null)?.code
          const fallbackRef = opts.engineRef ?? live.engineRef()
          if (code !== 'E_FORK_UNSUPPORTED' || wasRunning || !fallbackRef) throw err
          const text = await runColdClaudeSideQuestion({
            spec: effSpec,
            caps,
            ...(options.remote ? { remote: options.remote, resolveRemoteBin: () => resolveRemoteClaudeBin(activeProfile) } : {}),
            versionArgs: activeProfile?.versionArgs,
            ...(customParser ? { customParser } : {}),
            diagnostics,
            extraSearchDirs: options.extraSearchDirs,
            cwd: opts.cwd,
            engineRef: fallbackRef,
            question: opts.question,
            timeoutMs: opts.timeoutMs,
          })
          return { text: text.slice(0, opts.maxReplyChars), includesInflight: false }
        }
      }
      if (!opts.engineRef) {
        throw Object.assign(new Error('Claude session is not active and has no engine ref to resume'), { code: 'E_NO_ENGINE_REF' })
      }
      const text = await runColdClaudeSideQuestion({
        spec: effSpec,
        caps,
        ...(options.remote ? { remote: options.remote, resolveRemoteBin: () => resolveRemoteClaudeBin(activeProfile) } : {}),
        versionArgs: activeProfile?.versionArgs,
        ...(customParser ? { customParser } : {}),
        diagnostics,
        extraSearchDirs: options.extraSearchDirs,
        cwd: opts.cwd,
        engineRef: opts.engineRef,
        question: opts.question,
        timeoutMs: opts.timeoutMs,
      })
      return { text: text.slice(0, opts.maxReplyChars), includesInflight: false }
    },
    async listCommands(opts?: { cwd?: string | undefined; sessionId?: string | undefined }): Promise<CommandListResult> {
      if (opts?.sessionId) {
        const active = sessions.get(opts.sessionId)
        if (active && active.state() !== 'closed') {
          return active.listCommands()
        }
      }
      for (const s of sessions.values()) {
        if (s.state() !== 'closed' && !opts?.cwd) {
          const borrowed = await s.listCommands()
          // Never leak another open session's active modeId/planMode when borrowing its command catalog.
          const { modeId: _dropModeId, planMode: _dropPlanMode, ...catalogOnly } = borrowed
          return catalogOnly
        }
      }
      const activeProfile = resolveActiveProfile()
      const effSpec = buildEffectiveSpec(activeProfile)
      const customParser = compileVersionPattern(activeProfile?.versionPattern)
      const claudeRoot = getClaudeRoot(activeProfile)
      let sdkCmds: RawClaudeSdkCommand[] | undefined
      if (!disposeCtrl.signal.aborted) {
        const bin = options.remote
          ? await resolveRemoteClaudeBin(activeProfile)
          : resolveLocalClaudeBin(effSpec.command, effSpec.env)
        if (bin && !disposeCtrl.signal.aborted) {
          const probed = await probeClaudeCatalog({
            bin,
            spec: effSpec,
            caps,
            caches: catalogCaches,
            claudeRoot,
            remote: options.remote,
            wantCommands: true,
            profileExtraArgs: activeProfile?.extraArgs,
            versionArgs: activeProfile?.versionArgs,
            ...(customParser ? { customParser } : {}),
            diagnostics,
            signal: disposeCtrl.signal,
          })
          sdkCmds = probed.commands
        }
      }
      const fsCommands = await discoverClaudeFilesystemCommands({
        claudeConfigDir: options.remote ? effSpec.env?.['CLAUDE_CONFIG_DIR'] : claudeRoot,
        cwd: opts?.cwd,
        remote: options.remote,
        env: effSpec.env,
      }).catch(() => [] as SlashCommandDecl[])
      const commands = mergeClaudeCommands({
        sdkCommands: sdkCmds,
        fsCommands,
        withheldCommands: activeProfile?.withheldCommands,
      })
      return {
        commands,
        modes: [...CLAUDE_MODES],
        source: sdkCmds || fsCommands.length > 0 ? 'runtime' : 'static',
      }
    },
    async configure(opts: ConfigureSessionOptions): Promise<unknown> {
      const s = sessions.get(opts.sessionId)
      if (!s || s.state() === 'closed') return { hotSwitched: false }

      // Apply model first so permission ladder / effort validation observes the new model (Orca parity).
      let allOk = true
      if (opts.model !== undefined) {
        if (!(await s.setModel(opts.model))) allOk = false
      }
      const hasModeChange = opts.permissionMode !== undefined || opts.modeId !== undefined || opts.planMode !== undefined
      if (hasModeChange) {
        if (opts.modeId !== undefined) {
          if (!(await s.setModeId(opts.modeId))) allOk = false
        } else if (opts.permissionMode !== undefined) {
          if (!(await s.setPermissionTier(opts.permissionMode))) allOk = false
          if (opts.planMode !== undefined && opts.permissionMode !== 'read') {
            if (!(await s.setPlanMode(opts.planMode === true))) allOk = false
          }
        } else if (opts.planMode !== undefined) {
          if (!(await s.setPlanMode(opts.planMode === true))) allOk = false
        }
      }
      if (opts.effort !== undefined) {
        if (!(await s.setEffort(opts.effort))) allOk = false
      }

      return {
        hotSwitched: allOk,
        planMode: s.isPlanMode(),
        modeId: s.currentModeId(),
        ...(s.currentModel() ? { model: s.currentModel() } : {}),
        ...(s.currentEffort() ? { effort: s.currentEffort() } : {}),
      }
    },
    async syncTitle(engineRef: string, title: string): Promise<boolean> {
      if (options.remote) return false
      return writeClaudeCustomTitle(getClaudeRoot(), engineRef, title)
    },
    async suggestTitle(snapshot: string): Promise<string | undefined> {
      if (options.remote || disposeCtrl.signal.aborted) return undefined
      const activeProfile = resolveActiveProfile()
      const effSpec = buildEffectiveSpec(activeProfile)
      const customParser = compileVersionPattern(activeProfile?.versionPattern)
      const bin = resolveLocalClaudeBin(effSpec.command, effSpec.env)
      if (bin === undefined) return undefined
      return runClaudeSuggestTitle({
        bin,
        spec: effSpec,
        caps,
        claudeRoot: getClaudeRoot(activeProfile),
        snapshot,
        versionArgs: activeProfile?.versionArgs,
        ...(customParser ? { customParser } : {}),
        diagnostics,
        signal: disposeCtrl.signal,
      })
    },
    async forkOffline(engineRef: string, boundary: 'last_turn_end' | 'now', opts?: ForkOptions & { claudeRoot?: string | undefined }): Promise<{ forkRef: string }> {
      const activeProfile = resolveActiveProfile()
      const effSpec = buildEffectiveSpec(activeProfile)
      return forkClaudeSessionTranscript({
        spec: effSpec,
        claudeRoot: opts?.claudeRoot ?? getClaudeRoot(activeProfile),
        remote: options.remote,
        isDead: () => false,
        isRunning: () => false,
        currentEngineRef: () => engineRef,
        whenEngineRef: () => Promise.resolve(engineRef),
        waitIdle: () => Promise.resolve(),
        boundary,
        opts,
      })
    },
    async open(opts: OpenOptions): Promise<AdapterSession> {
      let activeProfile = resolveActiveProfile()
      const checkEnforceMin = (prof: ResolvedStructuredProfile | undefined): boolean =>
        (options.enforceMinimumVersion === true || prof?.enforceMinimumVersion === true)
        && prof?.ignoreMinimumVersion !== true
      let enforceMin = checkEnforceMin(activeProfile)
      const mightEnforceMin = enforceMin
        || (activeProfile?.ignoreMinimumVersion !== true && Boolean(activeProfile?.profile.versionRules?.some((r) => r.enforceMinimumVersion === true)))
      if (mightEnforceMin && lastCompat === undefined) {
        // Fast bounded pre-launch version probe when open() is called before detect() so enforcement cannot be bypassed.
        let probeTimer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            runDetect({ bypassCache: false, notifyOnChange: false }).catch(() => undefined),
            new Promise<void>((resolve) => {
              probeTimer = setTimeout(resolve, 2_000)
              probeTimer.unref?.()
            }),
          ])
        } finally {
          if (probeTimer !== undefined) clearTimeout(probeTimer)
        }
        activeProfile = resolveActiveProfile()
        enforceMin = checkEnforceMin(activeProfile)
      }
      if (enforceMin && lastCompat?.status === 'too_old') {
        throw makeCliTooOldError('claude', lastCompat, activeProfile?.name ?? 'Claude Code')
      }
      // Prune previously closed sessions so `sessions` Map never grows unboundedly over long server uptime.
      for (const [sid, existing] of sessions) {
        if (sid !== opts.sessionId && existing.state() === 'closed') sessions.delete(sid)
      }
      const enrichStartupError = (err: unknown): unknown => {
        const errCode = (err as { code?: string })?.code
        const hasMinPolicy = (resolveStructuredMinimumPolicy(activeProfile, STRUCTURED_CLI_SPECS.claude.minimumVersions)?.length ?? 0) > 0
        if (
          errCode !== 'E_CLAUDE_ENTERPRISE_POLICY'
          && errCode !== 'E_CLI_VERSION_UNSUPPORTED'
          && lastCompat?.status === 'too_old'
          && hasMinPolicy
          && !activeProfile?.ignoreMinimumVersion
        ) {
          return makeCliTooOldError('claude', lastCompat, activeProfile?.name ?? 'Claude Code')
        }
        return err
      }
      let s = sessions.get(opts.sessionId)
      if (s === undefined || s.state() === 'closed') {
        const effSpec = buildEffectiveSpec(activeProfile)
        const sessionClaudeRoot = opts.botRuntime ? opts.botRuntime.configDir : getClaudeRoot(activeProfile)
        const useSdkForOpen = opts.botRuntime ? Boolean(options.queryImpl) : computeUseSdk(activeProfile)
        const wrapClose = (created: ClaudeSession | ClaudeSdkSession): void => {
          const origClose = created.close.bind(created)
          created.close = async () => {
            try { await origClose() } finally {
              if (sessions.get(opts.sessionId) === created) sessions.delete(opts.sessionId)
            }
          }
        }
        if (useSdkForOpen) {
          const sdkSession = new ClaudeSdkSession(opts.sessionId, {
            spec: effSpec,
            idleReclaimMs: idleMs,
            claudeRoot: sessionClaudeRoot,
            ...(options.ownership ? { ownership: options.ownership } : {}),
            ...(options.queryImpl ? { queryImpl: options.queryImpl } : {}),
            onToolsUpdated: onSessionToolsUpdated,
            capabilities: caps,
            ...(activeProfile ? { profile: activeProfile } : {}),
            onVersionObserved: onSessionVersionObserved,
            ...(options.extraSearchDirs ? { extraSearchDirs: options.extraSearchDirs } : {}),
            diagnostics,
            specIncludesProfileArgs: true,
          })
          wrapClose(sdkSession)
          sessions.set(opts.sessionId, sdkSession)
          try {
            await sdkSession.start(opts)
            if (runtimeTransportOverride === 'cli') {
              runtimeTransportOverride = 'sdk'
              notifyCapChanged()
            }
            s = sdkSession
          } catch (err) {
            if (sessions.get(opts.sessionId) === sdkSession) sessions.delete(opts.sessionId)
            await sdkSession.close().catch(() => undefined)
            // Enterprise policy / fail-closed version errors must fail fast; automatic fallback runs ONLY on CLI-SDK mismatch.
            const sdkErrCode = (err as { code?: string })?.code
            if (
              sdkErrCode === 'E_CLAUDE_ENTERPRISE_POLICY'
              || sdkErrCode === 'E_CLI_VERSION_UNSUPPORTED'
              || !isSdkCliMismatchError(err)
            ) {
              throw enrichStartupError(err)
            }
            const reason = (err instanceof Error ? err.message : String(err)).slice(0, 500)
            const fallback = new ClaudeSession(
              opts.sessionId,
              effSpec,
              idleMs,
              options.ownership,
              options.remote,
              sessionClaudeRoot,
              onSessionToolsUpdated,
              caps,
              activeProfile,
              onSessionVersionObserved,
              options.extraSearchDirs,
              options.remote ? () => resolveRemoteClaudeBin(activeProfile) : undefined,
              diagnostics,
              true,
            )
            wrapClose(fallback)
            sessions.set(opts.sessionId, fallback)
            try {
              await fallback.start(opts)
            } catch (fbErr) {
              if (sessions.get(opts.sessionId) === fallback) sessions.delete(opts.sessionId)
              throw enrichStartupError(fbErr)
            }
            runtimeTransportOverride = 'cli'
            diagnostics.record(
              'sdk_fallback',
              'warn',
              `Claude Agent SDK failed during startup; fell back to stream-json CLI: ${reason.slice(0, 200)}`,
              { reason: reason.slice(0, 300) },
            )
            fallback.emitNotice({
              tone: 'warn',
              code: 'E_CLAUDE_SDK_FALLBACK',
              text: `Claude Agent SDK startup failed; fell back to stream-json CLI transport (${reason.slice(0, 200)}).`,
              details: { reason },
            })
            notifyCapChanged()
            s = fallback
          }
        } else {
          const cliSession = new ClaudeSession(
            opts.sessionId,
            effSpec,
            idleMs,
            options.ownership,
            options.remote,
            sessionClaudeRoot,
            onSessionToolsUpdated,
            caps,
            activeProfile,
            onSessionVersionObserved,
            options.extraSearchDirs,
            options.remote ? () => resolveRemoteClaudeBin(activeProfile) : undefined,
            diagnostics,
            true,
          )
          wrapClose(cliSession)
          sessions.set(opts.sessionId, cliSession)
          try {
            await cliSession.start(opts)
          } catch (err) {
            if (sessions.get(opts.sessionId) === cliSession) sessions.delete(opts.sessionId)
            throw enrichStartupError(err)
          }
          s = cliSession
        }
      }
      return s
    },
    async dispose(): Promise<void> {
      disposeCtrl.abort()
      await Promise.all([...sessions.values()].map((s) => s.close()))
      sessions.clear()
    },
  }
}
