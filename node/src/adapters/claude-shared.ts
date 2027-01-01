/**
 * Shared Claude Code constants, model mapping, transient control-error classification,
 * safe child-close watching, effective-PATH launch resolution, and Orca-aligned one-shot
 * compatibility retry helpers shared across `claude.ts` and `claude-sdk.ts`.
 */
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PermissionMode as ClaudePermissionMode } from '@anthropic-ai/claude-agent-sdk'
import { isNativePermissionMode } from '@anywhereai/protocol'
import type { CliDiagnosticsCollector } from './cli-specs.ts'
import {
  ClaudeCliCapabilities,
  LEGACY_CLAUDE_BUILTIN_TOOLS,
  MANAGED_MCP_DISALLOWED_TOOLS,
  MANAGED_MCP_RESOURCE_DISALLOWED_TOOLS,
  classifyClaudePermissionRefusal,
  isClaudeAutoModeRefusal,
  isClaudeBypassRefusal,
  type ClaudeCapabilityTarget,
  type ClaudePermissionRefusalKind,
} from './claude-capabilities.ts'
import { findExecutable, resolveSpawnLaunch, type ResolvedSpawnLaunch } from './env.ts'
import type { ModelInfo, PermissionTier } from './types.ts'

/** Canonical read-only Claude Code tools shared by both CLI and SDK sessions. */
export const CLAUDE_READ_TOOLS: ReadonlySet<string> = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'WebFetch',
  'WebSearch',
  'TodoWrite',
  'NotebookRead',
])

/** All native permission modes accepted by Claude Code CLI & SDK. */
export const CLAUDE_ALL_MODES = [
  'default',
  'acceptEdits',
  'plan',
  'dontAsk',
  'bypassPermissions',
  'auto',
] as const

export type ClaudeModeId = (typeof CLAUDE_ALL_MODES)[number]

export const CLAUDE_ALL_MODE_SET: ReadonlySet<string> = new Set<string>(CLAUDE_ALL_MODES)

export function isClaudePermissionMode(id: string): boolean {
  return CLAUDE_ALL_MODE_SET.has(id) || isNativePermissionMode('claude', id)
}

export const CLAUDE_PERMISSION_TIER_TO_MODE = {
  read: 'plan',
  write: 'acceptEdits',
  full: 'bypassPermissions',
} as const satisfies Record<PermissionTier, ClaudePermissionMode>

export function mapPermissionTierToClaudeMode(tier: PermissionTier | undefined): ClaudePermissionMode {
  if (tier === 'full') return 'bypassPermissions'
  if (tier === 'read') return 'plan'
  return 'acceptEdits'
}

/** Case-aware env key check honoring Windows case-insensitive environment variables. */
export function hasEnvKey(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!env) return false
  if (platform !== 'win32') return Object.prototype.hasOwnProperty.call(env, key)
  const upper = key.toUpperCase()
  return Object.keys(env).some((k) => k.toUpperCase() === upper)
}

/**
 * Suppress Claude Code background auto-updates (`DISABLE_AUTOUPDATER=1`, matching Orca's launch env)
 * unless explicitly overridden by `spec.env` / `profile.env` so headless sessions aren't mutated mid-flight.
 */
export function applyClaudeAutoUpdaterSuppression(
  env: Record<string, string>,
  explicitEnv?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (hasEnvKey(explicitEnv, 'DISABLE_AUTOUPDATER', platform)) {
    return env
  }
  return { ...env, DISABLE_AUTOUPDATER: '1' }
}

/** Default TTL for transient `auto` permission-mode refusals (`auto_mode_model` / `auto_mode_fast_mode`). */
export const DEFAULT_CLAUDE_AUTO_UNSETTLED_TTL_MS = 60_000

/**
 * Per-session Orca permission-mode ladder state shared by both `ClaudeSession` and `ClaudeSdkSession`:
 *  - `bypassDisabled`: session-level latch skipping redundant `bypassPermissions` RPCs after refusal.
 *  - `autoDisabled`: session-level latch when org/user settings disable `auto` mode (`auto_mode_settings`).
 *  - `autoUnsettledUntil`: transient cooldown on `auto_mode_model` / `auto_mode_fast_mode` (reset on model switch or TTL).
 */
export interface ClaudePermissionLadderState {
  bypassDisabled: boolean
  bypassRefusalKind?: ClaudePermissionRefusalKind | undefined
  autoDisabled: boolean
  autoUnsettledUntil?: number | undefined
}

export function createClaudePermissionLadderState(): ClaudePermissionLadderState {
  return {
    bypassDisabled: false,
    autoDisabled: false,
  }
}

/** Clear transient `auto` refusal latch when the active model changes (keeps settings/bypass latches intact). */
export function resetClaudePermissionLadderOnModelChange(state: ClaudePermissionLadderState): void {
  state.autoUnsettledUntil = undefined
}

export function isClaudeAutoModeSkipped(state: ClaudePermissionLadderState, now: number): boolean {
  if (state.autoDisabled) return true
  if (state.autoUnsettledUntil !== undefined) {
    if (now < state.autoUnsettledUntil) return true
    state.autoUnsettledUntil = undefined
  }
  return false
}

export type ClaudePermissionSendResult =
  | { ok: true }
  | { ok: false; transient?: boolean | undefined; error?: string | undefined; errorCode?: string | undefined }

export type ClaudePermissionLadderOutcome =
  | { ok: true; mode: string; downgradedFromBypass?: { refusalKind: ClaudePermissionRefusalKind } | undefined }
  | { ok: false; transient: true }
  | { ok: false; transient: false; error: string; errorCode?: string | undefined; refusalKind: ClaudePermissionRefusalKind }

/**
 * Shared Orca permission-mode ladder (`bypassPermissions` -> `auto` -> `default`) used by both
 * `ClaudeSession` (stream-json) and `ClaudeSdkSession` (SDK).
 */
export async function applyClaudePermissionModeWithLadder(opts: {
  target: string
  state: ClaudePermissionLadderState
  allowLadder?: boolean | undefined
  now?: (() => number) | undefined
  autoUnsettledTtlMs?: number | undefined
  sendMode: (mode: string) => Promise<ClaudePermissionSendResult>
}): Promise<ClaudePermissionLadderOutcome> {
  const nowFn = opts.now ?? (() => Date.now())
  const ttlMs = opts.autoUnsettledTtlMs ?? DEFAULT_CLAUDE_AUTO_UNSETTLED_TTL_MS
  const allowLadder = opts.allowLadder !== false

  const recordAutoRefusal = (error: string, errorCode?: string): ClaudePermissionRefusalKind => {
    const kind = classifyClaudePermissionRefusal(error, errorCode)
    if (kind === 'auto_mode_settings') {
      opts.state.autoDisabled = true
      opts.state.autoUnsettledUntil = undefined
    } else if (kind === 'auto_mode_model' || kind === 'auto_mode_fast_mode' || isClaudeAutoModeRefusal(error, errorCode)) {
      opts.state.autoUnsettledUntil = nowFn() + ttlMs
    }
    return kind
  }

  const runBypassLadder = async (
    refusalKind: ClaudePermissionRefusalKind,
    origError: string,
    origErrorCode?: string,
  ): Promise<ClaudePermissionLadderOutcome> => {
    const steps: string[] = isClaudeAutoModeSkipped(opts.state, nowFn()) ? ['default'] : ['auto', 'default']
    for (const fallback of steps) {
      const fbRes = await opts.sendMode(fallback)
      if (fbRes.ok) {
        if (fallback === 'auto') {
          opts.state.autoDisabled = false
          opts.state.autoUnsettledUntil = undefined
        }
        return { ok: true, mode: fallback, downgradedFromBypass: { refusalKind } }
      }
      if (fbRes.transient) {
        return { ok: false, transient: true }
      }
      if (fallback === 'auto') {
        recordAutoRefusal(fbRes.error ?? '', fbRes.errorCode)
      }
    }
    return {
      ok: false,
      transient: false,
      error: origError,
      ...(origErrorCode ? { errorCode: origErrorCode } : {}),
      refusalKind,
    }
  }

  if (opts.target === 'bypassPermissions' && opts.state.bypassDisabled) {
    const refusalKind = opts.state.bypassRefusalKind ?? 'bypass_disabled'
    const cachedErr = `bypassPermissions previously refused (${refusalKind})`
    if (allowLadder) {
      return runBypassLadder(refusalKind, cachedErr, refusalKind)
    }
    return {
      ok: false,
      transient: false,
      error: cachedErr,
      errorCode: refusalKind,
      refusalKind,
    }
  }

  const primary = await opts.sendMode(opts.target)
  if (primary.ok) {
    if (opts.target === 'bypassPermissions') {
      opts.state.bypassDisabled = false
      opts.state.bypassRefusalKind = undefined
    } else if (opts.target === 'auto') {
      opts.state.autoDisabled = false
      opts.state.autoUnsettledUntil = undefined
    }
    return { ok: true, mode: opts.target }
  }
  if (primary.transient) {
    return { ok: false, transient: true }
  }

  const errMsg = primary.error ?? primary.errorCode ?? 'unknown error'
  const refusalKind = opts.target === 'auto'
    ? recordAutoRefusal(primary.error ?? '', primary.errorCode)
    : classifyClaudePermissionRefusal(primary.error ?? '', primary.errorCode)
  if (refusalKind === 'auto_mode_settings') {
    opts.state.autoDisabled = true
    opts.state.autoUnsettledUntil = undefined
  } else if (refusalKind === 'auto_mode_model' || refusalKind === 'auto_mode_fast_mode') {
    opts.state.autoUnsettledUntil = nowFn() + ttlMs
  }

  if (opts.target === 'bypassPermissions' && isClaudeBypassRefusal(refusalKind)) {
    opts.state.bypassDisabled = true
    opts.state.bypassRefusalKind = refusalKind
    if (allowLadder) {
      return runBypassLadder(refusalKind, errMsg, primary.errorCode)
    }
  }

  return {
    ok: false,
    transient: false,
    error: errMsg,
    ...(primary.errorCode ? { errorCode: primary.errorCode } : {}),
    refusalKind,
  }
}

/**
 * Terminate a local child process cleanly with `SIGTERM`, arming an unref'd `SIGKILL` escalation timer
 * (default 2s, cleared immediately on exit/close) so hung local helper processes never linger on timeout/abort.
 */
export function terminateLocalChildWithKillEscalation(
  child: ChildProcess | undefined,
  opts?: { endStdin?: boolean | undefined; graceMs?: number | undefined },
): void {
  if (!child) return
  if (opts?.endStdin) {
    try { child.stdin?.end() } catch { /* already closed */ }
  }
  if (child.exitCode !== null || child.signalCode !== null) return
  try { child.kill('SIGTERM') } catch { /* already gone */ }
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }
  }, opts?.graceMs ?? 2_000)
  killTimer.unref?.()
  const clearKillTimer = (): void => { clearTimeout(killTimer) }
  child.once('exit', clearKillTimer)
  child.once('close', clearKillTimer)
}

/** Reasoning effort levels accepted by Claude Code (`--effort` / `apply_flag_settings`). */
export const CLAUDE_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']
export const CLAUDE_STANDARD_FALLBACK_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'max']

/** Static fallback model catalog when live CLI/SDK discovery is unavailable. */
export const CLAUDE_STATIC_MODELS: readonly ModelInfo[] = ['default', 'opus', 'sonnet', 'haiku'].map((id) => ({
  id,
  name: id === 'default' ? 'CLI default' : id[0]!.toUpperCase() + id.slice(1),
  efforts: id === 'default' || id === 'opus' ? [...CLAUDE_EFFORTS] : [...CLAUDE_STANDARD_FALLBACK_EFFORTS],
}))

/** Raw model descriptor shape returned by CLI `list_models` / `initialize` and SDK `supportedModels()`. */
export interface ClaudeRawModelEntry {
  value?: unknown
  resolvedModel?: unknown
  displayName?: unknown
  description?: unknown
  supportedEffortLevels?: unknown
  supportsEffort?: unknown
  disabled?: unknown
}

/**
 * Single canonical mapper converting Claude CLI/SDK model descriptors into AnywhereAI `ModelInfo[]`.
 * Filters `disabled: true`, preserves aliases mapped to the same concrete `resolvedModel` with clear
 * disambiguating labels, and attaches supported reasoning effort levels.
 */
export function mapClaudeModelEntries(raw: readonly ClaudeRawModelEntry[]): ModelInfo[] {
  const out: ModelInfo[] = []
  const seen = new Set<string>()
  const byResolved = new Map<string, string>()
  for (const m of raw) {
    if (m.disabled === true) continue
    const id = typeof m.value === 'string' ? m.value : undefined
    if (!id || seen.has(id)) continue
    seen.add(id)
    const resolved = typeof m.resolvedModel === 'string' && m.resolvedModel ? m.resolvedModel : undefined
    const label = typeof m.displayName === 'string' && m.displayName ? m.displayName : id
    const duplicated = resolved !== undefined && id !== 'default' && byResolved.has(resolved)
    if (resolved && id !== 'default' && !byResolved.has(resolved)) byResolved.set(resolved, label)
    const base = duplicated ? `${label} (${id})` : label
    const name = resolved && resolved !== id && !base.toLowerCase().includes(resolved.toLowerCase())
      ? `${base} · ${resolved}`
      : base
    const efforts = m.supportsEffort === false
      ? undefined
      : Array.isArray(m.supportedEffortLevels)
        ? m.supportedEffortLevels.filter((x): x is string => typeof x === 'string')
        : undefined
    out.push({
      id,
      name,
      ...(efforts && efforts.length > 0 ? { efforts } : {}),
      ...(id === 'default' ? { default: true } : {}),
    })
  }
  return out
}

/** Extract error code from SDK Error objects or stream-json control response payloads. */
export function extractControlErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined
  const rec = err as Record<string, unknown>
  if (typeof rec['errorCode'] === 'string') return rec['errorCode']
  if (typeof rec['error_code'] === 'string') return rec['error_code']
  if (typeof rec['code'] === 'string') return rec['code']
  const cause = rec['cause']
  if (cause && typeof cause === 'object') {
    const c = cause as Record<string, unknown>
    if (typeof c['errorCode'] === 'string') return c['errorCode']
    if (typeof c['error_code'] === 'string') return c['error_code']
    if (typeof c['code'] === 'string') return c['code']
  }
  return undefined
}

/**
 * Shared transient control-request error detector for both `ClaudeSession` and `ClaudeSdkSession`.
 * Returns `true` for timeouts, closed sessions, and aborted requests so transient glitches never
 * permanently latch features as unsupported or emit misleading "Claude Code refused..." notices.
 */
export function isTransientControlError(err: unknown): boolean {
  const code = extractControlErrorCode(err)?.trim().toLowerCase()
  if (code === 'timeout' || code === 'closed' || code === 'aborted') return true
  const msg = err instanceof Error
    ? err.message
    : (err && typeof err === 'object' && typeof (err as Record<string, unknown>)['error'] === 'string')
      ? String((err as Record<string, unknown>)['error'])
      : String(err ?? '')
  return /\b(?:timed?\s*out|timeout|closed|aborted|session\s+(?:is\s+)?closed|stream\s+ended)\b/i.test(msg)
}

/** True when a control error message/code explicitly indicates the CLI does not support the control subtype. */
export function isUnsupportedControlError(err: unknown): boolean {
  const code = extractControlErrorCode(err)?.trim().toLowerCase()
  if (code === 'unsupported' || code === 'unknown_subtype' || code === 'unimplemented' || code === 'method_not_found' || code === 'unsupported_request') {
    return true
  }
  const msg = err instanceof Error
    ? err.message
    : (err && typeof err === 'object' && typeof (err as Record<string, unknown>)['error'] === 'string')
      ? String((err as Record<string, unknown>)['error'])
      : String(err ?? '')
  // Exclude model-specific or value-specific rejections (e.g. "Effort level 'xhigh' is not supported for this model")
  // so they never globally latch `flagSettingsUnsupported` for the binary.
  if (/\b(?:for\s+(?:this|the)\s+model|effort\s+level\b.*\bnot\s+supported|model\b.*\bnot\s+supported)\b/i.test(msg)) {
    return false
  }
  return /unknown.*(?:subtype|control|method|command)|(?:subtype|control|method|request|apply_flag_settings)\b.*(?:not supported|unsupported|not implemented)|not implemented|invalid.*subtype/i.test(msg)
}

export function isUnsafeBatchLaunchError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /batch file that cannot be started safely/i.test(msg)
}

export function createTempDisableHooksSettingsFile(): string | undefined {
  const p = join(tmpdir(), `aa-claude-settings-${randomUUID().slice(0, 12)}.json`)
  try {
    writeFileSync(p, '{"disableAllHooks":true}', { mode: 0o600, flag: 'wx' })
    return p
  } catch {
    return undefined
  }
}

export function unlinkQuiet(path: string | undefined): void {
  if (!path) return
  try { unlinkSync(path) } catch { /* best-effort cleanup */ }
}

function readEffectivePath(env?: Readonly<Record<string, string | undefined>>): string | undefined {
  if (!env) return undefined
  if (process.platform === 'win32') {
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === 'PATH' && typeof v === 'string') return v
    }
  }
  return env['PATH'] ?? env['Path']
}

/**
 * Resolve spawn launch while honoring `effectiveEnv.PATH` / `Path` for Windows `.cmd` shim unwrapping.
 */
export function resolveLaunchWithEffectivePath(
  command: string,
  args: readonly string[],
  effectiveEnv?: Readonly<Record<string, string | undefined>>,
  customResolver?: typeof resolveSpawnLaunch,
): ResolvedSpawnLaunch {
  const effectivePath = readEffectivePath(effectiveEnv)
  const resolver = customResolver ?? resolveSpawnLaunch
  return resolver(command, args, {
    find: (name: string) => findExecutable(name, effectivePath),
  })
}

/**
 * Wait for child `'close'` (so stdout/stderr pipes fully drain before callers inspect output or call
 * `caps.observeExit`), with a bounded post-`'exit'` safety timer in case an inherited grandchild
 * holds stdio pipes open.
 */
export function onChildClosedAfterExit(
  child: ChildProcess,
  onClosed: (code: number | null, signal: NodeJS.Signals | null) => void,
  postExitGraceMs = 1_500,
): () => void {
  let settled = false
  let exitCode: number | null = null
  let exitSignal: NodeJS.Signals | null = null
  let postExitTimer: NodeJS.Timeout | undefined

  const cleanup = (): void => {
    if (postExitTimer !== undefined) {
      clearTimeout(postExitTimer)
      postExitTimer = undefined
    }
    child.removeListener('exit', onExit)
    child.removeListener('close', onClose)
  }

  const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (settled) return
    settled = true
    cleanup()
    onClosed(code, signal)
  }

  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    exitCode = code
    exitSignal = signal
    if (settled || postExitTimer !== undefined) return
    postExitTimer = setTimeout(() => {
      postExitTimer = undefined
      try { child.stdout?.destroy() } catch { /* ignore */ }
      try { child.stderr?.destroy() } catch { /* ignore */ }
      settle(exitCode, exitSignal)
    }, postExitGraceMs)
    postExitTimer.unref?.()
  }

  const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    settle(code ?? exitCode, signal ?? exitSignal)
  }

  child.once('exit', onExit)
  child.once('close', onClose)
  return cleanup
}

/**
 * Filter optional profile `extraArgs` against reactively refused CLI flags so startup retry drops
 * a refused optional flag (and its immediate non-flag argument when not `--flag=val`) instead of
 * failing with `E_RETRY_UNCHANGED`.
 */
export function filterRefusedOptionalArgs(
  extraArgs: readonly string[] | undefined,
  isFlagRefused: (flag: string) => boolean,
): { args: string[]; dropped: string[] } {
  if (!extraArgs || extraArgs.length === 0) return { args: [], dropped: [] }
  const out: string[] = []
  const dropped: string[] = []
  for (let i = 0; i < extraArgs.length; i++) {
    const raw = extraArgs[i]!
    if (raw.startsWith('--')) {
      const eq = raw.indexOf('=')
      const flagName = (eq >= 0 ? raw.slice(0, eq) : raw).toLowerCase()
      if (isFlagRefused(flagName)) {
        dropped.push(flagName)
        // If `--flag value` (no `=` and next token is not another flag), skip its value token too.
        if (eq < 0 && i + 1 < extraArgs.length && !extraArgs[i + 1]!.startsWith('-')) {
          i++
        }
        continue
      }
    }
    out.push(raw)
  }
  return { args: out, dropped }
}

// ── Orca-aligned one-shot flag builder & compat retry loop (shared by catalog probe, cold side-ask, suggestTitle) ──

export interface ClaudeOneShotCompatState {
  useStrictMcp: boolean
  useNoSessionPersistence: boolean
  useSettings: boolean
  useDontAskAndTools: boolean
  useDisallowedTools: boolean
  settingsFilePath?: string | undefined
  triedTempSettings: boolean
  omitWildcardDisallowed: boolean
  passPromptViaStdin: boolean
}

export interface BuildClaudeOneShotArgsOptions {
  prefixArgs?: readonly string[] | undefined
  mode: 'stream-json' | 'print'
  compat: ClaudeOneShotCompatState
  permissionMode?: string | undefined
  resume?: string | undefined
  prompt?: string | undefined
  includeStrictMcpControl?: boolean | undefined
  includeSettingsControl?: boolean | undefined
}

/**
 * Assemble one-shot / background Claude CLI argv honoring multi-version compatibility flags
 * (mirrors Orca's background-run isolation: `--strict-mcp-config` vs `--disallowedTools`,
 * `--permission-mode dontAsk` + `--tools ""` vs legacy `--disallowedTools`, `--no-session-persistence`,
 * and `--settings '{"disableAllHooks":true}'`).
 */
export function buildClaudeOneShotArgs(opts: BuildClaudeOneShotArgsOptions): string[] {
  const { compat } = opts
  const args: string[] = [...(opts.prefixArgs ?? []), '--print']
  const managedDisallowed = compat.omitWildcardDisallowed
    ? MANAGED_MCP_RESOURCE_DISALLOWED_TOOLS
    : MANAGED_MCP_DISALLOWED_TOOLS

  const prefixHasSettingsFlag = (opts.prefixArgs ?? []).some((a) => a === '--settings' || a.startsWith('--settings='))
  if (opts.mode === 'stream-json') {
    args.push(
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
    )
    if (opts.resume) {
      args.push('--resume', opts.resume)
    }
    args.push(
      '--permission-mode', opts.permissionMode ?? 'plan',
      '--permission-prompt-tool', 'stdio',
    )
    if (opts.includeSettingsControl !== false && compat.useSettings && !prefixHasSettingsFlag) {
      args.push('--settings', compat.settingsFilePath ?? '{"disableAllHooks":true}')
    }
    if (opts.includeStrictMcpControl !== false) {
      if (compat.useStrictMcp) {
        args.push('--strict-mcp-config')
      } else if (compat.useDisallowedTools) {
        args.push('--disallowedTools', managedDisallowed.join(','))
      }
    }
    if (compat.useNoSessionPersistence) {
      args.push('--no-session-persistence')
    }
    return args
  }

  // One-shot `--print` prompt mode (e.g. suggestTitle)
  if (compat.useNoSessionPersistence) {
    args.push('--no-session-persistence')
  }
  if (opts.includeSettingsControl !== false && compat.useSettings && !prefixHasSettingsFlag) {
    args.push('--settings', compat.settingsFilePath ?? '{"disableAllHooks":true}')
  }
  if (opts.includeStrictMcpControl !== false && compat.useStrictMcp) {
    args.push('--strict-mcp-config')
  }
  if (compat.useDontAskAndTools) {
    args.push('--tools', '')
    if (opts.includeStrictMcpControl !== false && !compat.useStrictMcp && compat.useDisallowedTools) {
      args.push('--disallowedTools', managedDisallowed.join(','))
    }
    args.push('--permission-mode', 'dontAsk')
  } else {
    if (compat.useDisallowedTools) {
      const denied = opts.includeStrictMcpControl === false || compat.useStrictMcp
        ? [...LEGACY_CLAUDE_BUILTIN_TOOLS]
        : [...new Set([...LEGACY_CLAUDE_BUILTIN_TOOLS, ...managedDisallowed])]
      args.push('--disallowedTools', denied.join(','))
    }
    args.push('--permission-mode', 'default')
  }
  if (opts.prompt !== undefined && !compat.passPromptViaStdin) {
    args.push(opts.prompt)
  }
  return args
}

export interface OneShotAttemptOutcome<T> {
  readonly done: boolean
  readonly value?: T | undefined
  readonly stderr?: string | undefined
  readonly stdout?: string | undefined
  readonly exitCode?: number | null | undefined
  readonly launchFailed?: boolean | undefined
  readonly unsafeBatch?: boolean | undefined
}

export interface RunClaudeOneShotCompatOptions<T> {
  caps: ClaudeCliCapabilities
  binKey: string | undefined
  capTarget: ClaudeCapabilityTarget
  hostKey: string
  configDir?: string | undefined
  isRemote?: boolean | undefined
  checkDontAskAndTools?: boolean | undefined
  includeSettings?: boolean | undefined
  includeStrictMcp?: boolean | undefined
  allowStdinPromptFallback?: boolean | undefined
  probeBudgetMs?: number | undefined
  maxAttempts?: number | undefined
  signal?: AbortSignal | undefined
  diagnostics?: CliDiagnosticsCollector | undefined
  fallbackValue: T
  attempt: (compat: ClaudeOneShotCompatState, attemptIndex: number) => Promise<OneShotAttemptOutcome<T>>
}

/**
 * Unified Orca-aligned compatibility retry runner for one-shot Claude CLI invocations
 * (`probeClaudeCatalog`, `runColdClaudeSideQuestion`, `runClaudeSuggestTitle`).
 * Handles proactive feature checks, Windows `.cmd` `CMD_SAFE` temp-settings / wildcard / stdin fallback,
 * enterprise `managed-mcp.json` refusal, `dontAsk`/`--tools` legacy step-down, and unknown-flag learning.
 */
export async function runClaudeOneShotWithCompatRetry<T>(
  opts: RunClaudeOneShotCompatOptions<T>,
): Promise<T> {
  if (opts.signal?.aborted) return opts.fallbackValue
  const budgetMs = opts.probeBudgetMs ?? 500
  const capTarget: ClaudeCapabilityTarget = {
    ...opts.capTarget,
    ...(opts.signal ? { signal: opts.signal } : {}),
  }

  const [noPersistSupport, dontAskSupport] = await Promise.all([
    opts.caps.checkFeature('noSessionPersistence', capTarget, budgetMs),
    opts.checkDontAskAndTools
      ? opts.caps.checkFeature('dontAskAndTools', capTarget, budgetMs)
      : Promise.resolve<'supported'>('supported'),
  ])
  if (opts.signal?.aborted) return opts.fallbackValue

  const state: ClaudeOneShotCompatState = {
    useStrictMcp: opts.includeStrictMcp !== false
      && !opts.caps.isEnterpriseManagedMcpRefused(opts.hostKey, { checkLocalFile: !opts.isRemote })
      && !opts.caps.isFlagRefused(opts.binKey, '--strict-mcp-config', opts.configDir, opts.hostKey),
    useNoSessionPersistence: noPersistSupport === 'supported',
    useSettings: opts.includeSettings !== false
      && !opts.caps.isFlagRefused(opts.binKey, '--settings', opts.configDir, opts.hostKey),
    useDontAskAndTools: opts.checkDontAskAndTools ? dontAskSupport !== 'unsupported' : false,
    useDisallowedTools: !opts.caps.isFlagRefused(opts.binKey, '--disallowedTools', opts.configDir, opts.hostKey),
    triedTempSettings: false,
    omitWildcardDisallowed: false,
    passPromptViaStdin: false,
  }

  const maxAttempts = opts.maxAttempts ?? 6
  let lastValue: T = opts.fallbackValue

  try {
    for (let attemptIdx = 0; attemptIdx < maxAttempts; attemptIdx++) {
      if (opts.signal?.aborted) return opts.fallbackValue
      const res = await opts.attempt({ ...state }, attemptIdx)
      if (res.value !== undefined) lastValue = res.value
      if (res.done) return lastValue

      if (res.launchFailed && res.unsafeBatch) {
        let changed = false
        if (state.useSettings) {
          if (!state.triedTempSettings) {
            state.triedTempSettings = true
            state.settingsFilePath = createTempDisableHooksSettingsFile()
            if (!state.settingsFilePath) state.useSettings = false
          } else {
            state.useSettings = false
          }
          changed = true
        }
        if (opts.includeStrictMcp !== false && !state.useStrictMcp && !state.omitWildcardDisallowed) {
          state.omitWildcardDisallowed = true
          changed = true
        }
        if (opts.allowStdinPromptFallback && !state.passPromptViaStdin) {
          state.passPromptViaStdin = true
          changed = true
        }
        if (changed) {
          opts.diagnostics?.record('claude_oneshot_cmd_safe_retry', 'info', 'Adjusted Claude one-shot launch flags for Windows batch safety')
          continue
        }
        return lastValue
      }

      const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim()
      if (res.exitCode === 0 || !combined) return lastValue

      const obs = opts.caps.observeExit(combined, {
        binKey: opts.binKey,
        configDir: opts.configDir,
        hostKey: opts.hostKey,
      })
      let stepped = false
      if ((obs.enterpriseManagedMcp || obs.unknownFlag === '--strict-mcp-config') && state.useStrictMcp) {
        state.useStrictMcp = false
        stepped = true
        opts.diagnostics?.record('claude_oneshot_strict_mcp_stepdown', 'info', 'Claude one-shot stepped down from --strict-mcp-config')
      }
      if ((obs.dontAskInvalid || obs.unknownFlag === '--tools') && state.useDontAskAndTools) {
        state.useDontAskAndTools = false
        stepped = true
        opts.diagnostics?.record('claude_oneshot_dontask_stepdown', 'info', 'Claude one-shot stepped down from --tools / dontAsk to legacy --disallowedTools')
      }
      if (obs.unknownFlag === '--no-session-persistence' && state.useNoSessionPersistence) {
        state.useNoSessionPersistence = false
        stepped = true
        opts.diagnostics?.record('claude_oneshot_nopersist_stepdown', 'info', 'Claude one-shot stepped down from --no-session-persistence')
      }
      if (obs.unknownFlag === '--settings' && state.useSettings) {
        state.useSettings = false
        stepped = true
        opts.diagnostics?.record('claude_oneshot_settings_stepdown', 'info', 'Claude one-shot stepped down from --settings')
      }
      if (obs.unknownFlag === '--disallowedtools' && state.useDisallowedTools) {
        state.useDisallowedTools = false
        stepped = true
        opts.diagnostics?.record('claude_oneshot_disallowed_stepdown', 'info', 'Claude one-shot stepped down from --disallowedTools')
      }
      if (stepped) continue
      return lastValue
    }
    return lastValue
  } finally {
    unlinkQuiet(state.settingsFilePath)
  }
}
