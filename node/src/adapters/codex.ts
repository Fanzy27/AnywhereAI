/**
 * Codex approval-capable adapter via `codex app-server --listen stdio://` (JSON-RPC, one process multiplexing threads).
 * Server-initiated approval requests (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
 * `execCommandApproval`, `patchApproval`) become protocol `app_request`s with the runtime's real `availableDecisions`,
 * and the answer is returned as the JSON-RPC response `{decision}`.
 *
 * Ported (TypeScript) from DS-Bot ds-bot/src/host/local-agents/codex.js — Apache-2.0, Copyright DS-Bot contributors;
 * see NOTICE. Changes: protocol draft events with `source`, per-session platform id, decision mapping to
 * allow_once / allow_always / deny, `thread/list` for discovery, typed. The DS-Bot MCP bridge parts are dropped.
 */
import { createHash, randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { boundText, canonicalizeToolStart, classifyFailure, classifyUpstreamMediaError, cleanSessionTitle, DEFAULT_TOOL_OUTPUT_MAX_BYTES, deriveDiffs, formatAttachmentMediaError, ProtocolError, tierForNativeMode, type AgentCapabilities, type AgentModeDecl, type CliDiagnostic, type CliProbeStatus, type CommandScope, type InputOrigin, type SessionEventDraft, type SlashCommandDecl } from '@anywhereai/protocol'
import { findExecutable } from './env.ts'
import { CliDiagnosticsCollector, STRUCTURED_CLI_SPECS, UNKNOWN_CLI_FLAG_RE } from './cli-specs.ts'
import { computeCatalogInputStamp, evaluateCliVersionCompat, hasReachedCliVersion, makeCliTooOldError, parseCodexCliVersion, probeCliVersion, probeRemoteCliVersion, sanitizeEngineVersion, statExecutableFingerprint } from './cli-version.ts'
import { compileVersionPattern, loadAgentProfilesFile, mergeAgentCapabilities, resolveStructuredMinimumPolicy, resolveStructuredProfile, type AgentProfileConfig, type ResolvedStructuredProfile } from './agent-profiles.ts'
import { probeStructuredProfileAuth } from './acp-dialects.ts'
import { DraftEmitter } from './emitter.ts'
import { clampChars } from '../link/sanitize.ts'
import { CodexStreamProjection, extractCodexItemText } from './codex-stream.ts'
import { JsonRpcFrameSizeError, type JsonRpcPeer } from './jsonrpc.ts'
import { CodexSharedServerPool, codexSpecKey, codexUnclaimedRequestRefusal, computeSpecBinaryFingerprintInfo, type CodexServerSpec, type PooledCodexServer } from './codex-pool.ts'
import type { ProviderOwnershipJournal } from '../runtime/ownership-journal.ts'
import type { AgentAdapter, AgentAdapterMetadata, OpenOptions, AnswerInput, AdapterSession, DetectResult, ModelInfo, LaunchSpec, LiveCapabilitySnapshot, EngineSessionMeta, SideAskOptions, SideAskResult, CatalogInfo, SubagentListOutcome, RemoteSpawnTransport, LocalAttachment, CommandListResult, ConfigureSessionOptions, ExecuteCommandOptions, ExecuteCommandResult, ForkOptions, CliCompatibilityInfo, PermissionTier } from './types.ts'
import { evaluateBotToolPermission, extractNonMcpNativeTools, isBotRuntimeReadOnlyLocked, isHeadlessBotRuntime, resolveBotWorkingDir, type ResolvedBotRuntime } from '../bot-executor-isolation.ts'
import { stripLocalAttachments } from '../attachments.ts'

/** Minimum supported OpenAI Codex CLI version floor (single source of truth in `cli-specs.ts`). Unknown versions fail open on launch. */
export const CODEX_MINIMUM_VERSION = STRUCTURED_CLI_SPECS.codex.minimumVersions?.[0] ?? '0.136.0'
const CODEX_INSTALL_HINT = STRUCTURED_CLI_SPECS.codex.installHint
const THREAD_MCP_FLOOR = STRUCTURED_CLI_SPECS.codex.featureFloors.threadMcpConfig ?? '0.100.0'

function errorMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message
  if (err !== null && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
    return String((err as { message: string }).message)
  }
  return String(err)
}

/**
 * True when an RPC error indicates the Codex app-server build does not implement `method`:
 * JSON-RPC `-32601`, `"method not found"` / `"unknown method"`, or Rust serde's
 * `-32600` / `-32602` `"unknown variant"` matching `method` (without misclassifying enum param errors).
 */
export function isCodexMethodUnavailable(err: unknown, method?: string): boolean {
  if (err === null || err === undefined) return false
  const code = (err as { code?: unknown }).code
  const msg = errorMessageOf(err)
  if (code === -32601 || /\bmethod not found\b|\bunknown method\b/i.test(msg)) return true
  if ((code === -32600 || code === -32602) && /unknown variant/i.test(msg)) {
    if (!method) return true
    const variantMatch = /unknown variant\s+[`'"]([^`'"]+)[`'"]/i.exec(msg)
    if (variantMatch?.[1]) return variantMatch[1] === method
    return msg.includes(method)
  }
  return false
}

/** True when an RPC error indicates invalid/unsupported request parameters (`-32602` or `-32600` schema mismatch). */
export function isCodexInvalidParams(err: unknown): boolean {
  if (err === null || err === undefined) return false
  const code = (err as { code?: unknown }).code
  if (code === -32602 || code === -32600) return true
  const msg = errorMessageOf(err)
  return /\binvalid params?\b|\bunknown field\b|\bmissing field\b|\bdeserialize\b/i.test(msg)
}

export interface CodexRpcParamTier {
  readonly label: string
  readonly params: Record<string, unknown>
  /** Optional guard: skip this tier if the previous failure doesn't match. */
  readonly when?: ((prevErr: unknown, prevTier: CodexRpcParamTier) => boolean) | undefined
}

export interface CodexRpcFallbackEvent {
  readonly method: string
  readonly fromLabel: string
  readonly toLabel: string
  readonly tierIndex: number
  readonly error: unknown
}

export interface CodexRpcFallbackOptions {
  readonly timeout?: number | undefined
  readonly signal?: AbortSignal | undefined
  readonly isFallbackError?: ((err: unknown, tier: CodexRpcParamTier, nextTier: CodexRpcParamTier) => boolean) | undefined
  readonly onFallback?: ((ev: CodexRpcFallbackEvent) => void) | undefined
}

export interface CodexRpcFallbackResult<T = unknown> {
  readonly result: T
  readonly tierIndex: number
  readonly tierLabel: string
  readonly fellBack: boolean
}

/**
 * Declarative multi-version RPC parameter fallback helper (Orca `Hir`/`Uge` + `-32602` pattern).
 * Evaluates declared parameter tiers in order, only steps down when `isFallbackError` matches,
 * and invokes `onFallback` on every downgrade so zero RPC degradations are silent.
 */
export async function callCodexWithParamFallback<T = unknown>(
  rpc: JsonRpcPeer,
  method: string,
  tiers: readonly CodexRpcParamTier[],
  opts: CodexRpcFallbackOptions = {},
): Promise<CodexRpcFallbackResult<T>> {
  if (tiers.length === 0) {
    throw new Error(`callCodexWithParamFallback(${method}): at least one parameter tier is required`)
  }
  const matchFallback = opts.isFallbackError ?? ((err) => isCodexInvalidParams(err))
  const reqOpts: { timeout?: number; signal?: AbortSignal } = {}
  if (opts.timeout !== undefined) reqOpts.timeout = opts.timeout
  if (opts.signal !== undefined) reqOpts.signal = opts.signal

  let lastErr: unknown
  let prevTier: CodexRpcParamTier | undefined
  let attempts = 0

  for (let i = 0; i < tiers.length; i++) {
    const tier = tiers[i]!
    if (prevTier !== undefined && tier.when && !tier.when(lastErr, prevTier)) {
      continue
    }
    if (prevTier !== undefined) {
      opts.onFallback?.({
        method,
        fromLabel: prevTier.label,
        toLabel: tier.label,
        tierIndex: i,
        error: lastErr,
      })
    }
    try {
      const result = (await rpc.request(method, tier.params, reqOpts)) as T
      return {
        result,
        tierIndex: i,
        tierLabel: tier.label,
        fellBack: attempts > 0,
      }
    } catch (err) {
      lastErr = err
      prevTier = tier
      attempts += 1
      let canStepDown = false
      for (let j = i + 1; j < tiers.length; j++) {
        const cand = tiers[j]!
        if (cand.when && !cand.when(err, tier)) continue
        if (matchFallback(err, tier, cand)) {
          canStepDown = true
        }
        break
      }
      if (!canStepDown) throw err
    }
  }
  throw lastErr
}

const CODEX_INVALID_MODEL_RE =
  /\b(?:invalid|unknown|unsupported)\s+model\b|\bmodel\b[^.\n]{0,80}\b(?:not found|does not exist|unsupported|unavailable|invalid)\b/i
const CODEX_INVALID_EFFORT_RE =
  /\b(?:invalid|unknown|unsupported)\s+(?:reasoning[\s_-]*)?effort\b|\b(?:reasoning[\s_-]*)?effort\b[^.\n]{0,80}\b(?:not found|unsupported|invalid)\b/i

function classifyCodexSettingsError(err: unknown): ProtocolError | undefined {
  if (err instanceof ProtocolError) return err
  const msg = unwrapCodexApiErrorMessage(errorMessageOf(err))
  if (CODEX_INVALID_MODEL_RE.test(msg)) {
    return new ProtocolError('E_MODEL_UNSUPPORTED', msg)
  }
  if (CODEX_INVALID_EFFORT_RE.test(msg)) {
    return new ProtocolError('E_EFFORT_UNSUPPORTED', msg)
  }
  return undefined
}

const CODEX_NON_COMPAT_STARTUP_ERR_RE =
  /\b(?:unauthenticated|unauthorized|authentication|auth(?:entication)?\s+(?:required|failed|error)|not\s+logged\s+in|sign\s+in|login\s+required|invalid\s+api\s+key|401\b|403\b|SSH\s+connection|econnrefused|econnreset|etimedout|enotfound|ehostunreach|enetunreach|eai_again|socket\s+hang\s+up|tls\s+handshake|network\s+error|timed?\s*out|disposed|codex\s+host\s+closed|could\s+not\s+start|permission\s+denied|eacces|eperm)\b|exit\s+255|\(255\)/i

const CODEX_COMPAT_STARTUP_ERR_RE =
  /\b(?:unrecognized|invalid|unknown)\s+(?:subcommand|command|method|variant|field|config|feature|option|flag|argument)\b|\binvalid\s+params?\b|\bmethod\s+not\s+found\b|\bdeserialize\b|\bapp-server\b/i

/**
 * True ONLY when a startup error on a below-floor Codex CLI looks like a CLI flag/subcommand/protocol
 * incompatibility (never SSH exit 255, auth failure, timeout, network error, or missing binary).
 */
export function isCodexCliCompatStartupError(err: unknown): boolean {
  if (err === null || err === undefined) return false
  if (err instanceof Error && err.name === 'CodexAppServerUnsupportedError') return true
  const code = (err as { code?: unknown }).code
  if (code === 'NOT_FOUND' || code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'TIMEOUT') {
    return false
  }
  const msg = errorMessageOf(err)
  if (CODEX_NON_COMPAT_STARTUP_ERR_RE.test(msg)) return false
  if (code === -32601 || code === -32600 || code === -32602) return true
  if (UNKNOWN_CLI_FLAG_RE.test(msg) || CODEX_COMPAT_STARTUP_ERR_RE.test(msg)) return true
  const exitMatch = /\bcodex exited \((\d+)\)/i.exec(msg)
  if (exitMatch?.[1]) {
    const exitCode = Number.parseInt(exitMatch[1], 10)
    if (exitCode >= 1 && exitCode < 126) return true
  }
  return false
}

function extractLeadingRunnerArgs(args: readonly string[] | undefined): string[] | undefined {
  if (!args || args.length === 0) return undefined
  const out: string[] = []
  for (const arg of args) {
    if (arg.startsWith('-')) break
    out.push(arg)
  }
  return out.length > 0 ? out : undefined
}

const EMPTY_ROLLOUT_RE = /\brollout at .+ is empty\b/i
const EMPTY_ROLLOUT_RETRY_DELAYS_MS = [50, 200] as const

async function setThreadNameWithRetry(rpc: JsonRpcPeer, threadId: string, name: string): Promise<void> {
  for (const delay of EMPTY_ROLLOUT_RETRY_DELAYS_MS) {
    try {
      await rpc.request('thread/name/set', { threadId, name }, { timeout: 10_000 })
      return
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!EMPTY_ROLLOUT_RE.test(msg)) throw err
      await new Promise((r) => setTimeout(r, delay))
    }
  }
  await rpc.request('thread/name/set', { threadId, name }, { timeout: 10_000 })
}

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

function clampCodexEffort(
  effort: string | undefined,
  supportedEfforts: readonly string[] | undefined,
  defaultEffort?: string,
): string | undefined {
  if (!effort) return undefined
  if (!supportedEfforts || supportedEfforts.length === 0) return effort
  if (supportedEfforts.includes(effort)) return effort
  const reqIdx = EFFORT_ORDER.indexOf(effort as (typeof EFFORT_ORDER)[number])
  if (reqIdx >= 0) {
    // Prefer clamping downward to the highest supported effort below requested rank.
    for (let i = reqIdx - 1; i >= 0; i--) {
      const cand = EFFORT_ORDER[i]!
      if (supportedEfforts.includes(cand)) return cand
    }
    // Otherwise clamp upward to the lowest supported effort above requested rank.
    for (let i = reqIdx + 1; i < EFFORT_ORDER.length; i++) {
      const cand = EFFORT_ORDER[i]!
      if (supportedEfforts.includes(cand)) return cand
    }
  }
  if (defaultEffort && supportedEfforts.includes(defaultEffort)) return defaultEffort
  return supportedEfforts[0]
}

const SCALAR_APPROVAL_DECISIONS = new Set([
  'accept',
  'acceptForSession',
  'decline',
  'cancel',
  'approved',
  'approved_for_session',
  'denied',
  'abort',
])

function isCodexMcpToolApproval(params: Record<string, unknown> | undefined): boolean {
  if (!params) return false
  const meta = recOf(params._meta)
  if (meta?.['codex_approval_kind'] !== 'mcp_tool_call') return false
  if (params.mode !== undefined && params.mode !== 'form') return false
  if (typeof params.url === 'string') return false
  const schema = params.requestedSchema
  if (schema === undefined || schema === null) return true
  const schemaRec = recOf(schema)
  if (schemaRec?.type !== 'object') return false
  if (schemaRec.properties === undefined || schemaRec.properties === null) return true
  const props = recOf(schemaRec.properties)
  return props !== undefined && Object.keys(props).length === 0
}

function stripTextElementsFromInput(input: readonly Record<string, unknown>[]): Array<Record<string, unknown>> {
  return input.map((part) => {
    if (part.type === 'text' && 'text_elements' in part) {
      const { text_elements: _ignored, ...rest } = part
      return rest
    }
    return part
  })
}

function isCodexBotReadOnlyLocked(rt: ResolvedBotRuntime | undefined): boolean {
  return isBotRuntimeReadOnlyLocked(rt)
}

function clampCodexBotSandbox(
  requested: CodexPermissionModeId,
  rt: ResolvedBotRuntime | undefined,
): CodexPermissionModeId {
  if (!rt) return requested
  if (isBotRuntimeReadOnlyLocked(rt) || rt.permissionMode === 'read') return 'read-only'
  const rank: Record<CodexPermissionModeId, number> = {
    'read-only': 0,
    'workspace-write': 1,
    'danger-full-access': 2,
  }
  const tierCeiling: CodexPermissionModeId = SANDBOX[rt.permissionMode ?? 'full']
  const policyCeiling: CodexPermissionModeId = rt.nativeToolPolicy === 'project_scoped' ? 'workspace-write' : 'danger-full-access'
  let eff = rank[requested] <= rank[tierCeiling] ? requested : tierCeiling
  if (rank[eff] > rank[policyCeiling]) eff = policyCeiling
  return eff
}

function unwrapCodexApiErrorMessage(raw: string): string {
  const trimmed = raw.trimStart()
  if (!trimmed.startsWith('{')) return raw
  try {
    const parsed = JSON.parse(trimmed) as unknown
    const msg = recOf(recOf(parsed)?.error)?.message
    if (typeof msg === 'string' && msg.trim() !== '') return msg
  } catch { /* not JSON */ }
  return raw
}

const CLI_TOO_OLD_MODEL_RE = /(?:The )?['"`]([\w.:/-]{1,128})['"`]\s+model requires a newer version of Codex\b|model requires a newer version of Codex\b/i

function parseCodexErrorInfo(errObj: Record<string, unknown> | undefined): { kind: string; httpStatusCode?: number } | undefined {
  if (!errObj) return undefined
  const info = errObj.codexErrorInfo
  if (typeof info === 'string' && info.trim() !== '') return { kind: info.trim() }
  const infoRec = recOf(info)
  if (!infoRec) return undefined
  const first = Object.entries(infoRec)[0]
  if (!first) return undefined
  const [kind, val] = first
  const valRec = recOf(val)
  const status = typeof valRec?.httpStatusCode === 'number' && Number.isFinite(valRec.httpStatusCode) ? valRec.httpStatusCode : undefined
  return { kind, ...(status !== undefined ? { httpStatusCode: status } : {}) }
}

function extractCliTooOldModel(errObj: Record<string, unknown> | undefined): { matched: boolean; model?: string; message?: string } {
  const rawMsg = typeof errObj?.message === 'string' ? errObj.message : undefined
  if (!rawMsg) return { matched: false }
  const unwrapped = unwrapCodexApiErrorMessage(rawMsg)
  const m = CLI_TOO_OLD_MODEL_RE.exec(unwrapped)
  if (!m) return { matched: false }
  return {
    matched: true,
    ...(m[1] ? { model: m[1] } : {}),
    message: unwrapped,
  }
}

export interface CodexSkillEntry {
  name: string
  description: string
  shortDescription?: string | undefined
  interface?: { displayName?: string | undefined; shortDescription?: string | undefined } | undefined
  path: string
  scope?: string | undefined
  pluginId?: string | null | undefined
}

export const CODEX_NATIVE_COMMANDS: readonly SlashCommandDecl[] = [
  { name: 'plan', description: 'Toggle or enter Codex plan collaboration mode', argumentHint: '[on|off|<task>]', source: 'native', scope: 'builtin', modeAction: 'plan' },
  { name: 'compact', description: 'Compact thread context history', source: 'native', scope: 'builtin', modeAction: 'compact' },
  { name: 'review', description: 'Review changes in this repository', argumentHint: '[--base <branch> | --commit <sha> | <instructions>]', source: 'native', scope: 'builtin', modeAction: 'review' },
  { name: 'model', description: 'Switch or inspect the active Codex model', argumentHint: '[<model>]', source: 'native', scope: 'builtin' },
  { name: 'effort', description: 'Set reasoning effort level', argumentHint: '<low|medium|high|xhigh|max>', source: 'native', scope: 'builtin' },
  { name: 'rename', description: 'Rename the current session', argumentHint: '<title>', source: 'native', scope: 'builtin' },
  { name: 'mcp', description: 'Inspect configured MCP servers', source: 'native', scope: 'builtin' },
  { name: 'status', description: 'Show current session model, mode, and usage', source: 'native', scope: 'builtin', aliases: ['usage'] },
]

function mapCodexScope(rawScope: unknown, pluginId: unknown): CommandScope | undefined {
  if (typeof pluginId === 'string' && pluginId !== '') return 'plugin'
  if (rawScope === 'repo' || rawScope === 'project') return 'project'
  if (rawScope === 'user') return 'user'
  if (rawScope === 'system' || rawScope === 'admin' || rawScope === 'builtin') return 'builtin'
  return undefined
}

export function buildCodexUserInputs(
  text: string,
  attachments?: readonly LocalAttachment[],
  skills?: readonly CodexSkillEntry[],
  opts?: { includeAttachmentId?: boolean | undefined },
): Array<Record<string, unknown>> {
  let enriched = text
  const skillInputs: Array<Record<string, unknown>> = []
  if (skills && skills.length > 0) {
    const trimmed = text.trimStart()
    const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed)
    if (match) {
      const cmdName = match[1]!
      const rest = (match[2] ?? '').trim()
      const skill = skills.find((s) => s.name === cmdName && s.path)
      if (skill) {
        skillInputs.push({ type: 'skill', name: skill.name, path: skill.path })
        enriched = rest || `Use the $${skill.name} skill.`
      }
    }
  }
  const images: Array<Record<string, unknown>> = []
  const withId = opts?.includeAttachmentId === true
  for (const att of attachments ?? []) {
    const effectivePath = att.normalizedLocalPath || att.localPath
    const idTag = withId && att.id ? ` (attachment_id=${att.id})` : ''
    const mt = att.mediaType?.toLowerCase()
    const isSafeImg = !att.imageError
      && mt !== 'image/svg+xml'
      && (att.kind === 'image' || mt?.startsWith('image/') === true)
    if (isSafeImg && effectivePath) {
      images.push({ type: 'localImage', path: effectivePath })
      const note = `[Attached image: ${att.name}${idTag} at ${effectivePath}]`
      enriched = enriched ? `${enriched}\n${note}` : note
    } else {
      const note = effectivePath ? `[Attached file: ${att.name}${idTag} at ${effectivePath}]` : `[Attached file: ${att.name}${idTag}]`
      enriched = enriched ? `${enriched}\n${note}` : note
    }
  }
  const input: Array<Record<string, unknown>> = [...skillInputs]
  if (enriched !== '' || (images.length === 0 && skillInputs.length === 0)) {
    input.push({ type: 'text', text: enriched, text_elements: [] })
  }
  input.push(...images)
  return input
}

const SANDBOX = { read: 'read-only', write: 'workspace-write', full: 'danger-full-access' } as const

type CodexPermissionModeId = 'read-only' | 'workspace-write' | 'danger-full-access'

const CODEX_PERMISSION_PROFILES: Record<CodexPermissionModeId, {
  sandbox: CodexPermissionModeId
  approvalPolicy: 'on-request' | 'never'
  label: string
  description: string
}> = {
  'read-only': {
    sandbox: 'read-only',
    approvalPolicy: 'on-request',
    label: 'Read Only',
    description: 'Read-only sandbox; file edits and shell mutations are blocked',
  },
  'workspace-write': {
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
    label: 'Workspace Write',
    description: 'Write inside the workspace; wider actions require approval',
  },
  'danger-full-access': {
    sandbox: 'danger-full-access',
    approvalPolicy: 'never',
    label: 'Full Access',
    description: 'Full file access without approval prompts',
  },
}

const CODEX_PERMISSION_ORDER: readonly CodexPermissionModeId[] = ['read-only', 'workspace-write', 'danger-full-access']

function mapCodexPermissionProfileId(raw: unknown): CodexPermissionModeId | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw.trim().replace(/^:+/, '')
  if (clean === 'read-only') return 'read-only'
  if (clean === 'workspace' || clean === 'workspace-write') return 'workspace-write'
  if (clean === 'danger-full-access') return 'danger-full-access'
  return undefined
}

function isCodexPermissionModeId(raw: unknown): raw is CodexPermissionModeId {
  return raw === 'read-only' || raw === 'workspace-write' || raw === 'danger-full-access'
}

function sandboxPolicyForMode(mode: CodexPermissionModeId, cwd?: string): Record<string, unknown> {
  if (mode === 'read-only') return { type: 'readOnly' }
  if (mode === 'danger-full-access') return { type: 'dangerFullAccess' }
  return {
    type: 'workspaceWrite',
    ...(cwd && isAbsolute(cwd) ? { writableRoots: [cwd] } : {}),
    networkAccess: false,
  }
}

/**
 * The argument object a tool item carries, verbatim. The real item types keep their arguments in different fields
 * (`item/started` commandExecution carries `command`/`cwd`; mcpToolCall carries `arguments`); the whole item is NEVER
 * used as the input (that produced `{id,type,...}` in the UI). Undefined = the runtime has not published arguments yet.
 */
export function toolItemInput(item: Record<string, unknown>): string | undefined {
  const args = item.arguments
  if (args !== undefined && args !== null) {
    let raw: string
    if (typeof args === 'string') {
      raw = args
    } else {
      try { raw = JSON.stringify(args) ?? '' } catch { raw = String(args) }
    }
    if (!raw || raw === '{}' || raw === 'null') return undefined
    return boundText(raw, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head' }).text
  }
  const picked: Record<string, unknown> = {}
  for (const key of ['command', 'cmd', 'cwd', 'path', 'file_path', 'grantRoot', 'query', 'pattern', 'url', 'server', 'tool']) {
    if (item[key] !== undefined && item[key] !== null) picked[key] = item[key]
  }
  if (Object.keys(picked).length === 0) return undefined
  let raw: string
  try { raw = JSON.stringify(picked) } catch { raw = String(picked) }
  return boundText(raw, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head' }).text
}

/**
 * Server requests verified against the real `codex app-server generate-ts` (codex-cli 0.167.0-alpha.3.2, see test/fixtures/codex-real):
 *  - `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`: answer `{decision}` with accept | acceptForSession | decline | cancel;
 *  - legacy `execCommandApproval`, `applyPatchApproval` (NOT `patchApproval`): answer `{decision}` of ReviewDecision (approved | approved_for_session | denied{rejection} | abort);
 *  - `item/permissions/requestApproval`: answer `{permissions, scope}`; `item/tool/requestUserInput`: answer `{answers:{id:{answers:[..]}}}`.
 *  - `mcpServer/elicitation/request` (codex 0.171+, MCP server asks the client): answer `{action, content:null, _meta:null}`.
 * The real params carry NO `availableDecisions`; options are therefore synthesised from the method's documented decision enum.
 */
const NEW_APPROVALS = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'])
const LEGACY_APPROVALS = new Set(['execCommandApproval', 'applyPatchApproval', 'patchApproval'])
const PERMISSIONS = 'item/permissions/requestApproval'
const USER_INPUT = 'item/tool/requestUserInput'
const ELICITATION = 'mcpServer/elicitation/request'
const DYNAMIC_TOOL = 'item/tool/call'

/**
 * Codex only exposes the native `request_user_input` tool when this feature flag is on (`codex features list`:
 * `default_mode_request_user_input`, under development / off by default). Codex's own app enables it; without it a
 * question never reaches `item/tool/requestUserInput`, so the platform can only render the model's prose. Same flag on
 * every app-server we spawn; a caller may still override it in `spec.args`.
 */
const CODEX_FEATURE_ARGS = ['-c', 'features.default_mode_request_user_input=true']

function kindOfDecision(d: string): 'allow_once' | 'allow_always' | 'deny' {
  if (d === 'accept' || d === 'approved' || d === 'acceptOnce') return 'allow_once'
  if (d === 'acceptForSession' || d === 'approved_for_session' || d === 'acceptAlways') return 'allow_always'
  return 'deny'
}

/** The wire value of a ReviewDecision/CommandExecutionApprovalDecision id (`denied` needs its `{rejection}` payload). */
function nativeDecision(id: string, reason?: string): unknown { return id === 'denied' ? { denied: { rejection: reason?.trim() ? `Denied by the user: ${reason.trim()}` : 'Denied by the user from AnywhereAI' } } : id }

/** Deny/empty answer for a server request nobody can answer (side thread, closed session): never leaves Codex waiting. */
function refusalFor(method: string): unknown {
  return codexUnclaimedRequestRefusal(method)
}

const SIDE_RULES = 'This is a read-only side question about the conversation so far. Answer ONLY from the conversation history/snapshot. Do NOT call any tool, run any command or edit any file. Reply with plain text only.'

const MAX_UNROUTED_FRAMES = 512
const UNROUTED_TTL_MS = 30_000
const MAX_RETIRED_THREADS = 2_048

const nonEmptyStr = (v: unknown): string | undefined => typeof v === 'string' && v.trim() !== '' ? v : undefined
const recOf = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined

/** Codex may report root thread activity as `subAgentActivity` with `agentPath: '/root'`; never treat root as a child. */
export function isCodexRootAgentPath(agentPath: unknown): boolean {
  if (typeof agentPath !== 'string') return false
  const segs = agentPath.split('/').map((s) => s.trim()).filter(Boolean)
  return segs.length === 1 && segs[0] === 'root'
}

export interface CodexSubagentThreadMeta {
  parentThreadId: string
  name?: string
}

/**
 * Authoritative subagent identification from a Codex `Thread` payload (`thread/started` or `thread/list`).
 * Follows the real `codex app-server` v2 schema (`Thread.ts` / `SubAgentSource.ts`) and Orca's shared-server router:
 *  - Only threads with an explicit parent (`source.subAgent.thread_spawn.parent_thread_id` or `parentThreadId`) are subagents.
 *  - Internal Codex threads (`compact`, `review`, `memory_consolidation`, `other`, `internal`), `ephemeral: true` side threads
 *    (e.g. `suggestTitle` / `askSide`), regular `appServer` root threads, and forked roots (`forkedFromId`) are NEVER subagents.
 */
export function codexSubagentMetaFromThread(th: Record<string, unknown>): CodexSubagentThreadMeta | undefined {
  // Ephemeral side threads (`suggestTitle`/`askSide`) and forked conversations are root/side threads, never subagents.
  if (th.ephemeral === true) return undefined
  if (nonEmptyStr(th.forkedFromId) !== undefined) return undefined
  const src = recOf(th.source)
  if (src !== undefined) {
    if ('internal' in src) return undefined
    const sub = src.subAgent ?? src.subagent
    if (sub !== undefined) {
      const subObj = recOf(sub)
      const spawn = recOf(subObj?.thread_spawn) ?? recOf(subObj?.threadSpawn)
      if (spawn === undefined) return undefined // compact / review / memory_consolidation / other
      const parentThreadId = nonEmptyStr(spawn.parent_thread_id) ?? nonEmptyStr(spawn.parentThreadId) ?? nonEmptyStr(th.parentThreadId) ?? nonEmptyStr(th.parent_thread_id)
      if (parentThreadId === undefined) return undefined
      const name =
        nonEmptyStr(spawn.agent_path) ?? nonEmptyStr(spawn.agentPath)
        ?? nonEmptyStr(spawn.agent_nickname) ?? nonEmptyStr(spawn.agentNickname)
        ?? nonEmptyStr(th.agentNickname) ?? nonEmptyStr(th.agent_nickname)
        ?? nonEmptyStr(spawn.agent_role) ?? nonEmptyStr(spawn.agentRole)
        ?? nonEmptyStr(th.agentRole) ?? nonEmptyStr(th.agent_role)
      return { parentThreadId, ...(name !== undefined ? { name } : {}) }
    }
  }
  const parentThreadId = nonEmptyStr(th.parentThreadId)
  if (parentThreadId === undefined) return undefined
  const name = nonEmptyStr(th.agentNickname) ?? nonEmptyStr(th.agentRole)
  return { parentThreadId, ...(name !== undefined ? { name } : {}) }
}

interface Thread { session: CodexSession; threadId: string | undefined }

interface ChildCatalogEntry {
  name?: string
  parentId: string
  depth: number
  status: 'running' | 'done' | 'failed' | 'stopped'
}

export interface CodexCompletedTurn {
  id: string
  startedAtMs?: number | undefined
  completedAtMs?: number | undefined
  status?: string | undefined
}

const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Extract the 48-bit Unix epoch ms embedded in a Codex UUIDv7 turn id, when present. */
export function parseCodexUuidV7Ms(id: string): number | undefined {
  if (!UUIDV7_RE.test(id)) return undefined
  const ms = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16)
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined
}

function normalizeCodexEpochMs(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined
  return raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw)
}

/**
 * Resolve the inclusive Codex `lastTurnId` for a node-level fork from chronologically ordered completed turns.
 * Prefers exact 1-based ordinal match when Hub completed-turn count matches Codex's completed turns (immune to
 * clock skew and 1-second timestamp granularity), falling back to enclosing-turn timestamp matching.
 */
export function resolveCodexForkTurnId(
  completedTurns: readonly CodexCompletedTurn[],
  opts?: ForkOptions,
): string | undefined {
  if (completedTurns.length === 0 || !opts) return undefined
  if (
    opts.upToTurn !== undefined
    && opts.totalCompletedTurns !== undefined
    && opts.totalCompletedTurns === completedTurns.length
    && opts.upToTurn >= 1
    && opts.upToTurn <= completedTurns.length
  ) {
    return completedTurns[opts.upToTurn - 1]!.id
  }
  if (opts.upToAt !== undefined) {
    let selected = -1
    let tiedCount = 0
    for (let i = 0; i < completedTurns.length; i++) {
      const turn = completedTurns[i]!
      const startMs = turn.startedAtMs ?? parseCodexUuidV7Ms(turn.id)
      const endMs = turn.completedAtMs
      if (startMs !== undefined && startMs <= opts.upToAt) {
        if (selected >= 0 && completedTurns[selected]!.startedAtMs === startMs) tiedCount += 1
        else tiedCount = 0
        selected = i
      } else if (startMs === undefined && endMs !== undefined && endMs <= opts.upToAt) {
        selected = i
        tiedCount = 0
      }
    }
    if (tiedCount > 0 && opts.upToTurn !== undefined && opts.upToTurn >= 1 && opts.upToTurn <= completedTurns.length) {
      return completedTurns[opts.upToTurn - 1]!.id
    }
    if (selected >= 0) return completedTurns[selected]!.id
  }
  if (opts.upToTurn !== undefined && opts.upToTurn >= 1 && opts.upToTurn <= completedTurns.length) {
    return completedTurns[opts.upToTurn - 1]!.id
  }
  return undefined
}

class CodexSession implements AdapterSession {
  /** Pending legacy approvals whose `denied` answer carries a `rejection` text (the user's reply goes there). */
  readonly rejectWithReason = new Set<string>()
  takesAnswerMessage(requestId: string, denied: boolean): boolean { return denied && this.rejectWithReason.has(requestId) }
  readonly sessionId: string
  readonly emitter: DraftEmitter
  threadId: string | undefined
  /** Working directory of this thread (children inherit it for the sub-agent card). */
  cwd: string | undefined
  turnId: string | undefined
  lastTurnAttachments: readonly LocalAttachment[] | undefined
  notifiedTurnId: string | undefined
  lastCompletedTurnId: string | undefined
  turnStartedAtMs: number | undefined
  /** Chronological completed turns observed in this live process (exact local clock timestamps for middle-node fork). */
  readonly completedTurns: CodexCompletedTurn[] = []
  dead = false
  readonly pending = new Map<string, (input: AnswerInput | undefined) => void>()
  /** Live background subagent child thread IDs owned by this root session. */
  readonly tasks = new Set<string>()
  /** Last cumulative `tokenUsage.total` observed on this thread (deduplicates repeated Codex notifications). */
  lastTokenTotal: { input: number; output: number; cacheRead: number; reasoning: number; total: number } | undefined
  /** In-flight foreground tool item IDs for the current turn (cleared on `turn/completed`). */
  readonly activeCalls = new Set<string>()
  /** Tool calls already announced by `tool_call_started` (a late subscriber that only sees `item/completed` still gets one). */
  readonly announced = new Set<string>()
  /** Async `request_user_input_async` prompts already surfaced as a platform question (Codex puts them on the agentMessage item). */
  readonly asyncAsked = new Set<string>()
  readonly content = new CodexStreamProjection()
  /** Children ever seen for this thread tree (survives child completion): the read-only catalog behind `node.subagent.list`. */
  readonly childCatalog = new Map<string, ChildCatalogEntry>()
  model: string | undefined
  modelProvider: string | undefined
  effort: string | undefined
  planMode = false
  modeId: string | undefined
  lastPermissionModeId: CodexPermissionModeId | undefined
  pendingSettingsUpdates = 0
  /** Set when model/sandbox/approval was updated locally because `thread/settings/update` is unsupported or skipped. */
  dirtyModel = false
  dirtySandbox = false
  dirtyApproval = false
  /** True once an explicit model or effort override has been sent to the Codex thread (used for honest reset on legacy builds). */
  threadHasModelOverride = false
  threadHasEffortOverride = false
  pendingTurnSandbox: CodexPermissionModeId | undefined
  pendingTurnApprovalPolicy: 'on-request' | 'never' | undefined
  /** Deduplicates legacy `thread/compacted` vs `contextCompaction` item notifications per turn. */
  readonly compactedTurns = new Set<string>()
  /** Deduplicates `E_CLI_VERSION_UNSUPPORTED` notices between `error` and `turn/completed` notifications per turn. */
  readonly cliTooOldNotifiedTurns = new Set<string>()
  /** Sub-agent lane: this session shares its parent's emitter and tags every event with its nested `agentPath`. */
  readonly childOf: CodexSession | undefined
  /** The synthetic parent-side "spawn subagent" tool row that owns this child lane. */
  spawnCallId: string | undefined
  spawnEnded = false
  taskEnded = false
  readonly agentPath: readonly string[]
  server: PooledCodexServer | undefined
  /** Isolated per-Bot runtime configuration: dedicated CODEX_HOME, strict MCP allowlist, and sensitive-path guards on approvals. */
  botRuntime: ResolvedBotRuntime | undefined
  sessionAttachmentDir: string | undefined
  private readonly host: CodexHost
  private readonly idWaiters: Array<(id: string | undefined) => void> = []
  private idleTimer: NodeJS.Timeout | undefined
  private readonly idleMs: number
  private promptInFlight = false
  private cancelPendingStart = false
  private turnStartAbort: AbortController | undefined

  constructor(sessionId: string, host: CodexHost, idleMs: number, opts: { emitter?: DraftEmitter; path?: readonly string[]; childOf?: CodexSession } = {}) {
    this.sessionId = sessionId
    this.emitter = opts.emitter ?? new DraftEmitter(sessionId, Date.now, { bufferEarly: true })
    this.agentPath = opts.path ?? []
    this.childOf = opts.childOf
    this.host = host
    this.idleMs = idleMs
  }
  rootSession(): CodexSession {
    let cur: CodexSession = this
    while (cur.childOf !== undefined) cur = cur.childOf
    return cur
  }
  /** Emit into this lane (the root lane has an empty path; a child lane carries its full nested thread path). */
  emit(body: { kind: string; [k: string]: unknown }): SessionEventDraft { return this.emitter.emit(body, this.agentPath) }
  engineRef(): string | undefined { return this.threadId }
  lastTurnId(): string | undefined { return this.lastCompletedTurnId }
  whenEngineRef(): Promise<string | undefined> {
    if (this.threadId !== undefined) return Promise.resolve(this.threadId)
    if (this.dead) return Promise.resolve(undefined)
    return new Promise((r) => { this.idWaiters.push(r) })
  }
  setThread(id: string): void { this.threadId = id; for (const r of this.idWaiters.splice(0)) r(id) }
  state(): 'idle' | 'running' | 'closed' { return this.dead ? 'closed' : (this.turnId !== undefined || this.promptInFlight) ? 'running' : 'idle' }
  canSteer(): boolean { return this.turnId !== undefined && !this.dead }
  activeTasks(): number { return this.tasks.size }
  pendingRequests(): number { return this.pending.size }
  onEvent(cb: (d: SessionEventDraft) => void): () => void { return this.emitter.onEvent(cb) }

  async prompt(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<void> {
    if (this.dead) throw new Error('Codex session is closed')
    clearTimeout(this.idleTimer)
    const trimmed = text.trim()
    const planMatch = /^\/plan(?:\s+([\s\S]+))?$/i.exec(trimmed)
    let promptText = text
    this.promptInFlight = true
    this.cancelPendingStart = false
    let interruptTurnId: string | undefined
    try {
      if (planMatch) {
        const arg = (planMatch[1] ?? '').trim()
        if (!arg || /^(on|off|enter|exit|true|false)$/i.test(arg)) {
          const nextPlan = !arg ? !this.planMode : /^(on|enter|true)$/i.test(arg)
          const wireAtts = stripLocalAttachments(attachments)
          this.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
          this.emit({ kind: 'turn_started' })
          await this.host.applyCollaborationMode(this, nextPlan ? 'plan' : 'default')
          this.emit({ kind: 'text_delta', text: nextPlan ? 'Plan mode enabled.' : 'Plan mode disabled.' })
          this.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } })
          this.scheduleIdle()
          return
        }
        await this.host.applyCollaborationMode(this, 'plan')
        if (this.cancelPendingStart) {
          this.cancelPendingStart = false
          this.scheduleIdle()
          return
        }
        promptText = arg
      }
      if (this.model !== undefined) this.emit({ kind: 'model', model: this.model })
      const wireAtts = stripLocalAttachments(attachments)
      const firstMediaError = attachments?.find((a) => a.imageError)?.imageError
      if (firstMediaError) {
        const msg = formatAttachmentMediaError({ ...firstMediaError, executor: 'Codex' })
        this.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
        this.emit({ kind: 'turn_started' })
        this.emit({ kind: 'turn_ended', outcome: { kind: 'failed', failure: 'invalid_request', reason: msg } })
        this.scheduleIdle()
        return
      }
      this.lastTurnAttachments = attachments
      this.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
      const skills = promptText.trimStart().startsWith('/') ? await this.host.listSkills(this.cwd, false, this) : undefined
      const collab = this.planMode || this.modeId !== undefined
        ? await this.host.buildCollaborationMode(this, this.planMode ? 'plan' : 'default')
        : undefined
      if (this.cancelPendingStart) {
        this.cancelPendingStart = false
        this.emit({ kind: 'turn_started' })
        this.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
        this.scheduleIdle()
        return
      }
      const baseInput = buildCodexUserInputs(promptText, attachments, skills, { includeAttachmentId: this.botRuntime !== undefined })
      const effectiveEffort = this.host.clampEffortForModel(this.model, this.effort)
      const carryFallback = this.host.isSettingsUpdateSupported(this) === false
      // In Plan mode, ALWAYS clamp sandboxPolicy to readOnly and approvalPolicy to 'on-request' alongside
      // collaborationMode so an older Codex build that rejects `collaborationMode` never executes in dangerFullAccess!
      const effectiveSandboxMode: CodexPermissionModeId | undefined = this.planMode
        ? 'read-only'
        : ((carryFallback || this.dirtySandbox) ? this.pendingTurnSandbox : undefined)
      const effectiveApprovalPolicy: 'on-request' | 'never' | undefined = this.planMode
        ? 'on-request'
        : ((carryFallback || this.dirtyApproval) ? this.pendingTurnApprovalPolicy : undefined)
      const turnParams: Record<string, unknown> = {
        threadId: this.threadId,
        input: baseInput,
        // Effort is a per-turn override in the real TurnStartParams; carry model/sandbox/approval whenever
        // `thread/settings/update` is unsupported or a pending change has not yet been applied to the thread.
        ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
        ...((carryFallback || this.dirtyModel) && this.model && this.model !== 'default' ? { model: this.model } : {}),
        ...(effectiveSandboxMode ? { sandboxPolicy: sandboxPolicyForMode(effectiveSandboxMode, this.cwd) } : {}),
        ...(effectiveApprovalPolicy ? { approvalPolicy: effectiveApprovalPolicy } : {}),
        ...(collab !== undefined ? { collaborationMode: collab } : {}),
      }
      const hasTextElements = baseInput.some((part) => part.type === 'text' && 'text_elements' in part)
      const strippedInput = hasTextElements ? stripTextElementsFromInput(baseInput) : baseInput
      const { collaborationMode: _ignoredCollab, ...turnParamsWithoutCollab } = turnParams
      const turnTiers: CodexRpcParamTier[] = [{ label: 'full', params: turnParams }]
      if (collab !== undefined) {
        if (hasTextElements) {
          turnTiers.push({
            label: 'strip-text_elements',
            params: { ...turnParams, input: strippedInput },
            when: (err) => /text_elements/i.test(errorMessageOf(err)) && !/collaborationMode/i.test(errorMessageOf(err)),
          })
          turnTiers.push({
            label: 'strip-collaborationMode',
            params: turnParamsWithoutCollab,
            when: (err, prev) => prev.label === 'full' && !/text_elements/i.test(errorMessageOf(err)),
          })
          turnTiers.push({
            label: 'strip-collaborationMode-and-text_elements',
            params: { ...turnParamsWithoutCollab, input: strippedInput },
          })
        } else {
          turnTiers.push({
            label: 'strip-collaborationMode',
            params: turnParamsWithoutCollab,
          })
        }
      } else if (hasTextElements) {
        turnTiers.push({
          label: 'strip-text_elements',
          params: { ...turnParams, input: strippedInput },
        })
      }
      const prevNotifiedTurnId = this.notifiedTurnId
      const startAbort = new AbortController()
      this.turnStartAbort = startAbort
      let turnCall: CodexRpcFallbackResult<unknown>
      try {
        turnCall = await this.host.request('turn/start', turnTiers, {
          s: this,
          timeout: 120_000,
          signal: startAbort.signal,
          fallbackLevel: (ev) => (ev.toLabel.includes('collaborationMode') ? 'warn' : 'info'),
        })
      } catch (startErr) {
        if (this.cancelPendingStart || startAbort.signal.aborted) {
          this.cancelPendingStart = false
          if (!this.dead && this.notifiedTurnId === prevNotifiedTurnId && this.turnId === undefined) {
            this.emit({ kind: 'turn_started' })
            this.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
            this.scheduleIdle()
          }
          return
        }
        throw startErr
      } finally {
        if (this.turnStartAbort === startAbort) this.turnStartAbort = undefined
      }
      const reply = turnCall.result as { turn?: { id?: string }; id?: string } | undefined
      if (turnParams.model !== undefined) this.threadHasModelOverride = true
      if (turnParams.effort !== undefined) this.threadHasEffortOverride = true
      this.dirtyModel = false
      this.dirtySandbox = false
      this.dirtyApproval = false
      const id = reply?.turn?.id ?? reply?.id
      if (id !== undefined && !this.host.completed.has(id)) {
        // Assign `turnId` before `finally` clears `promptInFlight` so `state()` never dips to 'idle' mid-turn.
        this.turnId = id
        if (this.cancelPendingStart) {
          this.cancelPendingStart = false
          interruptTurnId = id
        }
      } else {
        this.cancelPendingStart = false
      }
    } finally {
      this.promptInFlight = false
    }
    if (interruptTurnId !== undefined) {
      await this.host.peer(this).request('turn/interrupt', { threadId: this.threadId, turnId: interruptTurnId }, { timeout: 5_000 }).catch(() => undefined)
    }
  }
  async steer(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<boolean> {
    if (this.turnId === undefined) return false
    try {
      const skills = text.trimStart().startsWith('/') ? await this.host.listSkills(this.cwd, false, this) : undefined
      const baseInput = buildCodexUserInputs(text, attachments, skills, { includeAttachmentId: this.botRuntime !== undefined })
      const hasTextElements = baseInput.some((part) => part.type === 'text' && 'text_elements' in part)
      const steerTiers: CodexRpcParamTier[] = [
        { label: 'full', params: { threadId: this.threadId, expectedTurnId: this.turnId, input: baseInput } },
        ...(hasTextElements
          ? [{ label: 'strip-text_elements', params: { threadId: this.threadId, expectedTurnId: this.turnId, input: stripTextElementsFromInput(baseInput) } }]
          : []),
      ]
      await this.host.request('turn/steer', steerTiers, { s: this, timeout: 15_000 })
      const wireAtts = stripLocalAttachments(attachments)
      this.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
      return true
    } catch (err) {
      const msg = errorMessageOf(err)
      const code = (err as { code?: unknown } | null)?.code
      this.host.recordDiagnostic('codex_steer_failed', 'warn', `turn/steer failed: ${msg}`, {
        ...(typeof code === 'number' || typeof code === 'string' ? { rpcCode: code } : {}),
        ...(this.threadId ? { threadId: this.threadId } : {}),
      })
      return false
    }
  }
  async listCommands(): Promise<CommandListResult> {
    const res = await this.host.listCommandsForCwd(this.cwd, false, this)
    const resolvedProfileMode = !this.planMode
      && this.lastPermissionModeId
      && res.modes.some((m) => m.id === this.lastPermissionModeId)
      ? this.lastPermissionModeId
      : undefined
    const effectiveModeId = this.modeId === 'default' && resolvedProfileMode !== undefined
      ? resolvedProfileMode
      : (this.modeId ?? (this.planMode ? 'plan' : (resolvedProfileMode ?? (res.modes.some((m) => m.id === 'default') ? 'default' : undefined))))
    return {
      ...res,
      planMode: this.planMode,
      ...(effectiveModeId ? { modeId: effectiveModeId } : {}),
      source: 'runtime',
    }
  }
  async executeCommand(opts: ExecuteCommandOptions): Promise<ExecuteCommandResult> {
    if (this.dead) return { ok: false, error: 'Codex session is closed' }
    const cmd = opts.command.trim().replace(/^\/+/, '')
    const cleanArgs = opts.args?.trim() ?? ''
    if (!cmd) return { ok: false, error: 'Command must not be empty' }

    if (cmd === 'plan') {
      const isFlag = !cleanArgs || /^(on|off|enter|exit|true|false)$/i.test(cleanArgs)
      const nextPlan = !cleanArgs ? !this.planMode : isFlag ? /^(on|enter|true)$/i.test(cleanArgs) : true
      await this.host.applyCollaborationMode(this, nextPlan ? 'plan' : 'default')
      if (!isFlag && cleanArgs) {
        await this.prompt(randomUUID(), cleanArgs, { kind: 'user' }, opts.attachments)
      }
      return {
        ok: true,
        handled: true,
        planMode: this.planMode,
        ...(this.modeId ? { modeId: this.modeId } : {}),
        output: this.planMode ? 'Plan mode enabled' : 'Plan mode disabled',
      }
    }

    if (cmd === 'compact') {
      if (this.turnId !== undefined) {
        return { ok: false, error: 'Finish the active turn before running /compact' }
      }
      try {
        await this.host.peer(this).request('thread/compact/start', { threadId: this.threadId }, { timeout: 30_000 })
        return { ok: true, handled: true }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        return { ok: false, handled: false, error: msg.slice(0, 2_000) }
      }
    }

    if (cmd === 'review') {
      if (this.turnId !== undefined) {
        return { ok: false, error: 'Finish the active turn before running /review' }
      }
      let target: Record<string, unknown>
      const baseMatch = /^--base\s+(\S+)$/.exec(cleanArgs)
      const commitMatch = /^--commit\s+(\S+)$/.exec(cleanArgs)
      if (!cleanArgs) {
        target = { type: 'uncommittedChanges' }
      } else if (baseMatch) {
        target = { type: 'baseBranch', branch: baseMatch[1]! }
      } else if (commitMatch) {
        target = { type: 'commit', sha: commitMatch[1]!, title: null }
      } else {
        target = { type: 'custom', instructions: cleanArgs }
      }
      try {
        const r = (await this.host.peer(this).request('review/start', { threadId: this.threadId, target, delivery: 'inline' }, { timeout: 60_000 })) as { turn?: { id?: string } } | undefined
        if (r?.turn?.id && !this.host.completed.has(r.turn.id)) {
          this.turnId = r.turn.id
        }
        return { ok: true, handled: true }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        return { ok: false, handled: false, error: msg.slice(0, 2_000) }
      }
    }

    if (cmd === 'model') {
      if (!cleanArgs) {
        let available: string[] = []
        try {
          const r = (await this.host.peer(this).request('model/list', {}, { timeout: 10_000 })) as { data?: Array<Record<string, unknown>>; models?: Array<Record<string, unknown>> } | undefined
          available = (r?.data ?? r?.models ?? [])
            .map((m) => (typeof m.model === 'string' ? m.model : typeof m.id === 'string' ? m.id : ''))
            .filter(Boolean)
            .slice(0, 12)
        } catch { /* best effort */ }
        const cur = this.model ?? 'default'
        const suffix = available.length > 0 ? ` (available: ${available.join(', ')})` : ''
        return { ok: true, handled: true, output: `Current model: ${cur}${suffix}` }
      }
      const nextModel = cleanArgs.toLowerCase() === 'default' ? undefined : cleanArgs.slice(0, 120)
      const prevModel = this.model
      if (this.threadId) {
        try {
          const outcome = await this.host.tryUpdateThreadSettings(this, { model: nextModel ?? null })
          if (outcome.status === 'unsupported') this.dirtyModel = true
          else this.threadHasModelOverride = nextModel !== undefined
        } catch (e) {
          this.model = prevModel
          const msg = e instanceof Error ? e.message : String(e)
          return { ok: false, handled: true, error: msg.slice(0, 2_000) }
        }
      }
      this.model = nextModel
      if (nextModel) this.emit({ kind: 'model', model: nextModel })
      return { ok: true, handled: true, output: `Model set to ${nextModel ?? 'default'}` }
    }

    if (cmd === 'effort') {
      if (!cleanArgs) {
        return { ok: true, handled: true, output: `Current reasoning effort: ${this.effort ?? 'default'}` }
      }
      const lower = cleanArgs.toLowerCase()
      if (!/^(minimal|low|medium|high|xhigh|max|none|default)$/.test(lower)) {
        return { ok: false, handled: true, error: 'Usage: /effort <low|medium|high|xhigh|max|default>' }
      }
      const rawNextEffort = lower === 'default' ? undefined : lower
      const nextEffort = rawNextEffort !== undefined ? this.host.clampEffortForModel(this.model, rawNextEffort) : undefined
      const prevEffort = this.effort
      if (this.threadId) {
        try {
          const outcome = await this.host.tryUpdateThreadSettings(this, { effort: nextEffort ?? null })
          if (outcome.status === 'applied') this.threadHasEffortOverride = nextEffort !== undefined
        } catch (e) {
          this.effort = prevEffort
          const msg = e instanceof Error ? e.message : String(e)
          return { ok: false, handled: true, error: msg.slice(0, 2_000) }
        }
      }
      this.effort = nextEffort
      if (nextEffort) this.emit({ kind: 'effort', effort: nextEffort })
      return { ok: true, handled: true, output: `Reasoning effort set to ${nextEffort ?? 'default'}` }
    }

    if (cmd === 'rename') {
      const title = cleanArgs.replace(/\s+/g, ' ').trim().slice(0, 200)
      if (!title) return { ok: false, handled: true, error: 'Usage: /rename <title>' }
      if (!this.threadId) return { ok: false, handled: true, error: 'Codex thread is not active yet' }
      try {
        await setThreadNameWithRetry(this.host.peer(this), this.threadId, title)
        this.emit({ kind: 'session_title', title, source: 'user' })
        return { ok: true, handled: true, output: `Session renamed to "${title}"` }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        return { ok: false, handled: true, error: msg.slice(0, 2_000) }
      }
    }

    if (cmd === 'mcp') {
      try {
        const r = (await this.host.peer(this).request('mcpServerStatus/list', {}, { timeout: 10_000 })) as { data?: Array<Record<string, unknown>> } | undefined
        const servers = Array.isArray(r?.data) ? r.data : []
        if (servers.length === 0) {
          return { ok: true, handled: true, output: 'No Codex MCP servers configured.' }
        }
        const summary = servers.map((srv) => {
          const name = typeof srv.name === 'string' ? srv.name : 'unknown'
          const auth = typeof srv.authStatus === 'string' ? srv.authStatus : undefined
          const tools = srv.tools && typeof srv.tools === 'object' ? Object.keys(srv.tools as Record<string, unknown>).length : undefined
          const parts = [auth, tools !== undefined ? `${tools} tools` : undefined].filter(Boolean)
          return parts.length > 0 ? `${name} (${parts.join(', ')})` : name
        }).join('; ')
        return { ok: true, handled: true, output: `MCP servers (${servers.length}): ${summary}` }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        return { ok: false, handled: true, error: msg.slice(0, 2_000) }
      }
    }

    if (cmd === 'status' || cmd === 'usage') {
      const parts = [
        `model=${this.model ?? 'default'}`,
        ...(this.effort ? [`effort=${this.effort}`] : []),
        `mode=${this.modeId ?? (this.planMode ? 'plan' : 'default')}`,
        ...(this.cwd ? [`cwd=${this.cwd}`] : []),
      ]
      try {
        const limits = (await this.host.peer(this).request('account/rateLimits/read', {}, { timeout: 5_000 })) as { rateLimits?: { primary?: { usedPercent?: unknown }; secondary?: { usedPercent?: unknown } } } | undefined
        const p = limits?.rateLimits?.primary?.usedPercent
        const s = limits?.rateLimits?.secondary?.usedPercent
        if (typeof p === 'number') parts.push(`primary=${p}%`)
        if (typeof s === 'number') parts.push(`secondary=${s}%`)
      } catch { /* gateway auth may not expose rate limits */ }
      return { ok: true, handled: true, output: `Codex status: ${parts.join(' · ')}` }
    }

    const skills = await this.host.listSkills(this.cwd, false, this)
    const skill = skills.find((s) => s.name === cmd)
    if (skill) {
      const msg = cleanArgs ? `/${cmd} ${cleanArgs}` : `/${cmd}`
      await this.prompt(randomUUID(), msg, { kind: 'user' }, opts.attachments)
      return { ok: true, handled: true }
    }

    return { ok: false, error: `Unknown Codex command: /${cmd}` }
  }
  async cancel(): Promise<void> {
    // Immediately unblock any pending approval/question prompt before sending `turn/interrupt` so Codex
    // does not wait on user input before honoring cancellation.
    if (this.pending.size > 0) {
      for (const [reqId, fn] of [...this.pending]) {
        this.pending.delete(reqId)
        this.emit({ kind: 'app_request_cancelled', requestId: reqId })
        if (!reqId.startsWith('async-')) fn(undefined)
      }
    }
    if (this.turnId === undefined) {
      if (this.promptInFlight) {
        this.cancelPendingStart = true
        this.turnStartAbort?.abort()
      }
      return
    }
    await this.host.peer(this).request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, { timeout: 5_000 }).catch(() => undefined)
  }

  async stopTask(taskId: string): Promise<boolean> {
    if (this.dead) return false
    const ok = await this.host.stopChildThread(taskId, this.rootSession())
    if (ok) this.tasks.delete(taskId)
    return ok
  }

  private parsePersistedTurn(raw: unknown): CodexCompletedTurn | undefined {
    const rec = recOf(raw)
    const id = typeof rec?.id === 'string' && rec.id !== '' ? rec.id : undefined
    if (!id) return undefined
    const status = typeof rec?.status === 'string' ? rec.status : undefined
    if (status === 'inProgress') return undefined
    const uuidMs = parseCodexUuidV7Ms(id)
    const rawStarted = rec?.startedAt
    let startedAtMs = normalizeCodexEpochMs(rawStarted)
    if (startedAtMs !== undefined && typeof rawStarted === 'number' && rawStarted < 1e12 && uuidMs !== undefined && uuidMs >= startedAtMs && uuidMs < startedAtMs + 1000) {
      startedAtMs = uuidMs
    } else if (startedAtMs === undefined && uuidMs !== undefined) {
      startedAtMs = uuidMs
    }
    const rawCompleted = rec?.completedAt
    let completedAtMs = normalizeCodexEpochMs(rawCompleted)
    const durationMs = typeof rec?.durationMs === 'number' && Number.isFinite(rec.durationMs) && rec.durationMs >= 0 ? rec.durationMs : undefined
    if (startedAtMs !== undefined && durationMs !== undefined && (completedAtMs === undefined || (typeof rawCompleted === 'number' && rawCompleted < 1e12))) {
      completedAtMs = Math.trunc(startedAtMs + durationMs)
    }
    return { id, ...(startedAtMs !== undefined ? { startedAtMs } : {}), ...(completedAtMs !== undefined ? { completedAtMs } : {}), ...(status ? { status } : {}) }
  }

  /** Fetch completed turns from Codex app-server (`thread/turns/list` with `thread/read` fallback) for resumed/historical forks. */
  private async listPersistedCompletedTurns(threadId: string): Promise<CodexCompletedTurn[]> {
    const rpc = this.host.peer(this)
    const out: CodexCompletedTurn[] = []
    const MAX_PAGES = 500
    const MAX_TURNS = 2_000
    const MAX_LIMIT = 100
    let listed = false
    try {
      let cursor: string | null | undefined = undefined
      let limit = MAX_LIMIT
      let includeItemsView = true
      const listedIds = new Set<string>()
      for (let page = 0; page < MAX_PAGES && out.length < MAX_TURNS; page++) {
        let res: { data?: unknown[]; nextCursor?: string | null } | undefined
        while (true) {
          const baseListParams: Record<string, unknown> = {
            threadId,
            sortDirection: 'asc',
            limit,
            ...(cursor ? { cursor } : {}),
          }
          const listTiers: CodexRpcParamTier[] = includeItemsView
            ? [
                { label: 'itemsView-summary', params: { ...baseListParams, itemsView: 'summary' } },
                { label: 'bare', params: baseListParams },
              ]
            : [{ label: 'bare', params: baseListParams }]
          try {
            const call = await this.host.request('thread/turns/list', listTiers, {
              rpc,
              timeout: 15_000,
            })
            res = call.result as { data?: unknown[]; nextCursor?: string | null } | undefined
            if (call.fellBack) includeItemsView = false
            break
          } catch (err) {
            if (err instanceof JsonRpcFrameSizeError && limit > 1) {
              limit = Math.max(1, Math.floor(limit / 2))
              continue
            }
            throw err
          }
        }
        if (Array.isArray(res?.data)) {
          listed = true
          for (const item of res.data) {
            const parsed = this.parsePersistedTurn(item)
            if (parsed && !listedIds.has(parsed.id)) {
              listedIds.add(parsed.id)
              out.push(parsed)
              if (out.length >= MAX_TURNS) break
            }
          }
        }
        if (typeof res?.nextCursor !== 'string' || res.nextCursor === '' || res.nextCursor === cursor) break
        cursor = res.nextCursor
        // Recover page size upward after a clean page so a single oversized turn never leaves pagination stuck at limit=1.
        if (limit < MAX_LIMIT) {
          limit = Math.min(MAX_LIMIT, limit * 2)
        }
      }
    } catch {
      out.length = 0
      listed = false
    }
    if (!listed) {
      try {
        const res = (await rpc.request('thread/read', { threadId, includeTurns: true }, { timeout: 15_000 })) as { thread?: { turns?: unknown[] } } | undefined
        if (Array.isArray(res?.thread?.turns)) {
          for (const item of res.thread.turns) {
            const parsed = this.parsePersistedTurn(item)
            if (parsed) out.push(parsed)
          }
        }
      } catch (err) {
        const msg = errorMessageOf(err).slice(0, 160)
        this.host.recordDiagnostic(
          'codex_thread_read_failed',
          isCodexMethodUnavailable(err, 'thread/read') ? 'info' : 'warn',
          `thread/read failed while listing persisted turns: ${msg}`,
          { method: 'thread/read', reason: msg },
        )
      }
    }
    // Merge exact in-memory millisecond timestamps (same clock as DraftEmitter) onto persisted turns.
    const liveById = new Map(this.completedTurns.map((t) => [t.id, t]))
    const merged: CodexCompletedTurn[] = []
    const seen = new Set<string>()
    for (const item of out) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      const live = liveById.get(item.id)
      merged.push(live ?? item)
    }
    for (const live of this.completedTurns) {
      if (!seen.has(live.id)) merged.push(live)
    }
    return merged
  }

  async fork(boundary: 'last_turn_end' | 'now', opts?: ForkOptions): Promise<{ forkRef: string }> {
    const threadId = this.threadId
    if (threadId === undefined) throw Object.assign(new Error('fork needs an engine session'), { code: 'NO_ENGINE_REF' })

    const hasNodeCut = opts?.upToAt !== undefined || opts?.upToTurn !== undefined
    let targetLastTurnId: string | undefined
    let completed: readonly CodexCompletedTurn[] = this.completedTurns

    if (hasNodeCut) {
      const needRemote =
        this.completedTurns.length === 0
        || (opts?.totalCompletedTurns !== undefined && this.completedTurns.length < opts.totalCompletedTurns)
        || (opts?.upToTurn !== undefined && this.completedTurns.length < opts.upToTurn)
        || (opts?.upToAt !== undefined && this.completedTurns[0]?.startedAtMs !== undefined && opts.upToAt < this.completedTurns[0].startedAtMs)
      completed = needRemote ? await this.listPersistedCompletedTurns(threadId) : this.completedTurns
      targetLastTurnId = resolveCodexForkTurnId(completed, opts)
      if (targetLastTurnId === undefined) {
        if (opts?.historicalCut === false && this.turnId === undefined) {
          targetLastTurnId = this.lastCompletedTurnId
        } else {
          throw Object.assign(
            new Error('Could not resolve the selected turn in Codex thread history; refusing to fork from the latest turn'),
            { code: 'E_FORK_UNSUPPORTED', details: { reason: 'fork_point_unresolved' } },
          )
        }
      }
    } else if (boundary === 'last_turn_end') {
      if (this.lastCompletedTurnId !== undefined) {
        targetLastTurnId = this.lastCompletedTurnId
      } else if (this.turnId !== undefined) {
        completed = await this.listPersistedCompletedTurns(threadId)
        targetLastTurnId = completed.at(-1)?.id
        if (targetLastTurnId === undefined) {
          throw Object.assign(
            new Error('Codex is still running the first turn; wait for it to finish before forking'),
            { code: 'E_CONFLICT', details: { reason: 'fork_busy' } },
          )
        }
      }
    }

    const targetIdx = targetLastTurnId !== undefined ? completed.findIndex((t) => t.id === targetLastTurnId) : -1
    let nextTurnId = targetIdx >= 0 && targetIdx + 1 < completed.length ? completed[targetIdx + 1]!.id : undefined
    const peer = this.host.peer(this)

    const rewindForkedThread = async (forkRef: string, revertBeforeTurnId: string | undefined): Promise<boolean> => {
      if (revertBeforeTurnId !== undefined) {
        try {
          await peer.request('thread/revert', { threadId: forkRef, beforeTurnId: revertBeforeTurnId }, { timeout: 30_000 })
          return true
        } catch (err) {
          const msg = errorMessageOf(err).slice(0, 160)
          this.host.recordDiagnostic(
            'codex_thread_revert_failed',
            'warn',
            `thread/revert failed while rewinding fork: ${msg}`,
            { method: 'thread/revert', reason: msg },
          )
        }
      }
      return false
    }

    const cleanupUnrewoundFork = async (forkRef: string): Promise<void> => {
      this.host.retireThread(forkRef)
      const srv = this.rootSession().server
      if (srv?.exited || peer.closed) return
      await peer.request('thread/delete', { threadId: forkRef }, { timeout: 10_000 }).catch(async () => {
        if (srv?.exited || peer.closed) return
        await peer.request('thread/archive', { threadId: forkRef }, { timeout: 10_000 }).catch(() => undefined)
      })
    }

    type ForkReply = { thread?: { id?: string; turns?: Array<{ id?: unknown }> } } | undefined
    const effectiveProvider = this.modelProvider ?? this.host.defaultModelProvider()
    const fullForkParams: Record<string, unknown> = {
      threadId,
      excludeTurns: true,
      ...(this.cwd ? { cwd: this.cwd } : {}),
      threadSource: 'user',
      ...(this.model && this.model !== 'default' ? { model: this.model } : {}),
      ...(effectiveProvider ? { modelProvider: effectiveProvider } : {}),
      ...(targetLastTurnId !== undefined ? { lastTurnId: targetLastTurnId } : {}),
    }
    const bareForkParams: Record<string, unknown> = {
      threadId,
      ...(this.cwd ? { cwd: this.cwd } : {}),
    }
    const forkTiers: CodexRpcParamTier[] = [
      { label: 'full', params: fullForkParams },
      ...(targetLastTurnId !== undefined
        ? [{
            label: 'bare-with-lastTurnId',
            params: { ...bareForkParams, lastTurnId: targetLastTurnId },
            when: (err: unknown) => !/(?:lastTurnId|last_turn_id)/i.test(errorMessageOf(err)),
          }]
        : []),
      { label: 'bare', params: bareForkParams },
    ]
    const forkCall = await this.host.request('thread/fork', forkTiers, {
      rpc: peer,
      timeout: 30_000,
      fallbackLevel: (ev) => (ev.toLabel === 'bare' && targetLastTurnId !== undefined ? 'warn' : 'info'),
    })
    const r = forkCall.result as ForkReply
    const forkRef = r?.thread?.id
    if (typeof forkRef !== 'string' || forkRef === '') throw new Error('thread/fork returned no thread id')

    // Also detect aborted/cancelled trailing turns returned in `thread.turns` right after `targetLastTurnId`
    // (when rewinding a cancelled/in-flight turn that never landed in `completedTurns`).
    if (nextTurnId === undefined && targetLastTurnId !== undefined && Array.isArray(r?.thread?.turns) && r.thread.turns.length > 0) {
      const targetPos = r.thread.turns.findIndex((t) => typeof t?.id === 'string' && t.id === targetLastTurnId)
      const trailingTurn = targetPos >= 0 ? r.thread.turns[targetPos + 1] : undefined
      if (typeof trailingTurn?.id === 'string' && trailingTurn.id) {
        nextTurnId = trailingTurn.id
      }
    }

    let needsRewind = forkCall.tierLabel === 'bare' && (nextTurnId !== undefined || opts?.historicalCut === true)

    // Detect servers that silently ignored `lastTurnId` and returned later turns in the fork response.
    if (!needsRewind && nextTurnId !== undefined && Array.isArray(r?.thread?.turns) && r.thread.turns.length > 0) {
      const leakedLaterTurn = r.thread.turns.some((t) => typeof t?.id === 'string' && t.id === nextTurnId)
      if (leakedLaterTurn) needsRewind = true
    }

    if (needsRewind) {
      const ok = await rewindForkedThread(forkRef, nextTurnId)
      if (!ok) {
        await cleanupUnrewoundFork(forkRef)
        throw Object.assign(
          new Error('Codex app-server does not support historical turn forking or thread/revert; refusing to fork from the latest turn'),
          { code: 'E_FORK_UNSUPPORTED', details: { reason: 'historical_fork_unsupported' } },
        )
      }
    }

    // A forked thread is a separate root conversation (opened later by the hub), never a child of this thread.
    this.host.retireThread(forkRef)
    return { forkRef }
  }
  /**
   * A Codex async question is answered by a normal user message, not by a JSON-RPC response: publish the platform question
   * event and remember how to turn the human's answer into the next user message in this thread.
   */
  announceAsyncQuestions(itemId: string, raw: Array<Record<string, unknown>>): void {
    if (itemId === '' || this.asyncAsked.has(itemId)) return
    this.asyncAsked.add(itemId)
    const questions = raw.map((q, i) => {
      const options = Array.isArray(q['options']) ? (q['options'] as unknown[]).filter((x): x is string => typeof x === 'string') : []
      return { id: `q${String(i)}`, text: String(q['title'] ?? '').slice(0, 10_000), options: options.map((label) => ({ id: label, label })), allowOther: true }
    }).filter((q) => q.text !== '')
    if (questions.length === 0) return
    const requestId = `async-${itemId}`
    this.pending.set(requestId, (input) => { void this.sendAsyncAnswer(questions, input) })
    this.emit({
      // Async questions outlive the turn that asks them (Codex ends the turn right after the message), so the platform must
      // keep the card alive: `persistent` stops the transcript fold from expiring it at turn end.
      kind: 'app_request', requestId, type: 'request_user_input_async', requestKind: 'question', persistent: true,
      action: String(raw[0]?.['title'] ?? 'The agent asks a question').slice(0, 2_000), questions,
    })
  }

  /** Turn the answered question(s) into a normal user message (steer while a turn runs, otherwise start a new turn). */
  private async sendAsyncAnswer(questions: Array<{ id: string; text: string; options: Array<{ id: string; label: string }> }>, input: AnswerInput | undefined): Promise<void> {
    const answers = input?.answers ?? {}
    const parts: string[] = []
    for (const q of questions) {
      const value = answers[q.id]
      if (value === undefined || value === '') continue
      const label = q.options.find((o) => o.id === value)?.label ?? value
      parts.push(questions.length === 1 ? label : `${q.text}: ${label}`)
    }
    if (parts.length === 0) return
    const text = parts.join('\n')
    try {
      const liveTurn = this.turnId !== undefined && !this.host.completed.has(this.turnId)
      const steered = liveTurn ? await this.steer(randomUUID(), text) : false
      if (!steered) await this.prompt(randomUUID(), text)
    } catch { /* delivery failures surface through the node's own error path */ }
  }

  answer(requestId: string, input: AnswerInput): Promise<boolean> {
    const fn = this.pending.get(requestId)
    if (fn === undefined) return Promise.resolve(false)
    this.pending.delete(requestId)
    fn(input)
    return Promise.resolve(true)
  }
  scheduleIdle(): void {
    clearTimeout(this.idleTimer)
    if (this.idleMs <= 0 || this.dead || this.childOf !== undefined) return
    this.idleTimer = setTimeout(() => {
      if (this.dead) return
      if (this.turnId !== undefined || this.tasks.size > 0 || this.pending.size > 0) { this.scheduleIdle(); return }
      void this.close()
    }, this.idleMs)
    this.idleTimer.unref()
  }
  /** Read-only child catalog (inspector panel). Local facts only: never opens or disturbs a child session. */
  async listSubagents(): Promise<SubagentListOutcome> {
    const root = this.rootSession()
    const parentsWithKids = new Set<string>()
    for (const r of root.childCatalog.values()) parentsWithKids.add(r.parentId)
    const rows = [...root.childCatalog.entries()].map(([id, r]) => ({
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

  /** Live MCP server & tool introspection via `codex app-server` `mcpServerStatus/list`. */
  async inspectCapabilities(): Promise<LiveCapabilitySnapshot> {
    if (this.dead) {
      return {
        liveVerified: true,
        sessionDead: true,
        isolated: Boolean(this.botRuntime),
        mountedTools: [],
        mountedMemoryTools: [],
        mcpServerStatuses: [{ name: 'anywhere', status: 'disconnected', error: 'codex session closed', toolCount: 0 }],
      }
    }
    try {
      const rpc = this.host.peer(this)
      const extractToolNames = (tools: unknown): string[] => {
        if (Array.isArray(tools)) {
          return tools
            .map((t) => (typeof t === 'string'
              ? t.trim()
              : (t && typeof t === 'object' && typeof (t as Record<string, unknown>)['name'] === 'string'
                ? String((t as Record<string, unknown>)['name']).trim()
                : '')))
            .filter(Boolean)
        }
        if (tools && typeof tools === 'object') {
          return Object.keys(tools as Record<string, unknown>).map((k) => k.trim()).filter(Boolean)
        }
        return []
      }
      const extractRuntimeStatus = (rt: unknown): string | undefined => {
        if (typeof rt === 'string' && rt.trim()) return rt.trim().toLowerCase()
        if (rt && typeof rt === 'object') {
          const obj = rt as Record<string, unknown>
          for (const key of ['status', 'type', 'state']) {
            if (typeof obj[key] === 'string' && String(obj[key]).trim()) {
              return String(obj[key]).trim().toLowerCase()
            }
          }
        }
        return undefined
      }
      const isPendingStatus = (st: string | undefined): boolean =>
        st === 'pending' || st === 'starting' || st === 'connecting' || st === 'initializing' || st === 'loading'
      const isTerminalErrorStatus = (st: string | undefined): boolean =>
        st === 'failed' || st === 'error' || st === 'unauthorized' || st === 'auth_required'

      type RawServerRow = {
        name?: unknown
        runtimeStatus?: unknown
        tools?: unknown
        toolsError?: unknown
      }
      let rows: RawServerRow[] = []
      const deadline = Date.now() + 12_000
      let emptyOrMissingAttempts = 0
      while (!this.dead && Date.now() < deadline) {
        const res = (await rpc.request('mcpServerStatus/list', {}, { timeout: 15_000 })) as { data?: RawServerRow[] } | undefined
        rows = Array.isArray(res?.data) ? res.data : []
        const byName = new Map<string, { status?: string; hasErr: boolean }>()
        let anyPending = false
        for (const entry of rows) {
          const name = typeof entry?.name === 'string' ? entry.name.trim() : ''
          if (!name) continue
          const hasErr = typeof entry.toolsError === 'string' && entry.toolsError.trim() !== ''
          const rtStatus = extractRuntimeStatus(entry.runtimeStatus)
          if (!hasErr && isPendingStatus(rtStatus)) anyPending = true
          byName.set(name, { ...(rtStatus ? { status: rtStatus } : {}), hasErr })
        }
        if (!anyPending) {
          if (!this.botRuntime) {
            if (rows.length > 0 || emptyOrMissingAttempts >= 2) break
          } else {
            const reqStatuses = ['anywhere', 'anywhere-memory'].map((reqName) => byName.get(reqName))
            const anyHardErr = reqStatuses.some((s) => s && (s.hasErr || isTerminalErrorStatus(s.status)))
            const allPresent = reqStatuses.every((s) => s !== undefined)
            if (anyHardErr || allPresent) break
            // Allow bounded cold-start retries (~2.4s) when codex app-server has not yet finished registering MCP servers.
            emptyOrMissingAttempts++
            if (emptyOrMissingAttempts >= 12) break
          }
        }
        await new Promise((r) => setTimeout(r, 200))
      }

      const mountedTools: string[] = []
      const mountedMemoryTools: string[] = []
      const mcpServerStatuses: Array<{ name: string; status: string; error?: string; toolCount?: number }> = []
      const seenServers = new Set<string>()
      for (const entry of rows) {
        const name = typeof entry?.name === 'string' ? entry.name.trim() : ''
        if (!name) continue
        seenServers.add(name)
        const toolsObj = extractToolNames(entry.tools)
        const toolsErr = typeof entry.toolsError === 'string' && entry.toolsError.trim() !== '' ? entry.toolsError.trim() : undefined
        const rtStatus = extractRuntimeStatus(entry.runtimeStatus)
        const status = toolsErr
          ? 'failed'
          : (rtStatus ?? (toolsObj.length > 0 ? 'connected' : 'disconnected'))
        mcpServerStatuses.push({ name, status, ...(toolsErr ? { error: toolsErr } : {}), toolCount: toolsObj.length })
        if (name === 'anywhere') {
          for (const tn of toolsObj) mountedTools.push(tn.startsWith('mcp__anywhere__') ? tn : `mcp__anywhere__${tn}`)
        } else if (name === 'anywhere-memory') {
          for (const tn of toolsObj) mountedMemoryTools.push(tn.startsWith('mcp__anywhere-memory__') ? tn : `mcp__anywhere-memory__${tn}`)
        }
      }
      if (this.botRuntime) {
        for (const reqName of ['anywhere', 'anywhere-memory']) {
          if (!seenServers.has(reqName)) {
            mcpServerStatuses.push({ name: reqName, status: 'missing', error: `required MCP server "${reqName}" not registered in codex app-server`, toolCount: 0 })
          }
        }
      }
      const probedNativeTools = this.host.getProbedNativeTools()
      return {
        liveVerified: true,
        isolated: Boolean(this.botRuntime),
        mountedTools,
        mountedMemoryTools,
        ...(probedNativeTools.length > 0 ? { probedNativeTools } : {}),
        mcpServerStatuses,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        liveVerified: true,
        isolated: Boolean(this.botRuntime),
        mountedTools: [],
        mountedMemoryTools: [],
        mcpServerStatuses: [{ name: 'anywhere', status: 'failed', error: msg.slice(0, 400), toolCount: 0 }],
      }
    }
  }

  terminateOnHostClose(): void {
    clearTimeout(this.idleTimer)
    const wasRunning = this.turnId !== undefined || this.promptInFlight
    this.dead = true
    this.turnId = undefined
    this.turnStartAbort?.abort()
    this.turnStartAbort = undefined
    this.server = undefined
    for (const r of this.idWaiters.splice(0)) r(undefined)
    for (const [reqId, fn] of this.pending) {
      this.emit({ kind: 'app_request_cancelled', requestId: reqId })
      fn(undefined)
    }
    this.pending.clear()
    if (wasRunning) {
      this.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
    }
    this.content.clear()
    this.compactedTurns.clear()
    this.cliTooOldNotifiedTurns.clear()
  }

  close(): Promise<void> {
    clearTimeout(this.idleTimer)
    const wasRunning = this.turnId !== undefined || this.promptInFlight
    this.dead = true
    this.turnId = undefined
    this.turnStartAbort?.abort()
    this.turnStartAbort = undefined
    for (const r of this.idWaiters.splice(0)) r(undefined)
    for (const [reqId, fn] of this.pending) {
      this.emit({ kind: 'app_request_cancelled', requestId: reqId })
      fn(undefined)
    }
    this.pending.clear()
    if (wasRunning) {
      this.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
    }
    this.content.clear()
    this.compactedTurns.clear()
    this.cliTooOldNotifiedTurns.clear()
    this.host.forget(this)
    return Promise.resolve()
  }
}

interface CodexHostHooks {
  getSpec?: () => CodexServerSpec
  getCliVersion?: () => string | undefined
  getVersionArgs?: () => readonly string[] | undefined
  getInstallHint?: () => string
  getWithheldCommands?: () => readonly string[] | undefined
  diagnostics?: CliDiagnosticsCollector
  onObservedVersion?: (version: string) => void
  onVersionFreshnessNeeded?: () => void
  isRemote?: boolean
}

const OPTIONAL_SETTINGS_UPDATE_FIELDS = ['sandbox', 'approvalPolicy', 'collaborationMode'] as const

type ThreadSettingsUpdateOutcome =
  | { readonly status: 'applied'; readonly appliedFields: readonly string[]; readonly skippedFields: readonly string[] }
  | { readonly status: 'unsupported' }

/** Shared `codex app-server` host backed by Orca-style refcounted `CodexSharedServerPool`. */
class CodexHost {
  private server: PooledCodexServer | undefined
  private readonly startingBySpecKey = new Map<string, Promise<PooledCodexServer>>()
  private closeGen = 0
  private permSeq = 0
  private readonly attachedServers = new Set<PooledCodexServer>()
  readonly threads = new Set<CodexSession>()
  private readonly leases = new Map<CodexSession, () => void>()
  /** Native sub-agent threads, keyed by thread id: lanes on their parent's emitter (never a second platform session). */
  readonly children = new Map<string, CodexSession>()
  readonly completed = new Set<string>()
  /** Ephemeral side threads (ask / suggestTitle): their notifications never reach a platform session. */
  readonly side = new Map<string, { texts: string[]; done: (status: string, error?: string) => void; server?: PooledCodexServer | undefined }>()
  /** Short-lived hold buffer for unclaimed thread frames (e.g. thread/name/updated before thread/start resolves). */
  private readonly unrouted = new Map<string, Array<{ method: string; params: Record<string, unknown>; at: number }>>()
  private unroutedCount = 0
  private unroutedSweep: NodeJS.Timeout | undefined
  /** Closed / unsubscribed / forked thread ids whose late notifications must be dropped without creating lanes. */
  private readonly retired = new Set<string>()
  private skillsCacheByServer = new WeakMap<PooledCodexServer, Map<string, { skills: CodexSkillEntry[]; fetchedAt: number }>>()
  private modesCache: AgentModeDecl[] | undefined
  private permissionProfilesSupported = false
  private defaultModelCache: string | undefined
  private defaultModelProviderCache: string | undefined
  private catalogModelsCache: ModelInfo[] | undefined
  private serviceTiersByModelCache = new Map<string, readonly string[]>()
  /** Per-server latch: `false` once `thread/settings/update` fails with method-unavailable (`-32601` / `-32600` / `-32602 unknown variant`). */
  private readonly settingsUpdateSupportedByServer = new WeakMap<PooledCodexServer, boolean>()
  /** Per-server latch of optional `thread/settings/update` fields rejected with `-32602` (`sandbox`, `approvalPolicy`, `collaborationMode`). */
  private readonly settingsUpdateUnsupportedFieldsByServer = new WeakMap<PooledCodexServer, Set<string>>()
  /** Per-server latch: `false` once `skills/list` fails with method-unavailable. */
  private readonly skillsListSupportedByServer = new WeakMap<PooledCodexServer, boolean>()
  private readonly observedNativeTools = new Set<string>()
  private readonly capListeners = new Set<() => void>()
  private readonly spec: CodexServerSpec
  private readonly pool: CodexSharedServerPool
  private readonly hooks: CodexHostHooks
  constructor(spec: CodexServerSpec, pool: CodexSharedServerPool, hooks: CodexHostHooks = {}) {
    this.spec = spec
    this.pool = pool
    this.hooks = hooks
  }

  recordDiagnostic(
    code: string,
    level: CliDiagnostic['level'],
    message: string,
    detail?: CliDiagnostic['detail'],
  ): void {
    this.hooks.diagnostics?.record(code, level, message, detail)
  }

  /** Declarative RPC caller with ordered parameter fallback tiers and automatic diagnostic recording. */
  request<T = unknown>(
    method: string,
    tiers: readonly CodexRpcParamTier[],
    opts: CodexRpcFallbackOptions & {
      s?: CodexSession | undefined
      rpc?: JsonRpcPeer | undefined
      fallbackLevel?: CliDiagnostic['level'] | ((ev: CodexRpcFallbackEvent) => CliDiagnostic['level']) | undefined
    } = {},
  ): Promise<CodexRpcFallbackResult<T>> {
    const rpc = opts.rpc ?? this.peer(opts.s)
    return callCodexWithParamFallback<T>(rpc, method, tiers, {
      timeout: opts.timeout,
      signal: opts.signal,
      isFallbackError: opts.isFallbackError,
      onFallback: (ev) => {
        const level = typeof opts.fallbackLevel === 'function'
          ? opts.fallbackLevel(ev)
          : (opts.fallbackLevel ?? 'info')
        this.recordDiagnostic(
          `codex_rpc_fallback:${method}`,
          level,
          `${method} fell back from ${ev.fromLabel} to ${ev.toLabel}: ${errorMessageOf(ev.error).slice(0, 140)}`,
          { method, from: ev.fromLabel, to: ev.toLabel, tierIndex: ev.tierIndex },
        )
        opts.onFallback?.(ev)
      },
    })
  }

  private resolveServerForSession(s?: CodexSession): PooledCodexServer | undefined {
    const sessSrv = s?.rootSession().server
    if (sessSrv !== undefined) return !sessSrv.exited ? sessSrv : undefined
    return this.server && !this.server.exited && !this.server.draining ? this.server : undefined
  }

  isSettingsUpdateSupported(s?: CodexSession): boolean | undefined {
    const srv = this.resolveServerForSession(s)
    return srv ? this.settingsUpdateSupportedByServer.get(srv) : undefined
  }

  clearServerCaches(): void {
    this.modesCache = undefined
    this.permissionProfilesSupported = false
    this.defaultModelCache = undefined
    this.defaultModelProviderCache = undefined
    this.catalogModelsCache = undefined
    this.serviceTiersByModelCache.clear()
    this.skillsCacheByServer = new WeakMap()
  }

  serverCliVersion(): string | undefined {
    return this.server?.cliVersion
  }

  defaultModelProvider(): string | undefined {
    return this.defaultModelProviderCache
  }

  setCatalogSnapshot(
    models: ModelInfo[],
    defaultModel?: string,
    modelProvider?: string,
    serviceTiersByModel?: ReadonlyMap<string, readonly string[]>,
  ): void {
    this.catalogModelsCache = models
    if (defaultModel) this.defaultModelCache = defaultModel
    if (modelProvider) this.defaultModelProviderCache = modelProvider
    this.serviceTiersByModelCache = serviceTiersByModel ? new Map(serviceTiersByModel) : new Map()
  }

  serviceTiersForModel(modelId: string): readonly string[] | undefined {
    return this.serviceTiersByModelCache.get(modelId)
  }

  clampEffortForModel(model: string | undefined, effort: string | undefined): string | undefined {
    if (!effort) return undefined
    const targetModel = model ?? this.defaultModelCache
    const info = targetModel ? this.catalogModelsCache?.find((m) => m.id === targetModel) : undefined
    return clampCodexEffort(effort, info?.efforts, info?.defaultEffort)
  }

  markServerOutdated(): void {
    if (this.server && !this.server.exited) {
      this.server.markOutdated()
    }
    this.server = undefined
    this.startingBySpecKey.clear()
    this.clearServerCaches()
  }

  /** Detach a session from its current server without retiring its `threadId` (used during stuck-writer rotation). */
  detachThread(t: CodexSession): void {
    this.threads.delete(t)
    const oldRel = this.leases.get(t)
    if (oldRel) {
      this.leases.delete(t)
      oldRel()
    }
    t.server = undefined
  }

  private rememberUnsupportedSettingsFields(srv: PooledCodexServer, fields: readonly string[]): void {
    if (fields.length === 0) return
    let set = this.settingsUpdateUnsupportedFieldsByServer.get(srv)
    if (!set) {
      set = new Set<string>()
      this.settingsUpdateUnsupportedFieldsByServer.set(srv, set)
    }
    for (const f of fields) set.add(f)
  }

  /**
   * Attempt `thread/settings/update` on `s`.
   * - Returns `{ status: 'unsupported' }` when the server does not implement `thread/settings/update`.
   * - Throws `ProtocolError('E_MODEL_UNSUPPORTED' | 'E_EFFORT_UNSUPPORTED')` on explicit invalid model/effort rejections.
   * - Strips unsupported optional fields (`sandbox`, `approvalPolicy`, `collaborationMode`) on `-32602` and retries
   *   remaining fields so partial `thread/settings/update` builds never tear down a live session unnecessarily.
   */
  async tryUpdateThreadSettings(s: CodexSession, patch: Record<string, unknown>): Promise<ThreadSettingsUpdateOutcome> {
    if (!s.threadId) return { status: 'unsupported' }
    let srv = this.resolveServerForSession(s)
    if (!srv) {
      srv = await this.ensureServer()
    }
    if (!srv) return { status: 'unsupported' }
    if (this.settingsUpdateSupportedByServer.get(srv) === false) return { status: 'unsupported' }

    const unsupportedSet = this.settingsUpdateUnsupportedFieldsByServer.get(srv)
    const skippedFields: string[] = []
    let activePatch: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(patch)) {
      if (unsupportedSet?.has(k)) {
        skippedFields.push(k)
      } else {
        activePatch[k] = v
      }
    }
    if (Object.keys(activePatch).length === 0) {
      return { status: 'applied', appliedFields: [], skippedFields }
    }

    const detectRejectedOptionalFields = (errMsg: string, current: Record<string, unknown>): string[] => {
      const present = OPTIONAL_SETTINGS_UPDATE_FIELDS.filter((f) => f in current)
      if (present.length === 0) return []
      const explicitlyNamed: string[] = []
      if (present.includes('sandbox') && /\bsandbox\b/i.test(errMsg)) explicitlyNamed.push('sandbox')
      if (present.includes('approvalPolicy') && /\bapprovalPolicy\b|\bapproval_policy\b/i.test(errMsg)) explicitlyNamed.push('approvalPolicy')
      if (present.includes('collaborationMode') && /\bcollaborationMode\b|\bcollaboration_mode\b/i.test(errMsg)) explicitlyNamed.push('collaborationMode')
      return explicitlyNamed.length > 0 ? explicitlyNamed : [...present]
    }

    s.pendingSettingsUpdates += 1
    try {
      while (true) {
        try {
          await srv.rpc.request('thread/settings/update', { threadId: s.threadId, ...activePatch }, { timeout: 15_000 })
          this.settingsUpdateSupportedByServer.set(srv, true)
          return { status: 'applied', appliedFields: Object.keys(activePatch), skippedFields }
        } catch (err) {
          if (isCodexMethodUnavailable(err, 'thread/settings/update')) {
            this.settingsUpdateSupportedByServer.set(srv, false)
            this.recordDiagnostic(
              'codex_rpc_fallback:thread/settings/update',
              'info',
              'thread/settings/update unavailable on this Codex CLI; falling back to per-turn overrides',
              { method: 'thread/settings/update', fallback: 'per-turn' },
            )
            return { status: 'unsupported' }
          }
          const typedErr = classifyCodexSettingsError(err)
          if (typedErr) throw typedErr
          if (isCodexInvalidParams(err)) {
            const msg = errorMessageOf(err)
            const toStrip = detectRejectedOptionalFields(msg, activePatch)
            if (toStrip.length > 0) {
              const nextPatch: Record<string, unknown> = {}
              for (const [k, v] of Object.entries(activePatch)) {
                if (!toStrip.includes(k)) nextPatch[k] = v
              }
              this.rememberUnsupportedSettingsFields(srv, toStrip)
              skippedFields.push(...toStrip)
              this.recordDiagnostic(
                'codex_rpc_fallback:thread/settings/update',
                'warn',
                `thread/settings/update rejected optional field(s) [${toStrip.join(', ')}]; applying via per-turn fallback`,
                { method: 'thread/settings/update', strippedFields: toStrip },
              )
              if (Object.keys(nextPatch).length === 0) {
                return { status: 'applied', appliedFields: [], skippedFields }
              }
              activePatch = nextPatch
              continue
            }
          }
          throw err
        }
      }
    } finally {
      s.pendingSettingsUpdates = Math.max(0, s.pendingSettingsUpdates - 1)
    }
  }

  onCapabilitiesChanged(cb: () => void): () => void {
    this.capListeners.add(cb)
    return () => { this.capListeners.delete(cb) }
  }

  private notifyCapabilitiesChanged(): void {
    for (const cb of [...this.capListeners]) {
      try { cb() } catch { /* listener errors must not disrupt CodexHost */ }
    }
  }

  recordObservedNativeTools(tools: readonly string[]): void {
    const filtered = extractNonMcpNativeTools(tools)
    let changed = false
    for (const tn of filtered) {
      if (!this.observedNativeTools.has(tn)) {
        this.observedNativeTools.add(tn)
        changed = true
      }
    }
    if (changed) this.notifyCapabilitiesChanged()
  }

  getProbedNativeTools(): string[] {
    return [...this.observedNativeTools]
  }

  hasPermissionProfiles(): boolean {
    return this.permissionProfilesSupported
  }

  async listSkills(cwd?: string, forceReload = false, targetSession?: CodexSession): Promise<CodexSkillEntry[]> {
    let srv = this.resolveServerForSession(targetSession)
    if (!srv) {
      try {
        srv = await this.ensureServer()
      } catch {
        return []
      }
    }
    if (!srv) return []
    if (this.skillsListSupportedByServer.get(srv) === false) return []
    const key = cwd ?? ''
    const srvCache = this.skillsCacheByServer.get(srv)
    const cached = srvCache?.get(key)
    if (!forceReload && cached !== undefined && Date.now() - cached.fetchedAt < 60_000) {
      return cached.skills
    }
    try {
      const r = (await srv.rpc.request('skills/list', {
        ...(cwd ? { cwds: [cwd] } : {}),
        ...(forceReload ? { forceReload: true } : {}),
      }, { timeout: 15_000 })) as {
        data?: Array<{ cwd?: unknown; skills?: unknown[] }>
        skills?: unknown[]
      } | undefined
      const rawSkills = Array.isArray(r?.data)
        ? r.data.flatMap((d) => (Array.isArray(d?.skills) ? d.skills : []))
        : Array.isArray(r?.skills)
          ? r.skills
          : []
      const parsed: CodexSkillEntry[] = []
      const seen = new Set<string>()
      for (const raw of rawSkills) {
        const s = recOf(raw)
        if (!s || s.enabled === false) continue
        const name = nonEmptyStr(s.name)?.replace(/^\/+/, '').slice(0, 120)
        if (!name || seen.has(name)) continue
        seen.add(name)
        const iface = recOf(s.interface)
        const desc = nonEmptyStr(s.shortDescription) ?? nonEmptyStr(iface?.shortDescription) ?? (typeof s.description === 'string' ? s.description : '')
        parsed.push({
          name,
          description: desc.slice(0, 2_000),
          ...(nonEmptyStr(s.shortDescription) ? { shortDescription: nonEmptyStr(s.shortDescription) } : {}),
          ...(iface ? { interface: { ...(nonEmptyStr(iface.displayName) ? { displayName: nonEmptyStr(iface.displayName) } : {}), ...(nonEmptyStr(iface.shortDescription) ? { shortDescription: nonEmptyStr(iface.shortDescription) } : {}) } } : {}),
          path: typeof s.path === 'string' ? s.path : '',
          ...(typeof s.scope === 'string' ? { scope: s.scope } : {}),
          ...(typeof s.pluginId === 'string' || s.pluginId === null ? { pluginId: s.pluginId } : {}),
        })
      }
      this.skillsListSupportedByServer.set(srv, true)
      let cacheMap = this.skillsCacheByServer.get(srv)
      if (!cacheMap) {
        cacheMap = new Map()
        this.skillsCacheByServer.set(srv, cacheMap)
      }
      cacheMap.set(key, { skills: parsed, fetchedAt: Date.now() })
      return parsed
    } catch (err) {
      if (isCodexMethodUnavailable(err, 'skills/list')) {
        this.skillsListSupportedByServer.set(srv, false)
      }
      return []
    }
  }

  private async listPermissionProfiles(rpcOverride?: JsonRpcPeer): Promise<CodexPermissionModeId[]> {
    try {
      const rpc = rpcOverride ?? (await this.ensure())
      const r = (await rpc.request('permissionProfile/list', {}, { timeout: 10_000 })) as {
        data?: unknown[]
        profiles?: unknown[]
      } | undefined
      const rawProfiles = Array.isArray(r?.data) ? r.data : Array.isArray(r?.profiles) ? r.profiles : []
      const allowed = new Set<CodexPermissionModeId>()
      for (const raw of rawProfiles) {
        const p = recOf(raw)
        if (!p || p.allowed === false) continue
        const mapped = mapCodexPermissionProfileId(p.id)
        if (mapped) allowed.add(mapped)
      }
      return CODEX_PERMISSION_ORDER.filter((id) => allowed.has(id))
    } catch {
      return []
    }
  }

  async listCollaborationModes(targetSession?: CodexSession): Promise<AgentModeDecl[]> {
    const sessSrv = targetSession?.rootSession().server
    const useMainCache = !sessSrv || sessSrv === this.server
    if (useMainCache && this.modesCache !== undefined) return this.modesCache
    const fallback: AgentModeDecl[] = [
      { id: 'default', label: 'Default' },
      { id: 'plan', label: 'Plan' },
    ]
    try {
      const rpc = sessSrv && !sessSrv.exited ? sessSrv.rpc : await this.ensure()
      const [r, profiles] = await Promise.all([
        (rpc.request('collaborationMode/list', {}, { timeout: 10_000 }) as Promise<{ data?: unknown[]; modes?: unknown[] } | undefined>).catch(() => undefined),
        this.listPermissionProfiles(rpc),
      ])
      const rawModes = Array.isArray(r?.data) ? r.data : Array.isArray(r?.modes) ? r.modes : []
      const collabOut: AgentModeDecl[] = []
      const seen = new Set<string>()
      for (const raw of rawModes) {
        const m = recOf(raw)
        if (!m) continue
        const id = nonEmptyStr(m.mode) ?? nonEmptyStr(m.id)
        if (!id || seen.has(id)) continue
        seen.add(id)
        const label = nonEmptyStr(m.name) ?? nonEmptyStr(m.label) ?? id
        const desc = nonEmptyStr(m.description)
        collabOut.push({ id: id.slice(0, 120), label: label.slice(0, 200), ...(desc ? { description: desc.slice(0, 2_000) } : {}) })
      }
      if (profiles.length > 0) {
        this.permissionProfilesSupported = true
        const unified: AgentModeDecl[] = profiles.map((id) => ({
          id,
          label: CODEX_PERMISSION_PROFILES[id].label,
          description: CODEX_PERMISSION_PROFILES[id].description,
        }))
        const planDecl = collabOut.find((m) => m.id === 'plan')
          ?? { id: 'plan', label: 'Plan', description: 'Read-only exploration and planning mode' }
        unified.push(planDecl)
        if (useMainCache) this.modesCache = unified
        return unified
      }
      const result = collabOut.length > 0 ? collabOut : fallback
      if (useMainCache) this.modesCache = result
      return result
    } catch {
      return fallback
    }
  }

  async listCommandsForCwd(cwd?: string, forceReload = false, targetSession?: CodexSession): Promise<{ commands: SlashCommandDecl[]; modes: AgentModeDecl[] }> {
    const [skills, modes] = await Promise.all([
      this.listSkills(cwd, forceReload, targetSession),
      this.listCollaborationModes(targetSession),
    ])
    const withheld = new Set(
      (this.hooks.getWithheldCommands?.() ?? [])
        .map((c) => c.trim().replace(/^\/+/, '').toLowerCase())
        .filter(Boolean),
    )
    const commands: SlashCommandDecl[] = CODEX_NATIVE_COMMANDS.filter((c) => !withheld.has(c.name.toLowerCase()))
    const seen = new Set(commands.map((c) => c.name))
    for (const s of skills) {
      if (seen.has(s.name) || withheld.has(s.name.toLowerCase())) continue
      seen.add(s.name)
      const scope = mapCodexScope(s.scope, s.pluginId)
      commands.push({
        name: s.name,
        description: s.description,
        source: 'skill',
        ...(scope ? { scope } : {}),
      })
    }
    return { commands, modes }
  }

  private async broadcastCommandsUpdated(): Promise<void> {
    const byCwd = new Map<string, CodexSession[]>()
    for (const t of this.threads) {
      if (t.dead || t.childOf !== undefined) continue
      const key = t.cwd ?? ''
      const list = byCwd.get(key)
      if (list) list.push(t)
      else byCwd.set(key, [t])
    }
    for (const [cwd, sessions] of byCwd) {
      const { commands, modes } = await this.listCommandsForCwd(cwd || undefined, true)
      for (const s of sessions) {
        if (!s.dead) s.emit({ kind: 'commands_updated', commands, modes })
      }
    }
  }

  private async resolveDefaultModel(cwd?: string, targetSession?: CodexSession): Promise<string | undefined> {
    if (this.defaultModelCache) return this.defaultModelCache
    try {
      const srv = targetSession?.rootSession().server
      const rpcOverride = srv && !srv.exited ? srv.rpc : undefined
      const cat = await readCodexModels(this, cwd, rpcOverride)
      const resolved = cat.model ?? cat.models[0]?.id
      if (resolved) this.defaultModelCache = resolved
      return resolved
    } catch {
      return undefined
    }
  }

  async buildCollaborationMode(s: CodexSession, mode: 'plan' | 'default'): Promise<{
    mode: 'plan' | 'default'
    settings: { model: string; reasoning_effort: string | null; developer_instructions: string | null }
  } | undefined> {
    const model = (s.model && s.model !== 'default' ? s.model : undefined) ?? (await this.resolveDefaultModel(s.cwd, s))
    if (!model || model === 'default') return undefined
    const clampedEffort = this.clampEffortForModel(model, s.effort)
    return {
      mode,
      settings: {
        model,
        reasoning_effort: clampedEffort ?? null,
        developer_instructions: s.botRuntime?.systemContract ?? null,
      },
    }
  }

  async applyCollaborationMode(s: CodexSession, mode: 'plan' | 'default'): Promise<void> {
    const prevPlan = s.planMode
    const prevModeId = s.modeId
    const nextModeId = mode === 'plan'
      ? 'plan'
      : (s.lastPermissionModeId && (this.permissionProfilesSupported || Boolean(s.botRuntime)) ? s.lastPermissionModeId : 'default')
    s.planMode = mode === 'plan'
    s.modeId = nextModeId
    const leavingPlan = prevPlan && !s.planMode
    if (leavingPlan) {
      // Leaving plan mode: restore the session's normal sandbox & approval policy on the next turn.
      s.dirtySandbox = true
      s.dirtyApproval = true
    }
    if (s.threadId) {
      const collab = await this.buildCollaborationMode(s, mode)
      const patch: Record<string, unknown> = {}
      if (collab !== undefined) patch.collaborationMode = collab
      if (leavingPlan && s.pendingTurnSandbox) patch.sandbox = s.pendingTurnSandbox
      if (leavingPlan && s.pendingTurnApprovalPolicy) patch.approvalPolicy = s.pendingTurnApprovalPolicy
      if (Object.keys(patch).length > 0) {
        try {
          await this.tryUpdateThreadSettings(s, patch)
        } catch {
          // Best-effort live update; turn/start still passes collaborationMode + restored sandboxPolicy
        }
      }
    }
    if (prevPlan !== s.planMode || prevModeId !== nextModeId) {
      s.emit({ kind: 'mode_changed', planMode: s.planMode, modeId: nextModeId })
    }
  }

  peer(s?: CodexSession): JsonRpcPeer {
    const srv = s?.rootSession().server ?? this.server
    if (srv === undefined || srv.exited) throw new Error('codex app-server is not running')
    return srv.rpc
  }

  private onIdleCallback: (() => void) | undefined

  hasActiveWork(): boolean {
    return this.threads.size > 0 || this.side.size > 0
  }

  setOnIdle(cb: (() => void) | undefined): void {
    this.onIdleCallback = cb
    if (cb && !this.hasActiveWork()) {
      this.onIdleCallback = undefined
      cb()
    }
  }

  private notifyIfIdle(): void {
    if (this.onIdleCallback && !this.hasActiveWork()) {
      const cb = this.onIdleCallback
      this.onIdleCallback = undefined
      cb()
    }
  }

  /** Execute a one-shot RPC while holding a pool lease so idle-stop or draining cannot kill the server mid-flight. */
  async withServerLease<T>(tag: string, fn: (rpc: JsonRpcPeer, srv: PooledCodexServer) => Promise<T>): Promise<T> {
    const srv = await this.ensureServer({ allowDraining: false })
    const release = srv.acquireLease(`${tag}-${randomUUID()}`)
    try {
      return await fn(srv.rpc, srv)
    } finally {
      release()
    }
  }

  private isServerBinaryStale(srv: PooledCodexServer, activeSpec: CodexServerSpec): boolean {
    if (this.hooks.isRemote || !srv.binaryFingerprint) return false
    const envPath = getEnvPathValue(activeSpec.env)
    const candidates = activeSpec.commandCandidates && activeSpec.commandCandidates.length > 0
      ? activeSpec.commandCandidates
      : [activeSpec.command]
    const extraDirs = activeSpec.extraSearchDirs ?? []
    let bin: string | undefined
    for (const cmd of candidates) {
      bin = envPath !== undefined ? findExecutable(cmd, envPath, extraDirs) : undefined
      if (!bin && (envPath === undefined || activeSpec.isolatedEnv)) {
        bin = findExecutable(cmd, undefined, extraDirs)
      }
      if (bin) break
    }
    if (!bin) return false
    const info = computeSpecBinaryFingerprintInfo(bin, activeSpec.args)
    if (info.dynamicShim) {
      const baseStamp = srv.binaryFingerprint.split('|ver=')[0]
      if (info.stamp !== undefined && baseStamp !== info.stamp) return true
      const activeVer = this.hooks.getCliVersion?.()
      if (activeVer && srv.cliVersion && activeVer !== srv.cliVersion) return true
      return false
    }
    return info.stamp !== undefined && info.stamp !== srv.binaryFingerprint
  }

  private async isDynamicShimVersionStale(srv: PooledCodexServer, activeSpec: CodexServerSpec): Promise<boolean> {
    if (this.hooks.isRemote || !srv.binaryFingerprint) return false
    const candidates = activeSpec.commandCandidates && activeSpec.commandCandidates.length > 0
      ? activeSpec.commandCandidates
      : [activeSpec.command]
    const envPath = getEnvPathValue(activeSpec.env)
    const extraDirs = activeSpec.extraSearchDirs
    let bin: string | undefined
    for (const cmd of candidates) {
      bin = findExecutable(cmd, envPath, extraDirs)
      if (!bin && (envPath === undefined || activeSpec.isolatedEnv)) {
        bin = findExecutable(cmd, undefined, extraDirs)
      }
      if (bin) break
    }
    if (!bin) return false
    const info = computeSpecBinaryFingerprintInfo(bin, activeSpec.args)
    if (!info.dynamicShim) return false
    const probed = await probeCliVersion({
      agentId: 'codex',
      executable: bin,
      ...(this.hooks.getVersionArgs?.() ? { versionArgs: this.hooks.getVersionArgs() } : {}),
      ...(activeSpec.env && !activeSpec.isolatedEnv ? { env: activeSpec.env } : {}),
      timeoutMs: 1_500,
    }).catch(() => undefined)
    if (!probed?.ok || !probed.parsedVersion) return false
    const srvVer = srv.cliVersion ?? srv.binaryFingerprint.split('|ver=')[1]
    return Boolean(srvVer && probed.parsedVersion !== srvVer)
  }

  async ensureServer(opts?: { allowDraining?: boolean; specOverride?: CodexServerSpec }): Promise<PooledCodexServer> {
    const allowDraining = opts?.allowDraining === true
    const activeSpec = opts?.specOverride ?? (this.hooks.getSpec ? this.hooks.getSpec() : this.spec)
    const expectedSpecKey = codexSpecKey(activeSpec)
    const cur = this.server
    if (cur !== undefined && !cur.exited) {
      if (
        !allowDraining
        && (this.isServerBinaryStale(cur, activeSpec) || await this.isDynamicShimVersionStale(cur, activeSpec))
      ) {
        cur.markOutdated()
      }
      if (!cur.exited && cur.specKey === expectedSpecKey && (allowDraining || !cur.draining)) {
        return cur
      }
    }
    if (!allowDraining) {
      for (const attached of [...this.attachedServers]) {
        if (attached.exited || attached.specKey !== expectedSpecKey) continue
        if (this.isServerBinaryStale(attached, activeSpec) || await this.isDynamicShimVersionStale(attached, activeSpec)) {
          attached.markOutdated()
          continue
        }
        if (!attached.draining && !attached.exited) {
          this.server = attached
          return attached
        }
      }
    }
    const existingStart = this.startingBySpecKey.get(expectedSpecKey)
    if (existingStart) {
      return existingStart
    }
    const p = this.start(activeSpec).finally(() => {
      if (this.startingBySpecKey.get(expectedSpecKey) === p) {
        this.startingBySpecKey.delete(expectedSpecKey)
      }
    })
    this.startingBySpecKey.set(expectedSpecKey, p)
    return p
  }

  async ensure(opts?: { allowDraining?: boolean; specOverride?: CodexServerSpec }): Promise<JsonRpcPeer> {
    return (await this.ensureServer(opts)).rpc
  }

  private async start(activeSpec: CodexServerSpec): Promise<PooledCodexServer> {
    const genAtStart = this.closeGen
    const prevServer = this.server
    const srv = await this.pool.acquire(activeSpec, {
      onNotification: (m, p) => this.onNotice(m, p),
      onRequest: (m, p) => this.onRequest(m, p),
      onExit: (err) => {
        this.attachedServers.delete(srv)
        const isCurrent = this.server === srv
        if (isCurrent) {
          this.server = undefined
          this.clearServerCaches()
        }
        const affected = [...this.threads].filter((t) => t.server === srv || t.server === undefined)
        for (const t of affected) {
          const rel = this.leases.get(t)
          if (rel) { this.leases.delete(t); rel() }
        }
        const affectedChildren = [...this.children.values()].filter((c) => affected.includes(c.rootSession()))
        for (const t of [...affected, ...affectedChildren]) {
          const wasRunning = t.turnId !== undefined
          t.dead = true
          t.turnId = undefined
          for (const [reqId, fn] of t.pending) {
            t.emit({ kind: 'app_request_cancelled', requestId: reqId })
            fn(undefined)
          }
          t.pending.clear()
          if (wasRunning) {
            t.emit({ kind: 'turn_ended', outcome: { kind: 'failed', failure: 'runtime_exited', reason: err.message } })
          }
          t.emit({ kind: 'exited', code: null, reason: err.message })
        }
        for (const t of affected) this.threads.delete(t)
        for (const c of affectedChildren) {
          if (c.threadId) this.children.delete(c.threadId)
        }
        for (const [sideId, sideEntry] of [...this.side.entries()]) {
          if (sideEntry.server === srv) {
            this.side.delete(sideId)
            sideEntry.done('failed', err.message)
          }
        }
        if (this.server === undefined && this.threads.size === 0) {
          this.clearUnrouted()
          this.retired.clear()
          this.completed.clear()
          for (const s of this.side.values()) s.done('failed', err.message)
          this.side.clear()
        }
        this.notifyIfIdle()
      },
    }, {
      cliVersion: this.hooks.getCliVersion?.(),
      probeColdVersion: true,
      versionArgs: this.hooks.getVersionArgs?.(),
    })
    if (this.closeGen !== genAtStart) {
      srv.detach()
      throw new Error('codex host closed')
    }
    for (const old of [...this.attachedServers]) {
      if (old.exited) this.attachedServers.delete(old)
    }
    this.attachedServers.add(srv)
    if (prevServer !== undefined && prevServer !== srv) {
      this.clearServerCaches()
    }
    this.server = srv
    if (srv.cliVersion) {
      this.hooks.onObservedVersion?.(srv.cliVersion)
    }
    this.recordObservedNativeTools(['shell', 'apply_patch', 'web_search'])
    return srv
  }

  trackThread(t: CodexSession, srvOverride?: PooledCodexServer): void {
    this.threads.add(t)
    const srv = srvOverride ?? this.server
    if (srv && !srv.exited && !this.leases.has(t)) {
      t.server = srv
      this.leases.set(t, srv.acquireLease(t.sessionId))
    }
  }

  private byThreadId(id: unknown): CodexSession | undefined {
    if (typeof id !== 'string' || id === '') return undefined
    for (const t of this.threads) if (!t.dead && t.threadId === id) return t
    const child = this.children.get(id)
    return child && !child.dead ? child : undefined
  }

  private holdUnrouted(threadId: string, method: string, params: Record<string, unknown>): void {
    if (this.retired.has(threadId)) return
    let bucket = this.unrouted.get(threadId)
    if (bucket === undefined) { bucket = []; this.unrouted.set(threadId, bucket) }
    bucket.push({ method, params, at: Date.now() })
    this.unroutedCount += 1
    while (this.unroutedCount > MAX_UNROUTED_FRAMES) {
      const oldestKey = this.unrouted.keys().next().value as string | undefined
      if (oldestKey === undefined) { this.unroutedCount = 0; break }
      const dropped = this.unrouted.get(oldestKey)
      this.unrouted.delete(oldestKey)
      this.unroutedCount -= dropped?.length ?? 0
    }
    if (this.unroutedSweep === undefined) {
      this.unroutedSweep = setTimeout(() => this.sweepUnrouted(), UNROUTED_TTL_MS)
      this.unroutedSweep.unref?.()
    }
  }

  private takeUnrouted(threadId: string): Array<{ method: string; params: Record<string, unknown> }> {
    const bucket = this.unrouted.get(threadId)
    if (bucket === undefined) return []
    this.unrouted.delete(threadId)
    this.unroutedCount = Math.max(0, this.unroutedCount - bucket.length)
    return bucket
  }

  private sweepUnrouted(): void {
    this.unroutedSweep = undefined
    const cutoff = Date.now() - UNROUTED_TTL_MS
    for (const [id, bucket] of this.unrouted) {
      if ((bucket[0]?.at ?? 0) <= cutoff) {
        this.unrouted.delete(id)
        this.unroutedCount = Math.max(0, this.unroutedCount - bucket.length)
      }
    }
    if (this.unrouted.size > 0) {
      this.unroutedSweep = setTimeout(() => this.sweepUnrouted(), UNROUTED_TTL_MS)
      this.unroutedSweep.unref?.()
    }
  }

  private clearUnrouted(): void {
    if (this.unroutedSweep !== undefined) { clearTimeout(this.unroutedSweep); this.unroutedSweep = undefined }
    this.unrouted.clear()
    this.unroutedCount = 0
  }

  /** Mark a thread id as retired (closed, unsubscribed side thread, or forked root) so late frames are ignored. */
  retireThread(threadId: string): void {
    this.takeUnrouted(threadId)
    this.retired.add(threadId)
    while (this.retired.size > MAX_RETIRED_THREADS) {
      const oldest = this.retired.values().next().value as string | undefined
      if (oldest === undefined) break
      this.retired.delete(oldest)
    }
  }

  /** Claim a root conversation thread opened via `thread/start` or `thread/resume` and replay any early buffered frames. */
  claimRootThread(s: CodexSession, threadId: string): void {
    this.retired.delete(threadId)
    s.setThread(threadId)
    const buffered = this.takeUnrouted(threadId).filter((f) => f.method !== 'thread/started')
    if (buffered.length > 0) {
      // Defer replay one turn so callers of `await adapter.open(...)` attach `s.onEvent(...)` first.
      setImmediate(() => {
        if (s.dead) return
        for (const f of buffered) this.onNotice(f.method, f.params)
      })
    }
  }

  /** Claim an ephemeral side thread (`askSide` / `suggestTitle`) and drain any early buffered frames into the side collector. */
  claimSideThread(threadId: string, entry: { texts: string[]; done: (status: string, error?: string) => void; server?: PooledCodexServer | undefined }): void {
    this.retired.delete(threadId)
    this.side.set(threadId, entry)
    for (const f of this.takeUnrouted(threadId)) {
      if (f.method !== 'thread/started') this.onSideNotice(f.method, f.params)
    }
  }

  /**
   * Register a verified Codex sub-agent child thread under an EXPLICIT owning parent session.
   * Never guesses a parent from unrelated sessions on the shared app-server.
   */
  private ensureChild(threadId: string, parent: CodexSession, meta?: { name?: string }): CodexSession | undefined {
    if (threadId === '' || threadId === parent.threadId) return undefined
    if (this.side.has(threadId)) return undefined
    for (const root of this.threads) if (root.threadId === threadId) return undefined
    const existing = this.children.get(threadId)
    if (existing !== undefined) {
      if (meta?.name !== undefined) {
        const root = existing.rootSession()
        const rec = root.childCatalog.get(threadId)
        if (rec !== undefined && rec.name === undefined) rec.name = meta.name
      }
      return existing
    }
    this.retired.delete(threadId)
    const path = [...parent.agentPath, threadId]
    const child = new CodexSession(parent.sessionId, this, 0, { emitter: parent.emitter, path, childOf: parent })
    child.threadId = threadId
    child.cwd = parent.cwd
    const root = parent.rootSession()
    const parentId = parent.threadId ?? parent.sessionId
    const existingRec = root.childCatalog.get(threadId)
    root.childCatalog.set(threadId, {
      ...(meta?.name !== undefined ? { name: meta.name } : existingRec?.name !== undefined ? { name: existingRec.name } : {}),
      parentId,
      depth: path.length,
      status: 'running',
    })
    child.spawnCallId = `spawn:${threadId}`
    this.children.set(threadId, child)
    const parentOwnerId = parent.childOf !== undefined ? (parent.threadId ?? parent.sessionId) : parent.sessionId
    // Display/navigation row for native sub-agent spawn (locale-neutral title; UI handles localization).
    // Emit spawn tool, session_linked, and task_started on `parent`'s path so `web-bridge` prefixes
    // `task_started.toolCallId` identically to `tool_call_started.callId` (`parentCallId` matches cleanly at every depth).
    parent.emit({ kind: 'tool_call_started', callId: child.spawnCallId, tool: 'subagent.spawn', toolKind: 'other', title: 'Subagent', input: JSON.stringify({ child: threadId, receivers: [threadId] }) })
    parent.emit({ kind: 'session_linked', parent: parentOwnerId, child: threadId, via: 'tool_call' })
    parent.emit({
      kind: 'task_started', taskId: threadId, taskType: 'agent', childSessionId: threadId, background: true, stoppable: true, toolCallId: child.spawnCallId,
      ...(meta?.name !== undefined ? { description: meta.name.slice(0, 200) } : {}),
      ...(parent.model ? { model: parent.model } : {}),
      ...(parent.effort ? { effort: parent.effort } : {}),
      ...(parent.cwd ? { cwd: parent.cwd } : {}),
    })
    root.tasks.add(threadId)
    // Replay any child frames that raced ahead of the explicit parent announcement.
    for (const f of this.takeUnrouted(threadId)) {
      if (f.method !== 'thread/started') this.onNotice(f.method, f.params)
    }
    return child
  }

  private endChild(threadId: string, status: 'completed' | 'failed' | 'stopped', remove = false): void {
    const child = this.children.get(threadId)
    if (child === undefined) return
    const root = child.rootSession()
    root.tasks.delete(threadId)
    const rec = root.childCatalog.get(threadId)
    if (rec !== undefined) rec.status = status === 'completed' ? 'done' : status
    const owner = child.childOf ?? child
    if (!child.taskEnded) {
      child.taskEnded = true
      owner.emit({ kind: 'task_updated', taskId: threadId, status })
      owner.emit({ kind: 'task_ended', taskId: threadId, status })
    }
    this.endSpawnTool(child, status)
    if (remove) {
      child.dead = true
      this.children.delete(threadId)
      this.retireThread(threadId)
    }
  }

  /** Stop one live Codex subagent child thread via `turn/interrupt` and mark its task stopped. */
  async stopChildThread(threadId: string, ownerRoot?: CodexSession): Promise<boolean> {
    const child = this.children.get(threadId)
    if (child === undefined || child.dead || child.taskEnded) return false
    if (ownerRoot !== undefined && child.rootSession() !== ownerRoot) return false
    const srv = ownerRoot?.server ?? this.server
    if (srv === undefined || srv.exited) return false
    await srv.rpc.request('turn/interrupt', {
      threadId,
      ...(child.turnId !== undefined ? { turnId: child.turnId } : {}),
    }, { timeout: 10_000 }).catch(() => undefined)
    this.endChild(threadId, 'stopped')
    return true
  }

  /** Close the synthetic parent tool row once; turn/end, subAgentActivity, and thread/close can all report the child. */
  private endSpawnTool(child: CodexSession, status: 'completed' | 'failed' | 'stopped'): void {
    if (child.spawnEnded || child.spawnCallId === undefined || child.childOf === undefined) return
    child.spawnEnded = true
    child.childOf.emit({ kind: 'tool_call_ended', callId: child.spawnCallId, result: status === 'completed' ? 'ok' : 'failed', content: status === 'failed' ? [{ type: 'text', text: 'subagent failed' }] : [] })
  }

  private onSideNotice(method: string, p: Record<string, unknown>): boolean {
    const tid = nonEmptyStr(p.threadId) ?? nonEmptyStr(recOf(p.thread)?.id)
    const side = tid !== undefined ? this.side.get(tid) : undefined
    if (side === undefined) return false
    if (method === 'item/completed') {
      const item = (p.item ?? {}) as Record<string, unknown>
      if (item.type === 'agentMessage' || item.type === 'agent_message') {
        const text = extractCodexItemText(item)
        if (text !== '') side.texts.push(text)
      }
    } else if (method === 'turn/completed') {
      const turn = (p.turn ?? {}) as { status?: string; error?: { message?: string } }
      side.done(turn.status ?? 'completed', turn.error?.message)
    }
    return true
  }

  private onNotice(method: string, p: Record<string, unknown> | undefined): void {
    if (p === undefined) return
    if (this.onSideNotice(method, p)) return
    if (method === 'thread/started') {
      const th = recOf(p.thread) ?? {}
      const id = nonEmptyStr(th.id) ?? nonEmptyStr(p.threadId)
      if (id === undefined || this.byThreadId(id) !== undefined || this.side.has(id) || this.retired.has(id)) return
      // ONLY register a child when the Thread payload explicitly declares an owned parent subagent lineage.
      // Root opens, forks, ephemeral side threads (suggestTitle / askSide), and compact/review threads are NEVER children.
      const sub = codexSubagentMetaFromThread(th)
      if (sub === undefined) return
      const parent = this.byThreadId(sub.parentThreadId)
      if (parent !== undefined) this.ensureChild(id, parent, sub.name !== undefined ? { name: sub.name } : undefined)
      return
    }
    if (method === 'thread/closed' || method === 'thread/archived') {
      const id = nonEmptyStr(p.threadId) ?? nonEmptyStr(recOf(p.thread)?.id)
      if (id !== undefined) {
        if (this.children.has(id)) this.endChild(id, method === 'thread/closed' ? 'completed' : 'stopped', true)
        else this.takeUnrouted(id)
      }
      return
    }
    if (method === 'skills/changed') {
      this.skillsCacheByServer = new WeakMap()
      void this.broadcastCommandsUpdated()
      return
    }
    const tid = nonEmptyStr(p.threadId) ?? nonEmptyStr(recOf(p.thread)?.id)
    const t = tid !== undefined ? this.byThreadId(tid) : undefined
    if (t === undefined) {
      // Never promote an unknown thread on the shared app-server to a subagent; buffer briefly until claimed.
      if (tid !== undefined && !this.retired.has(tid)) this.holdUnrouted(tid, method, p)
      return
    }
    // A late item from a completed/replaced turn must not append to the next
    // turn or change its state. Token-usage notices may not name a turn.
    if (typeof p.turnId === 'string' && this.completed.has(p.turnId)) return
    if (typeof p.turnId === 'string' && t.turnId !== undefined && p.turnId !== t.turnId) return
    const item = (p.item ?? {}) as Record<string, unknown>
    switch (method) {
      case 'turn/started': {
        const id = (p.turn as { id?: unknown } | undefined)?.id
        if (typeof id !== 'string' || this.completed.has(id) || t.notifiedTurnId === id) break
        t.turnId = id; t.notifiedTurnId = id; t.content.begin(id)
        if (t.childOf !== undefined && t.threadId !== undefined) {
          t.taskEnded = false
          const rec = t.rootSession().childCatalog.get(t.threadId)
          if (rec !== undefined) rec.status = 'running'
        }
        const startedDraft = t.emit({ kind: 'turn_started' })
        if (t.childOf === undefined) t.turnStartedAtMs = startedDraft.receivedAt
        break
      }
      case 'item/agentMessage/delta':
      case 'item/plan/delta':
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        for (const body of t.content.delta(method, p)) t.emit(body)
        break
      case 'thread/compacted': {
        const compKey = typeof p.turnId === 'string' && p.turnId !== '' ? p.turnId : (t.turnId ?? '__no_turn__')
        if (!t.compactedTurns.has(compKey)) {
          t.compactedTurns.add(compKey)
          if (t.compactedTurns.size > 500) {
            const oldest = t.compactedTurns.values().next().value
            if (oldest !== undefined) t.compactedTurns.delete(oldest)
          }
          t.emit({ kind: 'compaction_ended', outcome: 'completed' })
        }
        break
      }
      case 'error': {
        const errObj = recOf(p.error)
        const errInfo = parseCodexErrorInfo(errObj)
        const turnKey = typeof p.turnId === 'string' && p.turnId !== '' ? p.turnId : (t.turnId ?? '__no_turn__')
        const tooOld = extractCliTooOldModel(errObj)
        if (tooOld.matched) {
          this.hooks.onVersionFreshnessNeeded?.()
          if (!t.cliTooOldNotifiedTurns.has(turnKey)) {
            t.cliTooOldNotifiedTurns.add(turnKey)
            if (t.cliTooOldNotifiedTurns.size > 500) {
              const oldest = t.cliTooOldNotifiedTurns.values().next().value
              if (oldest !== undefined) t.cliTooOldNotifiedTurns.delete(oldest)
            }
            const curVer = this.hooks.getCliVersion?.() ?? this.serverCliVersion()
            const installHint = this.hooks.getInstallHint?.() ?? CODEX_INSTALL_HINT
            const modelDesc = tooOld.model ? `Model "${tooOld.model}"` : 'The selected model'
            const verSuffix = curVer ? ` (installed Codex CLI: ${curVer})` : ''
            t.emit({
              kind: 'notice',
              tone: 'error',
              code: 'E_CLI_VERSION_UNSUPPORTED',
              text: clampChars(`${modelDesc} requires a newer version of Codex CLI${verSuffix}. Upgrade via: ${installHint}`, 2_000),
              details: {
                ...(tooOld.model ? { model: tooOld.model } : {}),
                ...(curVer ? { installedVersion: curVer } : {}),
                upgradeHint: installHint,
              },
            })
          }
        } else if (errInfo?.kind === 'modelNotFound') {
          this.hooks.onVersionFreshnessNeeded?.()
          if (p.willRetry !== true) {
            const rawMsg = typeof errObj?.message === 'string' ? unwrapCodexApiErrorMessage(errObj.message) : 'Requested Codex model was not found'
            t.emit({
              kind: 'notice',
              tone: 'warn',
              code: 'E_MODEL_UNSUPPORTED',
              text: clampChars(rawMsg, 2_000),
            })
          }
        }
        break
      }
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta':
        if (typeof p.itemId === 'string' && t.activeCalls.has(p.itemId) && typeof p.delta === 'string') {
          t.emit({
            kind: 'tool_call_progress',
            callId: p.itemId,
            outputDelta: boundText(p.delta, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text,
          })
        }
        break
      case 'turn/plan/updated':
        if (Array.isArray(p.plan)) t.emit({ kind: 'plan', entries: p.plan.slice(0, 200).map((step: unknown) => {
          const entry = step as { step?: unknown; status?: unknown }
          return { text: typeof entry?.step === 'string' ? entry.step.slice(0, 2000) : '', status: entry?.status === 'completed' ? 'done' : entry?.status === 'inProgress' ? 'running' : 'pending' }
        }) })
        break
      case 'item/started':
      case 'item/completed': {
        const type = String(item.type ?? '')
        const done = method === 'item/completed'
        const id = String(item.id ?? p.itemId ?? '')
        if (type === 'agentMessage' || type === 'agent_message' || type === 'reasoning' || type === 'plan') {
          if (done) for (const body of t.content.complete(item)) t.emit(body)
          // `request_user_input_async` (the tool stronger models pick) is NOT an app-server request: Codex attaches the
          // questions to the agentMessage item (`questions:[{title,options}]`, `delivery:"async"`) and the user answers with a
          // normal next message. Surface it as the platform's own question event so the same card renders as every other agent.
          const raw = Array.isArray(item.questions) ? (item.questions as Array<Record<string, unknown>>) : []
          if (raw.length > 0) t.announceAsyncQuestions(id, raw)
        }
        else if (type.replace(/[_-]/g, '').toLowerCase() === 'collabagenttoolcall' || type.replace(/[_-]/g, '').toLowerCase() === 'collabtoolcall') {
          // Native Codex collaboration/sub-agent tool item (app-server names it collabAgentToolCall; older/codex exec emits
          // collab_tool_call). Display/navigation only: the app-server still performs spawn/wait itself. Keeping the item
          // here preserves the task prompt and child thread mapping that would otherwise disappear from the UI.
          const callId = String(item.id ?? p.itemId ?? id)
          const tool = String(item.tool ?? 'collab')
          const statesObj = (recOf(item.agents_states) ?? recOf(item.agentsStates) ?? {})
          const receiverList = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : []
          const singleReceiver = (v: unknown): string[] => typeof v === 'string' && v.trim() !== '' ? [v.trim()] : []
          const explicitReceivers = [...new Set([
            ...receiverList(item.receiver_thread_ids), ...receiverList(item.receiverThreadIds),
            ...receiverList(item.new_thread_ids), ...receiverList(item.newThreadIds),
            ...singleReceiver(item.receiver_thread_id), ...singleReceiver(item.receiverThreadId),
            ...singleReceiver(item.new_thread_id), ...singleReceiver(item.newThreadId),
            ...singleReceiver(item.agent_id), ...singleReceiver(item.agentId),
            ...singleReceiver(item.thread_id), ...singleReceiver(item.threadId),
            ...Object.keys(statesObj),
          ])].filter((rid) => {
            if (rid === t.threadId) return false
            const st = recOf(statesObj[rid])
            return st?.status !== 'notFound'
          })
          // Codex often sends `wait` with no receivers (it waits on "any"): attribute it to this thread's live children so the
          // row names the sub-agents it is actually waiting for instead of showing an unlinked wait.
          const liveChildren = [...this.children.entries()].filter(([, c]) => c.childOf === t && !c.taskEnded).map(([cid]) => cid)
          const receivers = explicitReceivers.length === 0 && /wait/i.test(tool) ? liveChildren : explicitReceivers
          const prompt = typeof item.prompt === 'string' ? item.prompt : typeof item.task === 'string' ? item.task : undefined
          const cModel = typeof item.model === 'string' && item.model !== '' ? item.model : undefined
          const cEffort = typeof item.reasoningEffort === 'string' && item.reasoningEffort !== '' ? item.reasoningEffort : typeof item.reasoning_effort === 'string' ? item.reasoning_effort : undefined
          const input = boundText(
            JSON.stringify({ tool, ...(prompt !== undefined ? { prompt } : {}), ...(cModel ? { model: cModel } : {}), ...(cEffort ? { effort: cEffort } : {}), receivers }),
            DEFAULT_TOOL_OUTPUT_MAX_BYTES,
            { mode: 'head' },
          ).text
          const isCloseTool = /close|kill|stop|terminate/i.test(tool)
          const isResumeOrSend = /resume|send|interact/i.test(tool)
          const itemFailed = item.status === 'failed' || item.status === 'interrupted'
          if (!done) {
            if (!t.announced.has(callId)) {
              t.announced.add(callId)
              t.emit({ kind: 'tool_call_started', callId, tool: `collab.${tool}`, toolKind: 'other', input })
            }
            if (!isCloseTool) {
              for (const child of receivers) {
                if (!this.retired.has(child) || isResumeOrSend) this.ensureChild(child, t)
              }
            }
          } else {
            if (!t.announced.has(callId)) {
              t.announced.add(callId)
              t.emit({ kind: 'tool_call_started', callId, tool: `collab.${tool}`, toolKind: 'other', input })
            } else {
              // Emit updated input so receivers / prompt / model populated only at completion reach the UI.
              t.emit({ kind: 'tool_call_input', callId, input })
            }
            t.announced.delete(callId)
            const collabOut = item.agents_states !== undefined || item.agentsStates !== undefined
              ? boundText(JSON.stringify(item.agents_states ?? item.agentsStates), DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text
              : undefined
            t.emit({ kind: 'tool_call_ended', callId, result: itemFailed ? 'failed' : 'ok', content: collabOut !== undefined ? [{ type: 'text', text: collabOut }] : [] })
            if (isCloseTool) {
              // Never revive closed/retired children; settle any still-tracked active child to stopped.
              if (!itemFailed) {
                for (const child of receivers) {
                  if (this.children.has(child)) this.endChild(child, 'stopped', false)
                }
              }
            } else if (!itemFailed) {
              // A completed spawn can name receivers for the first time at completion: register them explicitly,
              // without resurrecting already-retired children on `wait`.
              for (const child of receivers) {
                if (!this.retired.has(child) || isResumeOrSend) {
                  this.ensureChild(child, t)
                  const stRaw = String(recOf(statesObj[child])?.status ?? '').toLowerCase()
                  if (stRaw === 'completed' || stRaw === 'done') this.endChild(child, 'completed', false)
                  else if (stRaw === 'failed' || stRaw === 'errored' || stRaw === 'error') this.endChild(child, 'failed', false)
                  else if (stRaw === 'shutdown' || stRaw === 'stopped' || stRaw === 'cancelled' || stRaw === 'interrupted') this.endChild(child, 'stopped', false)
                }
              }
              // The spawn item carries the task prompt; attach it to the child lane so the UI can show what was delegated.
              if (prompt !== undefined || cModel !== undefined) for (const child of receivers) t.emit({ kind: 'task_updated', taskId: child, ...(prompt !== undefined ? { description: prompt.slice(0, 500) } : {}), ...(cModel ? { model: cModel } : {}), ...(cEffort ? { effort: cEffort } : {}), ...(t.cwd ? { cwd: t.cwd } : {}) })
            }
          }
        }
        else if (type === 'subAgentActivity') {
          // Newer app-servers report child activity as its own item (started | interacted | interrupted | completed) instead of
          // a spawnAgent collab call. Ignore root-self announcements (`agentPath: '/root'` or `agentThreadId === t.threadId`).
          const child = nonEmptyStr(item.agentThreadId)
          const name = nonEmptyStr(item.agentPath)
          if (child !== undefined && child !== t.threadId && !isCodexRootAgentPath(name)) {
            this.ensureChild(child, t, name !== undefined ? { name } : undefined)
            const m = typeof item.model === 'string' && item.model !== '' ? item.model : undefined
            const e = typeof item.reasoningEffort === 'string' && item.reasoningEffort !== '' ? item.reasoningEffort : undefined
            if (name !== undefined) {
              const owner = t.rootSession()
              const rec = owner.childCatalog.get(child)
              if (rec !== undefined) rec.name = name
            }
            if (m !== undefined || e !== undefined || name !== undefined) t.emit({ kind: 'task_updated', taskId: child, ...(name ? { description: name.slice(0, 200) } : {}), ...(m ? { model: m } : {}), ...(e ? { effort: e } : {}), ...(t.cwd ? { cwd: t.cwd } : {}) })
            if (done && item.kind === 'completed') this.endChild(child, 'completed', false)
            else if (done && item.kind === 'interrupted') this.endChild(child, 'stopped', false)
          }
        }
        else if (type === 'commandExecution' || type === 'fileChange' || type === 'mcpToolCall' || type === 'webSearch') {
          if (type === 'commandExecution') this.recordObservedNativeTools(['shell'])
          else if (type === 'fileChange') this.recordObservedNativeTools(['apply_patch'])
          else if (type === 'webSearch') this.recordObservedNativeTools(['web_search'])
          // fileChange carries its payload in `changes: [{path,kind,diff}]`, not in command/path/arguments. Without this
          // the UI showed an edit with no path, no args and no output (the file was written but invisible).
          const changes = type === 'fileChange' && Array.isArray(item.changes)
            ? (item.changes as Array<{ path?: unknown; kind?: unknown; diff?: unknown }>) : []
          const kindOf = (v: unknown): string => typeof v === 'string' ? v : v && typeof v === 'object' ? (Object.keys(v as Record<string, unknown>)[0] ?? 'update') : String(v ?? 'update')
          const input = changes.length > 0
            ? boundText(JSON.stringify({ changes: changes.map((c) => ({ path: String(c.path ?? ''), kind: kindOf(c.kind), diff: String(c.diff ?? '') })) }), DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head' }).text
            : toolItemInput(item)
          const locations = changes.map((c) => ({ path: String(c.path ?? '') })).filter((x) => x.path !== '')
          const toolKind = type === 'commandExecution' ? 'shell' : type === 'webSearch' ? 'web_search' : type
          // mcpToolCall names the real server/tool in `server`/`tool`; keep them so the UI shows "MCP · server" and the tool.
          const mcpServer = type === 'mcpToolCall' && typeof item.server === 'string' && item.server !== '' ? item.server : undefined
          const mcpTool = type === 'mcpToolCall' && typeof item.tool === 'string' && item.tool !== '' ? item.tool : undefined
          const rawKindHint = type === 'commandExecution' ? 'run' : type === 'fileChange' ? 'edit' : type === 'webSearch' ? 'web' : undefined
          const canon = canonicalizeToolStart(mcpTool ?? toolKind, input, { server: mcpServer, hintKind: rawKindHint }, locations)
          // Only real arguments: the complete `item` (id/type/timestamps) is never the input.
          const started = {
            kind: 'tool_call_started' as const,
            callId: id,
            tool: mcpTool ?? (type === 'webSearch' ? 'search' : toolKind),
            ...(canon.server !== undefined ? { server: canon.server } : {}),
            ...(canon.toolName !== undefined ? { toolName: canon.toolName } : {}),
            toolKind: type === 'webSearch' ? 'web' as const : type === 'commandExecution' ? 'run' as const : type === 'fileChange' ? 'edit' as const : canon.toolKind,
            ...(canon.title !== undefined ? { title: canon.title } : {}),
            ...(input !== undefined ? { input } : {}),
            ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
          }
          if (!done) {
            t.activeCalls.add(id)
            if (!t.announced.has(id)) { t.announced.add(id); t.emit(started) }
          } else {
            t.activeCalls.delete(id)
            // A late subscriber may only see `item/completed`: still give the UI a start line carrying the input.
            if (!t.announced.has(id)) { t.announced.add(id); t.emit(started) }
            t.announced.delete(id)
            const derivedDiffs = changes.length > 0
              ? deriveDiffs('fileChange', { changes: changes.map((c) => ({ path: String(c.path ?? ''), kind: kindOf(c.kind), diff: String(c.diff ?? '') })) })
              : []
            const rawAggOut = item.aggregatedOutput !== undefined ? item.aggregatedOutput : item.aggregated_output
            const rawOut = rawAggOut !== undefined
              ? String(rawAggOut)
              : changes.length > 0
                ? changes.map((c) => String(c.diff ?? '')).filter(Boolean).join('\n')
                : undefined
            const boundedOut = rawOut !== undefined && rawOut !== '' ? boundText(rawOut, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : rawOut
            const exitCode = typeof item.exitCode === 'number'
              ? item.exitCode
              : typeof item.exit_code === 'number'
                ? item.exit_code
                : null
            t.emit({
              kind: 'tool_call_ended',
              callId: id,
              result: item.status === 'failed' || item.status === 'declined' ? 'failed' : 'ok',
              exitCode,
              content: boundedOut !== undefined ? [{ type: 'text', text: boundedOut }] : [],
              ...(derivedDiffs.length > 0 ? { diff: derivedDiffs } : {}),
            })
          }
        } else if (type === 'contextCompaction') {
          if (!done) {
            t.emit({ kind: 'compaction_started' })
          } else {
            const compKey = typeof p.turnId === 'string' && p.turnId !== '' ? p.turnId : (t.turnId ?? '__no_turn__')
            if (!t.compactedTurns.has(compKey)) {
              t.compactedTurns.add(compKey)
              if (t.compactedTurns.size > 500) {
                const oldest = t.compactedTurns.values().next().value
                if (oldest !== undefined) t.compactedTurns.delete(oldest)
              }
              t.emit({ kind: 'compaction_ended', outcome: 'completed' })
            }
          }
        }
        break
      }
      case 'turn/completed': {
        const turn = (p.turn ?? {}) as { id?: string; status?: string; error?: Record<string, unknown> }
        if (turn.id !== undefined && this.completed.has(turn.id)) break
        if (turn.id !== undefined) this.completed.add(turn.id)
        if (this.completed.size > 2000) this.completed.delete(this.completed.values().next().value as string)
        if (turn.id !== undefined && t.turnId !== undefined && t.turnId !== turn.id) break
        if (turn.id !== undefined && turn.status !== 'inProgress') t.lastCompletedTurnId = turn.id
        if (turn.id === undefined || t.turnId === turn.id) t.turnId = undefined
        const status = turn.status === 'failed' ? 'failed' : turn.status === 'interrupted' ? 'interrupted' : 'completed'
        const rawErrMsg = typeof turn.error?.message === 'string' ? turn.error.message : 'the turn failed'
        const errMsg = unwrapCodexApiErrorMessage(rawErrMsg)
        if (status === 'failed') {
          const turnKey = turn.id ?? '__no_turn__'
          const tooOld = extractCliTooOldModel(turn.error)
          if (tooOld.matched) {
            this.hooks.onVersionFreshnessNeeded?.()
            if (!t.cliTooOldNotifiedTurns.has(turnKey)) {
              t.cliTooOldNotifiedTurns.add(turnKey)
              if (t.cliTooOldNotifiedTurns.size > 500) {
                const oldest = t.cliTooOldNotifiedTurns.values().next().value
                if (oldest !== undefined) t.cliTooOldNotifiedTurns.delete(oldest)
              }
              const curVer = this.hooks.getCliVersion?.() ?? this.serverCliVersion()
              const installHint = this.hooks.getInstallHint?.() ?? CODEX_INSTALL_HINT
              const modelDesc = tooOld.model ? `Model "${tooOld.model}"` : 'The selected model'
              const verSuffix = curVer ? ` (installed Codex CLI: ${curVer})` : ''
              t.emit({
                kind: 'notice',
                tone: 'error',
                code: 'E_CLI_VERSION_UNSUPPORTED',
                text: clampChars(`${modelDesc} requires a newer version of Codex CLI${verSuffix}. Upgrade via: ${installHint}`, 2_000),
                details: {
                  ...(tooOld.model ? { model: tooOld.model } : {}),
                  ...(curVer ? { installedVersion: curVer } : {}),
                  upgradeHint: installHint,
                },
              })
            }
          } else if (parseCodexErrorInfo(turn.error)?.kind === 'modelNotFound') {
            this.hooks.onVersionFreshnessNeeded?.()
          }
        }
        const mediaErr = status === 'failed'
          ? classifyUpstreamMediaError(errMsg, { executor: 'Codex', attachments: t.lastTurnAttachments })
          : undefined
        t.lastTurnAttachments = undefined
        const endedDraft = t.emit({
          kind: 'turn_ended',
          outcome: status === 'failed'
            ? (mediaErr
              ? { kind: 'failed', failure: 'invalid_request', reason: formatAttachmentMediaError(mediaErr) }
              : { kind: 'failed', failure: classifyFailure(errMsg), reason: errMsg })
            : status === 'interrupted'
              ? { kind: 'aborted' }
              : { kind: 'completed' },
        })
        if (t.childOf === undefined && turn.id !== undefined && turn.status !== 'inProgress') {
          const completedAtMs = endedDraft.receivedAt
          const startedAtMs = t.turnStartedAtMs ?? completedAtMs
          if (!t.completedTurns.some((x) => x.id === turn.id)) {
            t.completedTurns.push({ id: turn.id, startedAtMs, completedAtMs, status })
            if (t.completedTurns.length > 2_000) t.completedTurns.shift()
          }
        }
        t.turnStartedAtMs = undefined
        if (t.childOf !== undefined && t.threadId !== undefined) {
          const taskStatus = status === 'completed' ? 'completed' : status === 'interrupted' ? 'stopped' : 'failed'
          // Codex does not emit thread/closed for sub-agent threads; settle catalog + task_ended + spawn tool idempotently.
          this.endChild(t.threadId, taskStatus, false)
        }
        t.scheduleIdle()
        t.content.clear()
        t.announced.clear()
        t.activeCalls.clear()
        break
      }
      case 'thread/name/updated': {
        // Codex names the thread on its own (threadName; older builds may use name). Reuse it as the conversation title.
        const name = typeof p.threadName === 'string' ? p.threadName : typeof p.name === 'string' ? p.name : undefined
        const cleanTitle = cleanSessionTitle(name, { fromModel: true })
        if (cleanTitle) t.emit({ kind: 'session_title', title: cleanTitle, source: 'codex' })
        break
      }
      case 'thread/settings/updated': {
        // The engine's own read-back of the model/effort/collaborationMode in effect (not an echo of our request).
        if (t.pendingSettingsUpdates > 0) break
        const settings = (p.threadSettings ?? p.settings ?? {}) as Record<string, unknown>
        const model = typeof settings.model === 'string' ? settings.model : typeof p.model === 'string' ? p.model : undefined
        const effort = typeof settings.effort === 'string' ? settings.effort : typeof p.effort === 'string' ? p.effort : undefined
        if (model !== undefined) { t.model = model; t.emit({ kind: 'model', model }) }
        if (effort !== undefined) { t.effort = effort; t.emit({ kind: 'effort', effort }) }
        const rawSandbox = settings.sandbox ?? p.sandbox
        const sandboxMode = mapCodexPermissionProfileId(rawSandbox)
        if (sandboxMode !== undefined && (!t.planMode || t.lastPermissionModeId === undefined)) {
          t.lastPermissionModeId = sandboxMode
        }
        const rawMode = settings.collaborationMode ?? p.collaborationMode
        const collabModeId = typeof rawMode === 'string'
          ? rawMode
          : typeof recOf(rawMode)?.mode === 'string'
            ? String(recOf(rawMode)!.mode)
            : undefined
        if (collabModeId !== undefined) {
          const nextPlan = collabModeId === 'plan'
          const nextModeId = nextPlan
            ? 'plan'
            : (collabModeId === 'default' && t.lastPermissionModeId && (this.permissionProfilesSupported || isCodexPermissionModeId(t.modeId))
              ? t.lastPermissionModeId
              : collabModeId)
          if (nextModeId !== t.modeId || nextPlan !== t.planMode) {
            t.modeId = nextModeId
            t.planMode = nextPlan
            t.emit({ kind: 'mode_changed', planMode: t.planMode, modeId: nextModeId })
          }
        } else if (sandboxMode !== undefined && !t.planMode && sandboxMode !== t.modeId && this.permissionProfilesSupported) {
          t.modeId = sandboxMode
          t.emit({ kind: 'mode_changed', planMode: false, modeId: sandboxMode })
        }
        break
      }
      case 'thread/tokenUsage/updated': {
        type CodexUsageBucket = {
          inputTokens?: number
          outputTokens?: number
          cachedInputTokens?: number
          reasoningOutputTokens?: number
          totalTokens?: number
        }
        const tu = p.tokenUsage as {
          total?: CodexUsageBucket
          last?: CodexUsageBucket
          modelContextWindow?: number
        } | undefined
        const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0)
        const totalB = tu?.total
        const last = tu?.last
        const curTotal = totalB !== undefined
          ? {
              input: num(totalB.inputTokens),
              output: num(totalB.outputTokens),
              cacheRead: num(totalB.cachedInputTokens),
              reasoning: num(totalB.reasoningOutputTokens),
              total: num(totalB.totalTokens),
            }
          : undefined
        const prevTotal = t.lastTokenTotal
        // Codex frequently re-emits `thread/tokenUsage/updated` with an unchanged cumulative `total` (e.g. on rate-limit
        // or turn-status ticks). Suppress duplicate token accounting while updating baseline on any real step change.
        if (
          curTotal !== undefined
          && prevTotal !== undefined
          && curTotal.input === prevTotal.input
          && curTotal.output === prevTotal.output
          && curTotal.cacheRead === prevTotal.cacheRead
          && curTotal.reasoning === prevTotal.reasoning
          && curTotal.total === prevTotal.total
        ) {
          break
        }
        let stepInput = 0
        let stepOutput = 0
        let stepCacheRead = 0
        let stepReasoning = 0
        let stepCtxTokens: number | null = null
        if (last !== undefined) {
          stepInput = num(last.inputTokens)
          stepOutput = num(last.outputTokens)
          stepCacheRead = num(last.cachedInputTokens)
          stepReasoning = num(last.reasoningOutputTokens)
          stepCtxTokens = typeof last.totalTokens === 'number' && Number.isFinite(last.totalTokens) && last.totalTokens >= 0
            ? Math.round(last.totalTokens)
            : (stepInput + stepOutput > 0 ? stepInput + stepOutput : null)
        } else if (curTotal !== undefined) {
          const reset = prevTotal !== undefined && curTotal.total < prevTotal.total
          stepInput = reset || !prevTotal ? curTotal.input : Math.max(0, curTotal.input - prevTotal.input)
          stepOutput = reset || !prevTotal ? curTotal.output : Math.max(0, curTotal.output - prevTotal.output)
          stepCacheRead = reset || !prevTotal ? curTotal.cacheRead : Math.max(0, curTotal.cacheRead - prevTotal.cacheRead)
          stepReasoning = reset || !prevTotal ? curTotal.reasoning : Math.max(0, curTotal.reasoning - prevTotal.reasoning)
          stepCtxTokens = stepInput + stepOutput > 0 ? stepInput + stepOutput : null
        }
        if (curTotal !== undefined) t.lastTokenTotal = curTotal
        const win = typeof tu?.modelContextWindow === 'number' && Number.isFinite(tu.modelContextWindow) && tu.modelContextWindow > 0
          ? Math.round(tu.modelContextWindow)
          : null
        const pct = stepCtxTokens !== null && win !== null && win > 0
          ? Math.min(100, Math.round((stepCtxTokens / win) * 1000) / 10)
          : null
        if (stepInput > 0 || stepOutput > 0 || stepCtxTokens !== null || win !== null) {
          t.emit({
            kind: 'usage',
            usage: {
              ...(stepInput > 0 || stepOutput > 0 ? {
                tokens: {
                  input: stepInput,
                  output: stepOutput,
                  ...(stepCacheRead > 0 ? { cacheRead: stepCacheRead } : {}),
                  ...(stepReasoning > 0 ? { reasoning: stepReasoning } : {}),
                },
              } : {}),
              context: { tokens: stepCtxTokens, contextWindow: win, percent: pct },
            },
          })
        }
        break
      }
      default: break
    }
  }

  private onRequest(method: string, p: Record<string, unknown> | undefined): Promise<unknown> | undefined {
    const known = NEW_APPROVALS.has(method) || LEGACY_APPROVALS.has(method) || method === PERMISSIONS || method === USER_INPUT || method === ELICITATION || method === DYNAMIC_TOOL
    if (!known) return undefined
    const tid = p?.threadId ?? p?.conversationId
    if (typeof tid === 'string' && this.side.has(tid)) return Promise.resolve(refusalFor(method)) // side questions never get tools or approvals
    const t = this.byThreadId(tid)
    if (t === undefined) {
      return undefined // Not owned by this host; allow sibling hosts on a shared pool to claim it (unclaimed requests fall back to codexUnclaimedRequestRefusal).
    }
    const requestId = String(p?.approvalId ?? p?.itemId ?? p?.callId ?? `perm-${String(Date.now())}-${String(++this.permSeq)}`)
    const callId = typeof p?.itemId === 'string' ? p.itemId : typeof p?.callId === 'string' ? p.callId : undefined

    if (method === USER_INPUT) {
      if (isHeadlessBotRuntime(t.rootSession().botRuntime)) {
        return Promise.resolve({ answers: {} })
      }
      const qs = (Array.isArray(p?.questions) ? p.questions : []) as Array<{ id?: string; header?: string; question?: string; isOther?: boolean; isSecret?: boolean; options?: Array<{ label?: string; description?: string }> | null }>
      return new Promise((resolve) => {
        t.pending.set(requestId, (input) => {
          const out: Record<string, { answers: string[] }> = {}
          for (const [k, v] of Object.entries(input?.answers ?? {})) out[k] = { answers: [v] }
          resolve({ answers: out })
        })
        t.emit({
          kind: 'app_request', requestId, type: method, requestKind: 'question', ...(callId ? { callId } : {}),
          action: String(qs[0]?.question ?? 'The agent asks a question').slice(0, 2_000),
          questions: qs.map((q, i) => ({
            id: String(q.id ?? `q${String(i)}`), text: String(q.question ?? '').slice(0, 10_000), ...(q.header ? { header: String(q.header).slice(0, 500) } : {}),
            options: (q.options ?? []).map((o, j) => ({ id: String(o.label ?? `o${String(j)}`).slice(0, 200), label: String(o.label ?? '').slice(0, 2_000), ...(o.description ? { hint: String(o.description).slice(0, 2_000) } : {}) })),
            allowOther: q.isOther === true, ...(q.isSecret ? { secret: true } : {}),
          })),
        })
      })
    }

    if (method === ELICITATION) {
      // Codex 0.171+ gates MCP tool calls behind `mcpServer/elicitation/request`
      // (`_meta.codex_approval_kind === 'mcp_tool_call'`) when `approval_policy = "on-request"`.
      const botRt = t.rootSession().botRuntime
      const srvName = typeof p?.serverName === 'string' ? p.serverName : ''
      const metaObj = recOf(p?._meta)
      if (botRt) {
        // Isolated Bot mode: NEVER auto-approve URL-mode elicitations; auto-accept ONLY non-URL MCP tool
        // approvals for THIS Bot's explicitly authorized Hub/Memory/bound MCP servers.
        const isUrlMode = p?.['mode'] === 'url' || typeof p?.['url'] === 'string'
        const isBotToolApproval = !isUrlMode && (
          metaObj?.['codex_approval_kind'] === 'mcp_tool_call'
          || (p?.['mode'] !== 'url' && p?.['url'] === undefined && p?.['requestedSchema'] === undefined)
        )
        if (srvName !== '' && botRt.allowedMcpServerNames.includes(srvName) && isBotToolApproval) {
          return Promise.resolve({ action: 'accept', content: null, _meta: null })
        }
        return Promise.resolve({ action: 'decline', content: null, _meta: null })
      }
      if (isCodexMcpToolApproval(p)) {
        const persist = metaObj?.['persist']
        const persistsSession = Array.isArray(persist) ? persist.includes('session') : persist === 'session'
        const mcpDecisions = persistsSession ? ['accept', 'acceptForSession', 'cancel'] : ['accept', 'cancel']
        const toolName = nonEmptyStr(metaObj?.['tool_name']) ?? nonEmptyStr(metaObj?.['toolName']) ?? nonEmptyStr(p?.toolName)
        const titleParts = [srvName ? `MCP · ${srvName}` : 'MCP tool', toolName].filter(Boolean)
        const actionText = nonEmptyStr(p?.message) ?? `Allow ${titleParts.join(' ')}`
        const detailText = [srvName ? `server: ${srvName}` : undefined, toolName ? `tool: ${toolName}` : undefined, nonEmptyStr(p?.message)].filter(Boolean).join('\n')
        return new Promise((resolve) => {
          t.pending.set(requestId, (input) => {
            let chosen = 'cancel'
            if (input !== undefined) {
              if (input.optionId !== undefined && mcpDecisions.includes(input.optionId)) {
                chosen = input.optionId
              } else if (input.decision === 'allow_always') {
                chosen = persistsSession ? 'acceptForSession' : 'accept'
              } else if (input.decision === 'allow_once') {
                chosen = 'accept'
              }
            }
            if (chosen === 'acceptForSession') {
              resolve({ action: 'accept', content: null, _meta: { persist: 'session' } })
            } else if (chosen === 'accept') {
              resolve({ action: 'accept', content: null, _meta: null })
            } else {
              resolve({ action: 'cancel', content: null, _meta: { codex_approval_cancellation_reason: 'user' } })
            }
          })
          t.emit({
            kind: 'app_request',
            requestId,
            type: method,
            requestKind: 'approval',
            action: clampChars(actionText, 2_000),
            ...(detailText ? { detail: clampChars(detailText, 2_000) } : {}),
            ...(callId ? { callId: callId.slice(0, 200) } : {}),
            options: mcpDecisions.map((d) => ({ id: d, kind: kindOfDecision(d), name: d, nativeKind: d })),
            optionsSource: 'native',
          })
        })
      }
      // An MCP server asks the client for arbitrary form input/auth. The platform cannot answer a third-party
      // elicitation form safely: decline explicitly so Codex reports it back.
      return Promise.resolve({ action: 'decline', content: null, _meta: null })
    }
    if (method === DYNAMIC_TOOL) {
      // Client-provided dynamic tools are not registered by this node; answer the call as a failed tool instead of
      // leaving Codex waiting on a protocol error.
      return Promise.resolve({ contentItems: [{ type: 'inputText', text: 'AnywhereAI does not provide dynamic tools to Codex.' }], success: false })
    }
    const activeBotRt = t.rootSession().botRuntime
    if (activeBotRt && (NEW_APPROVALS.has(method) || LEGACY_APPROVALS.has(method) || method === PERMISSIONS)) {
      // Native-tool-first Bot security boundary: allow native shell/file operations per Bot permissionMode
      // while strictly blocking sensitive host credential/config/rc/system paths in ALL modes.
      const toolLabel = method === PERMISSIONS
        ? 'permissions'
        : method.includes('file') || method === 'patchApproval'
          ? 'apply_patch'
          : 'commandExecution'
      const decision = evaluateBotToolPermission(toolLabel, p, {
        allowedMcpServerNames: activeBotRt.allowedMcpServerNames,
        cwd: t.cwd ?? activeBotRt.workspaceDir,
        hostHomeDir: activeBotRt.hostHomeDir,
        botHomeDir: activeBotRt.homeDir,
        botWorkspaceDir: activeBotRt.workspaceDir,
        ...(t.rootSession().sessionAttachmentDir ? { botReadOnlyAttachmentDirs: [t.rootSession().sessionAttachmentDir!] } : {}),
        botKind: activeBotRt.botKind,
        engine: 'codex',
        permissionMode: t.planMode ? 'read' : (tierForNativeMode('codex', t.modeId) ?? activeBotRt.permissionMode),
        permissionModeId: t.planMode ? 'plan' : (t.modeId ?? activeBotRt.permissionModeId),
        ...(activeBotRt.executionStance ? { executionStance: activeBotRt.executionStance } : {}),
        ...(activeBotRt.nativeToolPolicy ? { nativeToolPolicy: activeBotRt.nativeToolPolicy } : {}),
        ...(activeBotRt.headless !== undefined ? { headless: activeBotRt.headless } : {}),
        ...(activeBotRt.codeWritePolicy ? { codeWritePolicy: activeBotRt.codeWritePolicy } : {}),
        ...(activeBotRt.docsEnabled !== undefined ? { docsEnabled: activeBotRt.docsEnabled } : {}),
      })
      if (decision.action === 'deny') {
        return Promise.resolve(refusalFor(method))
      }
      if (decision.action === 'allow') {
        if (method === PERMISSIONS) {
          const reqPerms = (p?.permissions ?? {}) as Record<string, unknown>
          const grantedPerms = Object.fromEntries(Object.entries(reqPerms).filter(([, v]) => v !== null && v !== undefined))
          return Promise.resolve({ permissions: grantedPerms, scope: 'turn' })
        }
        return Promise.resolve({ decision: LEGACY_APPROVALS.has(method) ? 'approved' : 'accept' })
      }
    }

    // approvals: the real decision enum of the method (no availableDecisions in the real schema; tolerated if a build adds it).
    // Strictly filter to scalar string variants so tagged object variants (e.g. `{ acceptWithExecpolicyAmendment: ... }`) never corrupt wire replies.
    const legacy = LEGACY_APPROVALS.has(method)
    const declaredRaw = Array.isArray(p?.availableDecisions)
      ? (p.availableDecisions as unknown[]).filter(
          (d): d is string => typeof d === 'string' && SCALAR_APPROVAL_DECISIONS.has(d),
        )
      : undefined
    const declared = declaredRaw && declaredRaw.length > 0 ? declaredRaw : undefined
    const natives = declared ?? (method === PERMISSIONS ? ['accept', 'acceptForSession', 'decline'] : legacy ? ['approved', 'approved_for_session', 'denied'] : ['accept', 'acceptForSession', 'decline'])
    const pick = (input: AnswerInput | undefined): string => {
      if (input === undefined) return legacy ? 'abort' : 'decline'
      if (input.optionId !== undefined && natives.includes(input.optionId)) return input.optionId
      const kind = input.decision ?? 'deny'
      return natives.find((n) => kindOfDecision(n) === kind) ?? (legacy ? 'abort' : 'decline')
    }
    const requested = (p?.permissions ?? {}) as Record<string, unknown>
    const granted = Object.fromEntries(Object.entries(requested).filter(([, v]) => v !== null && v !== undefined))
    const kind = typeof p?.kind === 'string' && p.kind !== 'command' ? ` (${p.kind})` : ''
    const command = Array.isArray(p?.command) ? (p.command as unknown[]).map(String).join(' ') : p?.command
    return new Promise((resolve) => {
      t.pending.set(requestId, (input) => {
        const d = pick(input)
        if (method === PERMISSIONS) resolve(kindOfDecision(d) === 'deny' ? { permissions: {}, scope: 'turn' } : { permissions: granted, scope: kindOfDecision(d) === 'allow_always' ? 'session' : 'turn' })
        else resolve({ decision: nativeDecision(d, input?.message) })
        t.rejectWithReason.delete(requestId)
      })
      if (natives.includes('denied')) t.rejectWithReason.add(requestId)
      t.emit({
        kind: 'app_request', requestId, type: method, requestKind: 'approval',
        action: clampChars(String(p?.reason ?? command ?? p?.grantRoot ?? `The agent asks for approval${kind}`), 2_000),
        detail: clampChars([command, p?.cwd, p?.reason, p?.grantRoot, method === PERMISSIONS ? JSON.stringify(requested) : undefined, JSON.stringify(p?.changes ?? p?.patch ?? '')].filter((x) => Boolean(x) && x !== '""').join('\n'), 2_000),
        ...(callId ? { callId: callId.slice(0, 200) } : {}),
        options: natives.map((d) => ({ id: d, kind: kindOfDecision(d), name: d, nativeKind: d })),
        optionsSource: declared !== undefined ? 'native' : 'synthesized',
      })
    })
  }

  /** One side question on an EPHEMERAL thread (fork of the target, or a fresh thread fed with a snapshot). Never touches a platform session. */
  async askSide(o: SideAskOptions): Promise<SideAskResult> {
    const srv = await this.ensureServer()
    const rpc = srv.rpc
    const releaseSideLease = srv.acquireLease(`side:${randomUUID()}`)
    const baseSettings = { cwd: o.cwd, approvalPolicy: 'never', sandbox: 'read-only' }
    const common = { ...baseSettings, developerInstructions: SIDE_RULES }
    let threadId: string | undefined
    let droppedDevInstructions = false
    let wasEphemeral = true
    try {
      if (o.mode === 'fork') {
        if (o.engineRef === undefined) throw Object.assign(new Error('fork needs an engine session'), { code: 'NO_ENGINE_REF' })
        const forkTiers: CodexRpcParamTier[] = [
          {
            label: 'ephemeral-full',
            params: { threadId: o.engineRef, ephemeral: true, excludeTurns: true, ...(o.lastTurnId ? { lastTurnId: o.lastTurnId } : {}), ...common },
          },
          ...(o.lastTurnId
            ? [{ label: 'ephemeral-no-lastTurnId', params: { threadId: o.engineRef, ephemeral: true, excludeTurns: true, ...common } }]
            : []),
          { label: 'non-ephemeral-bare', params: { threadId: o.engineRef, ...baseSettings } },
        ]
        const forkCall = await this.request('thread/fork', forkTiers, {
          rpc,
          timeout: 30_000,
          fallbackLevel: (ev) => (ev.toLabel === 'non-ephemeral-bare' ? 'warn' : 'info'),
        })
        if (forkCall.tierLabel === 'non-ephemeral-bare') {
          wasEphemeral = false
          droppedDevInstructions = true
        }
        threadId = (forkCall.result as { thread?: { id?: string } } | undefined)?.thread?.id
      } else {
        const startTiers: CodexRpcParamTier[] = [
          { label: 'ephemeral-full', params: { ephemeral: true, ...common } },
          { label: 'non-ephemeral-bare', params: baseSettings },
        ]
        const startCall = await this.request('thread/start', startTiers, {
          rpc,
          timeout: 30_000,
          fallbackLevel: (ev) => (ev.toLabel === 'non-ephemeral-bare' ? 'warn' : 'info'),
        })
        if (startCall.tierLabel === 'non-ephemeral-bare') {
          wasEphemeral = false
          droppedDevInstructions = true
        }
        threadId = (startCall.result as { thread?: { id?: string } } | undefined)?.thread?.id
      }
      if (threadId === undefined) throw new Error('thread/fork|start returned no thread id')
      const id = threadId
      const texts: string[] = []
      const finished = new Promise<{ status: string; error?: string | undefined }>((resolve) => {
        this.claimSideThread(id, { texts, done: (status, error) => { resolve({ status, error }) }, server: srv })
      })
      const prompt = [
        droppedDevInstructions ? SIDE_RULES : '',
        o.mode === 'snapshot' && o.snapshot ? `Conversation snapshot (oldest first):\n${o.snapshot}\n` : '',
        `Question: ${o.question}`,
        `(Keep the reply under ${String(o.maxReplyChars)} characters.)`,
      ].filter(Boolean).join('\n')
      const sideInput = [{ type: 'text', text: prompt, text_elements: [] }]
      await this.request('turn/start', [
        { label: 'full', params: { threadId: id, input: sideInput } },
        { label: 'strip-text_elements', params: { threadId: id, input: stripTextElementsFromInput(sideInput) } },
      ], { rpc, timeout: o.timeoutMs })
      let timer: NodeJS.Timeout | undefined
      const r = await Promise.race([finished, new Promise<'timeout'>((res) => { timer = setTimeout(() => { res('timeout') }, o.timeoutMs); timer.unref?.() })])
      clearTimeout(timer)
      if (r === 'timeout') {
        if (!srv.exited && !rpc.closed) {
          await rpc.request('turn/interrupt', { threadId: id }, { timeout: 5_000 }).catch(() => undefined)
        }
        throw Object.assign(new Error('side question timed out'), { code: 'TIMEOUT' })
      }
      if (r.status !== 'completed' && r.status !== 'success') throw new Error(`side turn ${r.status}${r.error ? `: ${r.error}` : ''}`)
      const text = texts.join('\n\n').trim()
      return { text: text.slice(0, o.maxReplyChars), ...(o.mode === 'fork' ? { forkRef: id } : {}) }
    } finally {
      if (threadId !== undefined) {
        this.side.delete(threadId)
        this.retireThread(threadId)
        if (!srv.exited && !rpc.closed) {
          await rpc.request('thread/unsubscribe', { threadId }, { timeout: 5_000 }).catch(() => undefined)
          if (!wasEphemeral && !srv.exited && !rpc.closed) {
            await rpc.request('thread/delete', { threadId }, { timeout: 5_000 }).catch(async (delErr) => {
              const code = (delErr as { code?: unknown } | null)?.code
              if (!srv.exited && !rpc.closed && (isCodexMethodUnavailable(delErr, 'thread/delete') || code === -32601 || code === -32600)) {
                await rpc.request('thread/archive', { threadId }, { timeout: 5_000 }).catch(() => undefined)
              }
            })
          }
        }
      }
      releaseSideLease?.()
      this.notifyIfIdle()
    }
  }

  forget(t: CodexSession): void {
    this.threads.delete(t)
    const release = this.leases.get(t)
    if (release) {
      this.leases.delete(t)
      release()
    }
    if (t.threadId !== undefined) this.retireThread(t.threadId)
    for (const [id, c] of [...this.children.entries()]) {
      if (c === t || c.rootSession() === t) {
        c.dead = true
        this.children.delete(id)
        this.retireThread(id)
      }
    }
    this.notifyIfIdle()
  }

  async close(): Promise<void> {
    this.closeGen += 1
    this.server = undefined
    this.startingBySpecKey.clear()
    this.clearUnrouted()
    this.retired.clear()
    this.completed.clear()
    this.clearServerCaches()
    for (const s of this.side.values()) s.done('aborted', 'codex host closed')
    this.side.clear()
    for (const t of [...this.threads, ...this.children.values()]) {
      t.terminateOnHostClose()
    }
    for (const release of this.leases.values()) release()
    this.leases.clear()
    for (const srv of [...this.attachedServers]) {
      srv.detach()
    }
    this.attachedServers.clear()
    this.threads.clear()
    this.children.clear()
  }
}

function parseCodexServiceTiers(row: Record<string, unknown>): string[] | undefined {
  const tiers: string[] = []
  if (Array.isArray(row.serviceTiers)) {
    for (const entry of row.serviceTiers) {
      if (typeof entry === 'string' && entry.trim()) tiers.push(entry.trim())
      else {
        const rec = recOf(entry)
        const id = nonEmptyStr(rec?.id) ?? nonEmptyStr(rec?.name)
        if (id) tiers.push(id)
      }
    }
  }
  if (tiers.length === 0 && Array.isArray(row.additionalSpeedTiers)) {
    for (const entry of row.additionalSpeedTiers) {
      if (typeof entry === 'string' && entry.trim()) tiers.push(entry.trim())
      else {
        const rec = recOf(entry)
        const id = nonEmptyStr(rec?.id) ?? nonEmptyStr(rec?.name)
        if (id) tiers.push(id)
      }
    }
  }
  return tiers.length > 0 ? tiers : undefined
}

const MODEL_LIST_PAGE_LIMIT = 100
const MODEL_LIST_MAX_PAGES = 20

/**
 * Real `model/list` (the engine's own picker): `supportedReasoningEfforts` and `defaultReasoningEffort` are runtime
 * truth, never invented. Paginates `model/list` up to 20 pages, passes `{ cwd }` to `config/read`, and tolerates
 * both modern `serviceTiers` and legacy `additionalSpeedTiers` rows.
 */
async function readCodexModels(host: CodexHost, cwd?: string, rpcOverride?: JsonRpcPeer): Promise<CatalogInfo> {
  const run = async (rpc: JsonRpcPeer): Promise<CatalogInfo> => {
    const models: ModelInfo[] = []
    const seenIds = new Set<string>()
    const serviceTiersByModel = new Map<string, readonly string[]>()
    let usedLegacySpeedTiers = false
    let current: string | undefined
    let cursor: string | null = null
    let usePagedParams = true

    type ModelListReply = {
      data?: unknown
      models?: unknown
      nextCursor?: string | null
    } | undefined

    for (let page = 0; page < MODEL_LIST_MAX_PAGES; page++) {
      const pagedParams: Record<string, unknown> = {
        limit: MODEL_LIST_PAGE_LIMIT,
        includeHidden: false,
        ...(cursor ? { cursor } : {}),
      }
      const bareParams: Record<string, unknown> = cursor ? { cursor } : {}
      const listTiers: CodexRpcParamTier[] = page === 0 && usePagedParams
        ? [
            { label: 'paged', params: pagedParams },
            { label: 'bare', params: {} },
          ]
        : [{ label: usePagedParams ? 'paged' : 'bare', params: usePagedParams ? pagedParams : bareParams }]
      const listCall = await host.request('model/list', listTiers, { rpc, timeout: 30_000 })
      if (listCall.fellBack) usePagedParams = false
      const r = listCall.result as ModelListReply
      const rawRows = Array.isArray(r?.data) ? r.data : Array.isArray(r?.models) ? r.models : []
      for (const rawEntry of rawRows) {
        const e = recOf(rawEntry)
        if (!e) continue
        const id = typeof e.model === 'string' ? e.model : typeof e.id === 'string' ? e.id : undefined
        if (id === undefined || e.hidden === true || seenIds.has(id)) continue
        seenIds.add(id)
        const efforts = Array.isArray(e.supportedReasoningEfforts)
          ? e.supportedReasoningEfforts
              .map((o: unknown) => (typeof o === 'string' ? o : String(recOf(o)?.reasoningEffort ?? '')))
              .filter((x) => x !== '' && x !== 'undefined')
          : undefined
        const serviceTiers = parseCodexServiceTiers(e)
        if (serviceTiers) {
          serviceTiersByModel.set(id, serviceTiers)
          if (!Array.isArray(e.serviceTiers) && Array.isArray(e.additionalSpeedTiers)) {
            usedLegacySpeedTiers = true
          }
        }
        const ctxWin = typeof e.contextWindow === 'number' && Number.isFinite(e.contextWindow) && e.contextWindow > 0
          ? Math.round(e.contextWindow)
          : typeof e.maxContextTokens === 'number' && Number.isFinite(e.maxContextTokens) && e.maxContextTokens > 0
            ? Math.round(e.maxContextTokens)
            : undefined
        models.push({
          id,
          name: String(e.displayName ?? e.name ?? id),
          ...(ctxWin !== undefined ? { contextWindow: ctxWin } : {}),
          ...(efforts !== undefined && efforts.length > 0 ? { efforts } : {}),
          ...(typeof e.defaultReasoningEffort === 'string' ? { defaultEffort: e.defaultReasoningEffort } : {}),
          ...(e.isDefault === true ? { default: true } : {}),
        })
        if (e.isDefault === true && current === undefined) current = id
      }
      const next = typeof r?.nextCursor === 'string' && r.nextCursor.trim() !== '' ? r.nextCursor.trim() : null
      if (!next || next === cursor) break
      cursor = next
    }

    if (usedLegacySpeedTiers) {
      host.recordDiagnostic(
        'codex_legacy_speed_tiers',
        'info',
        'model/list returned legacy additionalSpeedTiers field; normalized as serviceTiers',
        { modelCount: serviceTiersByModel.size },
      )
    }

    // The engine's own effective settings win for "what model/effort am I on": `config/read` returns exactly what the real
    // `codex` CLI would use (its CODEX_HOME config: gateway, model, reasoning effort). Older engines answer with an error here;
    // then the `isDefault` catalogue entry remains the best available answer.
    let configuredModel: string | undefined
    let configuredEffort: string | undefined
    let configuredProvider: string | undefined
    try {
      type ConfigReadReply = { config?: { model?: unknown; model_reasoning_effort?: unknown; model_provider?: unknown } } | undefined
      const cfgTiers: CodexRpcParamTier[] = cwd
        ? [
            { label: 'with-cwd', params: { cwd } },
            { label: 'bare', params: {} },
          ]
        : [{ label: 'bare', params: {} }]
      const cfgCall = await host.request('config/read', cfgTiers, { rpc, timeout: 10_000 })
      const cfg = cfgCall.result as ConfigReadReply
      if (typeof cfg?.config?.model === 'string' && cfg.config.model.trim()) configuredModel = cfg.config.model.trim()
      if (typeof cfg?.config?.model_reasoning_effort === 'string' && cfg.config.model_reasoning_effort.trim()) configuredEffort = cfg.config.model_reasoning_effort.trim()
      if (typeof cfg?.config?.model_provider === 'string' && cfg.config.model_provider.trim()) configuredProvider = cfg.config.model_provider.trim()
    } catch (err) {
      const msg = errorMessageOf(err).slice(0, 160)
      host.recordDiagnostic(
        'codex_config_read_failed',
        isCodexMethodUnavailable(err, 'config/read') ? 'info' : 'warn',
        `config/read unavailable or failed: ${msg}`,
        { method: 'config/read', reason: msg },
      )
    }
    // A config default missing from `model/list` (stale catalogue) is still a real, selectable model.
    if (configuredModel !== undefined && !models.some((m) => m.id === configuredModel)) models.unshift({ id: configuredModel, name: configuredModel })
    const model = configuredModel ?? current
    host.setCatalogSnapshot(models, model, configuredProvider, serviceTiersByModel)
    return {
      models,
      ...(model !== undefined ? { model } : {}),
      ...(configuredEffort !== undefined ? { effort: configuredEffort } : {}),
      canSwitch: true, source: 'runtime',
    }
  }
  return rpcOverride ? run(rpcOverride) : host.withServerLease('catalog', (rpc) => run(rpc))
}

export interface CodexAdapterOptions {
  idleReclaimMs?: number
  serverIdleStopMs?: number
  rssCeilingKb?: number
  ownership?: ProviderOwnershipJournal
  pool?: CodexSharedServerPool
  /** Optional remote transport (e.g. SSH stdio relay) to run `codex app-server` on a remote host. */
  remote?: RemoteSpawnTransport
  /** Optional extra directories searched when resolving Codex CLI executables. */
  extraSearchDirs?: readonly string[] | undefined
  /** Optional declarative multi-version profile (`agent-profiles.json`). */
  profile?: AgentProfileConfig | ResolvedStructuredProfile
  /** Optional live reloader invoked on force `refreshVersion()` so edits to `agent-profiles.json` take effect without restart. */
  reloadProfiles?: (() => readonly AgentProfileConfig[]) | undefined
  /** Optional minimum supported Codex CLI floor override (defaults to `CODEX_MINIMUM_VERSION`). */
  minimumVersion?: string
  /** Opt out of minimum-version launch refusal for power users running custom/patched builds. */
  ignoreMinimumVersion?: boolean
  /** Strictly refuse launch before spawning when below `minimumVersion` (default: seamless-adapt and upgrade to E_CLI_VERSION_UNSUPPORTED on startup failure). */
  enforceMinimumVersion?: boolean
}

function isResolvedStructuredProfile(v: AgentProfileConfig | ResolvedStructuredProfile | undefined): v is ResolvedStructuredProfile {
  return v !== undefined && 'baseRuntime' in v && 'profile' in v
}

/**
 * Version/flag gate for Codex `app-server` thread-scoped `config.mcp_servers` injection (Spike S2).
 * Never mutates or overlays `CODEX_HOME`; always retains `developerInstructions` as baseline and fails open
 * only when the installed version is genuinely unknown.
 */
export function supportsCodexThreadMcp(version: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env['AA_CODEX_THREAD_MCP'] === '0' || env['AA_CODEX_THREAD_MCP'] === 'false') return false
  if (env['AA_CODEX_THREAD_MCP'] === '1' || env['AA_CODEX_THREAD_MCP'] === 'true') return true
  const parsed = parseCodexCliVersion(version)
  if (!parsed) return true
  // Verified on codex-cli 0.179.0-alpha.5.1 (Spike S2); gate out legacy builds below THREAD_MCP_FLOOR.
  return hasReachedCliVersion(parsed, THREAD_MCP_FLOOR)
}

export function buildCodexThreadMcpConfig(pluginMcp: NonNullable<OpenOptions['pluginMcp']>): {
  mcp_servers: Record<string, { url: string; http_headers: Record<string, string> }>
} {
  const serverName = pluginMcp.serverName || 'aa'
  return {
    mcp_servers: {
      [serverName]: {
        url: pluginMcp.url,
        http_headers: {
          Authorization: `Bearer ${pluginMcp.token}`,
        },
      },
    },
  }
}

const ARCHIVED_RESUME_RE = /\b(?:session|thread)\s+\S+\s+is archived\b|\bis archived\b/i
const CLOSING_OR_WRITER_RE = /\bthread\s+\S+\s+is closing\b|\bis closing\b|\balready has an active writer\b/i
const STUCK_LOCAL_WRITER_RE = /\balready has a live local writer\b/i
const MISSING_ROLLOUT_RE =
  /\bno rollout found\b|\bunknown thread\b|\bthread gone\b|\bno such (?:thread|session|rollout)\b|\b(?:thread|session)\s+(?:(?:id\s+)?['"`]?[^\s:'"`,;()]{1,128}['"`]?\s+)?(?:was\s+|is\s+)?(?:not found|does not exist)\b|\brollout(?:\s+(?:file|at))?\s+(?:(?:[A-Za-z]:[\\/])?[^:\n]{0,80}\s+)?(?:was\s+|is\s+)?(?:not found|does not exist)\b|\brollout\s+(?:not found|does not exist)\b/i
const RESUME_TRANSIENT_DELAYS_MS = [100, 300] as const

function getEnvPathValue(env: Readonly<Record<string, string>> | undefined): string | undefined {
  if (!env) return undefined
  if (typeof env['PATH'] === 'string') return env['PATH']
  if (typeof env['Path'] === 'string') return env['Path']
  if (process.platform === 'win32') {
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === 'PATH' && typeof v === 'string') return v
    }
  }
  return undefined
}

function sameStringList(a?: readonly string[], b?: readonly string[]): boolean {
  return (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((v, i) => v === b?.[i])
}

function stripOptionalThreadStartFields(
  params: Record<string, unknown>,
  opts?: { preserveDeveloperInstructions?: boolean },
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...params }
  if (!opts?.preserveDeveloperInstructions) {
    delete next.developerInstructions
  }
  delete next.ephemeral
  delete next.experimentalRawEvents
  return next
}

function isMinimalThreadFieldError(err: unknown): boolean {
  const msg = errorMessageOf(err).trim()
  if (
    /\b(?:developerInstructions|developer_instructions|ephemeral|experimentalRawEvents|experimental_raw_events)\b|\b(?:unknown|unrecognized|unexpected)\s+field\b/i.test(
      msg,
    )
  ) {
    return true
  }
  const code = (err as { code?: unknown } | null)?.code
  return code === -32602 && /^invalid params?$/i.test(msg)
}

export function createCodexAdapter(spec: LaunchSpec, options: CodexAdapterOptions = {}): AgentAdapter {
  const explicitProfile = options.profile !== undefined
  const profileLookupId = explicitProfile
    ? (isResolvedStructuredProfile(options.profile) ? options.profile.id : options.profile!.id)
    : 'codex'
  const reloadProfilesFn = options.reloadProfiles ?? (!explicitProfile ? () => loadAgentProfilesFile() : undefined)
  const initialLoadedProfile = !explicitProfile
    ? reloadProfilesFn?.().find((p) => p.id.toLowerCase() === profileLookupId.toLowerCase())
    : undefined
  let baseProfileConfig: AgentProfileConfig | undefined = explicitProfile
    ? (isResolvedStructuredProfile(options.profile) ? options.profile.profile : options.profile)
    : initialLoadedProfile
  const ownsPool = options.pool === undefined
  const pool = options.pool ?? new CodexSharedServerPool({
    featureArgs: CODEX_FEATURE_ARGS,
    ...(options.serverIdleStopMs !== undefined ? { idleStopMs: options.serverIdleStopMs } : {}),
    ...(options.rssCeilingKb !== undefined ? { rssCeilingKb: options.rssCeilingKb } : {}),
    ...(options.ownership ? { ownership: options.ownership } : {}),
    ...(options.remote ? { remote: options.remote } : {}),
  })
  /** Isolated per-Bot CodexHost instances (each keyed by isolated CODEX_HOME + config/auth fingerprint; zero sharing across Bots or user ~/.codex). */
  const botHosts = new Map<string, CodexHost>()
  /** Superseded Bot hosts still serving active turns/side-asks; closed automatically once idle without force-killing live turns. */
  const drainingBotHosts = new Set<CodexHost>()
  const adapterCapListeners = new Set<() => void>()
  const notifyAdapterCapChanged = (): void => {
    for (const cb of [...adapterCapListeners]) {
      try { cb() } catch { /* listener errors must not disrupt adapter */ }
    }
  }
  const idleMs = options.idleReclaimMs ?? 600_000
  const adapterDiagnostics = new CliDiagnosticsCollector()
  const CATALOG_CACHE_TTL_MS = 5 * 60_000
  let lastSessionCwd: string | undefined
  let detectedVersion: string | undefined
  let observedVersion: string | undefined
  let lastProbeStatus: CliProbeStatus = 'unprobed'
  let lastBinFingerprint: string | undefined
  let refreshInFlight: Promise<void> | undefined
  let refreshInFlightForced = false
  let cachedCatalog: { stamp: string; value: CatalogInfo; at: number } | undefined
  let catalogInFlight: { stamp: string; promise: Promise<CatalogInfo> } | undefined

  const currentVersion = (): string | undefined => observedVersion ?? detectedVersion
  const effectiveProfile = (): ResolvedStructuredProfile | undefined => {
    if (!baseProfileConfig) return undefined
    return resolveStructuredProfile(baseProfileConfig.id, [baseProfileConfig], currentVersion())
  }
  const effectiveMinimumVersions = (): readonly string[] => {
    const baseMin = options.minimumVersion
      ? [options.minimumVersion]
      : (STRUCTURED_CLI_SPECS.codex.minimumVersions ?? [CODEX_MINIMUM_VERSION])
    return resolveStructuredMinimumPolicy(effectiveProfile(), baseMin) ?? baseMin
  }
  const effectiveCustomVersionParser = (): ((raw: string) => string | undefined) | undefined =>
    compileVersionPattern(effectiveProfile()?.versionPattern)
  const effectiveDisplayName = (prof?: ResolvedStructuredProfile): string =>
    (prof ?? effectiveProfile())?.name ?? STRUCTURED_CLI_SPECS.codex.name
  const effectiveIgnoreMinimum = (): boolean =>
    effectiveProfile()?.ignoreMinimumVersion ?? options.ignoreMinimumVersion ?? false
  const effectiveInstallHint = (): string =>
    effectiveProfile()?.installHint ?? CODEX_INSTALL_HINT
  const effectiveVersionArgs = (): readonly string[] | undefined =>
    effectiveProfile()?.versionArgs
  const effectiveWithheldCommands = (): readonly string[] | undefined =>
    effectiveProfile()?.withheldCommands

  const collectDiagnostics = (): CliDiagnostic[] => {
    const merged = new Map<string, CliDiagnostic>()
    for (const d of pool.diagnostics().events) merged.set(d.code, d)
    for (const d of adapterDiagnostics.snapshot()) merged.set(d.code, d)
    const list = [...merged.values()]
    return list.length > 16 ? list.slice(-16) : list
  }
  const extraSearchDirs: readonly string[] = options.extraSearchDirs ?? []

  const getCandidateCommands = (prof: ResolvedStructuredProfile | undefined): readonly string[] => {
    if (!prof) return [spec.command]
    const baseProfileCommands = new Set<string>([
      'codex',
      ...(baseProfileConfig?.command ? [baseProfileConfig.command] : []),
      ...(baseProfileConfig?.commands ?? []),
    ])
    const baseProfileDefaultCmd = baseProfileConfig?.command ?? baseProfileConfig?.commands?.[0]
    const baseProfileCmdList: readonly string[] | undefined = baseProfileConfig?.commands
      ? baseProfileConfig.commands
      : (baseProfileConfig?.command ? [baseProfileConfig.command] : undefined)
    const versionRuleChangedCommand =
      (prof.command !== undefined && prof.command !== baseProfileDefaultCmd)
      || (prof.commands !== undefined && !sameStringList(prof.commands, baseProfileCmdList))
    if (!baseProfileCommands.has(spec.command) && !versionRuleChangedCommand) {
      return [spec.command]
    }
    if (prof.commands && prof.commands.length > 0) return prof.commands
    if (prof.command) return [prof.command]
    return [spec.command]
  }

  const resolveLocalExecutable = (
    candidates: readonly string[],
    env: Readonly<Record<string, string>> | undefined,
  ): string | undefined => {
    const envPath = getEnvPathValue(env)
    for (const cmd of candidates) {
      const resolved = findExecutable(cmd, envPath, extraSearchDirs)
      if (resolved) return resolved
    }
    return undefined
  }

  const resolveRemoteExecutable = async (
    candidates: readonly string[],
  ): Promise<{ command: string; path: string } | undefined> => {
    if (!options.remote) return undefined
    const dirs = extraSearchDirs.length > 0 ? extraSearchDirs : undefined
    for (const cmd of candidates) {
      const resolved = await options.remote.which(cmd, dirs).catch(() => undefined)
      if (resolved) return { command: cmd, path: resolved }
    }
    return undefined
  }

  const resolveLaunchSpec = (mode?: PermissionTier): CodexServerSpec => {
    const prof = effectiveProfile()
    const mergedArgs: string[] = [
      ...(spec.args ?? []),
      ...(prof?.args ?? []),
      ...(prof?.extraArgs ?? []),
      ...(mode === 'full' ? (prof?.fullModeArgs ?? []) : []),
    ]
    const mergedFallbackArgs: string[] | undefined = prof?.fallbackArgs !== undefined
      ? [
          ...(spec.args ?? []),
          ...prof.fallbackArgs,
        ]
      : undefined
    const mergedEnv = prof?.env || spec.env
      ? { ...(prof?.env ?? {}), ...(spec.env ?? {}) }
      : undefined
    const candidates = getCandidateCommands(prof)
    let cmd = candidates[0] ?? spec.command
    if (!options.remote) {
      const resolved = resolveLocalExecutable(candidates, mergedEnv)
      if (resolved) cmd = resolved
    }
    return {
      command: cmd,
      ...(mergedArgs.length > 0 ? { args: mergedArgs } : {}),
      ...(mergedFallbackArgs !== undefined ? { fallbackArgs: mergedFallbackArgs } : {}),
      ...(mergedEnv && Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
      ...(options.remote && candidates.length > 1 ? { commandCandidates: candidates } : {}),
      ...(extraSearchDirs.length > 0 ? { extraSearchDirs } : {}),
    }
  }
  const currentCompatibility = (): CliCompatibilityInfo => {
    const prof = effectiveProfile()
    const customParser = compileVersionPattern(prof?.versionPattern)
    return {
      ...evaluateCliVersionCompat(currentVersion(), {
        agentId: 'codex',
        agentName: effectiveDisplayName(prof),
        ...(customParser ? { customParser } : {}),
        minimumVersions: effectiveMinimumVersions(),
        ignoreMinimumVersion: effectiveIgnoreMinimum(),
        installHint: effectiveInstallHint(),
      }),
      probeStatus: lastProbeStatus,
    }
  }

  const onObservedVersion = (ver: string): void => {
    const customParser = effectiveCustomVersionParser()
    const clean = sanitizeEngineVersion((customParser ? customParser(ver) : undefined) ?? ver)
    if (!clean || clean === observedVersion) return
    const prevCompat = currentCompatibility().status
    observedVersion = clean
    if (currentCompatibility().status !== prevCompat || detectedVersion !== clean) {
      notifyAdapterCapChanged()
    }
  }

  let host!: CodexHost
  const allCodexHosts = (): CodexHost[] => [host, ...botHosts.values(), ...drainingBotHosts]

  const invalidateOutdatedServers = (commands: readonly string[], resolvedPath?: string): void => {
    const seen = new Set<string>()
    for (const cmd of [...commands, ...(resolvedPath ? [resolvedPath] : [])]) {
      if (!cmd || seen.has(cmd)) continue
      seen.add(cmd)
      pool.markOutdatedByCommand(cmd)
    }
    for (const h of allCodexHosts()) h.markServerOutdated()
    observedVersion = undefined
    cachedCatalog = undefined
    catalogInFlight = undefined
  }

  const computeCodexCatalogStamp = async (activeSpec: CodexServerSpec, cwd: string | undefined): Promise<string> => {
    if (options.remote) {
      return `remote:${options.remote.id}:${activeSpec.command}:${cwd ?? ''}:${JSON.stringify(activeSpec.args ?? [])}:${JSON.stringify(activeSpec.env ?? {})}`
    }
    const candidates = getCandidateCommands(effectiveProfile())
    const binPath = resolveLocalExecutable(candidates, activeSpec.env) ?? activeSpec.command
    const codexHome = activeSpec.env?.['CODEX_HOME']?.trim()
      || process.env['CODEX_HOME']?.trim()
      || join(homedir(), '.codex')
    const configPaths: string[] = [join(codexHome, 'config.toml')]
    if (cwd) configPaths.push(join(cwd, '.codex', 'config.toml'))
    for (const arg of activeSpec.args ?? []) {
      if (arg && !arg.startsWith('-') && isAbsolute(arg)) configPaths.push(arg)
    }
    const filteredEnv: Record<string, string | undefined> = { ...(activeSpec.env ?? {}) }
    for (const k of ['CODEX_HOME', 'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'OPENAI_MODEL', 'CODEX_MODEL', 'CODEX_PROVIDER']) {
      if (!(k in filteredEnv) && process.env[k] !== undefined) {
        filteredEnv[k] = process.env[k]
      }
    }
    return computeCatalogInputStamp({
      binPath,
      configPaths,
      env: filteredEnv,
      extra: `${cwd ?? ''}\0${currentVersion() ?? ''}\0${(activeSpec.args ?? []).join('\0')}`,
    })
  }

  const readCatalog = async (opts?: { background?: boolean; bypassCache?: boolean }): Promise<CatalogInfo> => {
    const activeSpec = resolveLaunchSpec()
    const stamp = await computeCodexCatalogStamp(activeSpec, lastSessionCwd)
    const now = Date.now()
    if (!opts?.bypassCache && cachedCatalog && cachedCatalog.stamp === stamp && now - cachedCatalog.at < CATALOG_CACHE_TTL_MS) {
      return cachedCatalog.value
    }
    if (!opts?.bypassCache && catalogInFlight && catalogInFlight.stamp === stamp) {
      return catalogInFlight.promise
    }
    const p = readCodexModels(host, lastSessionCwd).then((value) => {
      cachedCatalog = { stamp, value, at: Date.now() }
      return value
    }).finally(() => {
      if (catalogInFlight?.promise === p) catalogInFlight = undefined
    })
    catalogInFlight = { stamp, promise: p }
    return p
  }

  const refreshVersionImpl = async ({ force }: { force: boolean }): Promise<void> => {
    const prevVersion = currentVersion()
    const prevDetected = detectedVersion
    const prevObserved = observedVersion
    const prevCompat = currentCompatibility().status
    if (force && reloadProfilesFn) {
      baseProfileConfig = reloadProfilesFn().find((p) => p.id.toLowerCase() === profileLookupId.toLowerCase())
    }
    const prof = effectiveProfile()
    const candidates = getCandidateCommands(prof)
    const activeSpec = resolveLaunchSpec()
    const leadingRunnerArgs = extractLeadingRunnerArgs(activeSpec.args)
    if (options.remote) {
      options.remote.invalidateWhichCache?.()
      const resolved = await resolveRemoteExecutable(candidates)
      const path = resolved?.path
      let probedVer: string | undefined
      let probeSucceeded = false
      if (path) {
        const customParser = effectiveCustomVersionParser()
        const probed = await probeRemoteCliVersion({
          remote: options.remote,
          agentId: 'codex',
          executable: path,
          ...(effectiveVersionArgs() ? { versionArgs: effectiveVersionArgs() } : {}),
          ...(leadingRunnerArgs ? { prefixArgs: leadingRunnerArgs } : {}),
          ...(customParser ? { customParser } : {}),
          ...(activeSpec.env ? { env: activeSpec.env } : {}),
          timeoutMs: 10_000,
        })
        lastProbeStatus = probed.status
        probeSucceeded = probed.ok
        probedVer = probed.ok ? sanitizeEngineVersion(probed.parsedVersion ?? probed.rawVersion) : undefined
      } else {
        lastProbeStatus = 'missing'
      }
      const versionChanged =
        (probedVer !== undefined && ((prevObserved !== undefined && probedVer !== prevObserved) || (prevDetected !== undefined && probedVer !== prevDetected)))
        || (!path && prevVersion !== undefined)
      if (force || versionChanged) {
        invalidateOutdatedServers([spec.command, activeSpec.command, ...candidates], path)
      }
      if (probeSucceeded) detectedVersion = probedVer
      else if (force || !path || versionChanged) detectedVersion = undefined
    } else {
      const path = resolveLocalExecutable(candidates, activeSpec.env)
      const fp = path ? await statExecutableFingerprint(path, { bypassCache: true }) : undefined
      let probedVer: string | undefined
      let newStamp = fp?.stamp
      let probeSucceeded = false
      if (path) {
        const customParser = effectiveCustomVersionParser()
        const probed = await probeCliVersion({
          agentId: 'codex',
          executable: path,
          versionArgs: effectiveVersionArgs(),
          ...(leadingRunnerArgs ? { prefixArgs: leadingRunnerArgs } : {}),
          ...(customParser ? { customParser } : {}),
          ...(activeSpec.env ? { env: activeSpec.env } : {}),
          bypassCache: true,
        })
        lastProbeStatus = probed.status
        newStamp = probed.fingerprint?.stamp ?? fp?.stamp
        probeSucceeded = probed.ok
        probedVer = probed.ok ? sanitizeEngineVersion(probed.parsedVersion ?? probed.rawVersion) : undefined
      } else {
        lastProbeStatus = 'missing'
      }
      const fpChanged =
        (newStamp !== undefined && lastBinFingerprint !== undefined && newStamp !== lastBinFingerprint)
        || (path === undefined && lastBinFingerprint !== undefined)
      const versionChanged =
        probedVer !== undefined && (
          (prevObserved !== undefined && probedVer !== prevObserved)
          || (prevDetected !== undefined && probedVer !== prevDetected)
        )
      if (force || fpChanged || versionChanged) {
        invalidateOutdatedServers([spec.command, activeSpec.command, ...candidates], path)
      }
      lastBinFingerprint = newStamp
      if (path) {
        if (probeSucceeded) detectedVersion = probedVer
        else if (force || fpChanged) detectedVersion = undefined
      } else {
        detectedVersion = undefined
      }
    }
    if (currentVersion() !== prevVersion || currentCompatibility().status !== prevCompat) {
      notifyAdapterCapChanged()
    }
  }

  const triggerVersionFreshness = (): void => {
    if (refreshInFlight) return
    refreshInFlightForced = false
    refreshInFlight = refreshVersionImpl({ force: false }).catch(() => undefined).finally(() => {
      refreshInFlight = undefined
      refreshInFlightForced = false
    })
  }

  host = new CodexHost(spec, pool, {
    getSpec: () => resolveLaunchSpec(),
    getCliVersion: () => currentVersion(),
    getVersionArgs: () => effectiveVersionArgs(),
    getInstallHint: () => effectiveInstallHint(),
    getWithheldCommands: () => effectiveWithheldCommands(),
    diagnostics: adapterDiagnostics,
    onObservedVersion,
    onVersionFreshnessNeeded: triggerVersionFreshness,
    isRemote: Boolean(options.remote),
  })
  host.onCapabilitiesChanged(notifyAdapterCapChanged)

  return {
    kind: 'codex',
    version(): string | undefined {
      return sanitizeEngineVersion(currentVersion())
    },
    compatibility(): CliCompatibilityInfo {
      return currentCompatibility()
    },
    diagnostics(): readonly CliDiagnostic[] {
      return collectDiagnostics()
    },
    metadata(): AgentAdapterMetadata {
      const prof = effectiveProfile()
      return {
        ...(prof?.loginHint ? { loginHint: prof.loginHint } : {}),
        ...(prof?.loginCommand ? { loginCommand: prof.loginCommand } : {}),
        ...(prof?.resumeCommand ? { resumeCommand: prof.resumeCommand } : {}),
        ...(prof?.defaultModes ? { defaultModes: prof.defaultModes } : {}),
      }
    },
    async refreshVersion(): Promise<void> {
      if (refreshInFlight && !refreshInFlightForced) {
        await refreshInFlight.catch(() => undefined)
      }
      if (!refreshInFlight) {
        refreshInFlightForced = true
        refreshInFlight = refreshVersionImpl({ force: true }).finally(() => {
          refreshInFlight = undefined
          refreshInFlightForced = false
        })
      }
      await refreshInFlight
    },
    async detect(): Promise<DetectResult> {
      const prof = effectiveProfile()
      const candidates = getCandidateCommands(prof)
      const activeSpec = resolveLaunchSpec()
      const vArgs = effectiveVersionArgs()
      const leadingRunnerArgs = extractLeadingRunnerArgs(activeSpec.args)
      const prevVersion = currentVersion()
      const prevCompat = currentCompatibility().status
      if (options.remote) {
        const resolved = await resolveRemoteExecutable(candidates)
        if (!resolved) {
          lastProbeStatus = 'missing'
          const diags = collectDiagnostics()
          return {
            found: false,
            signedIn: 'unknown',
            probeStatus: 'missing',
            upgradeHint: effectiveInstallHint(),
            ...(diags.length > 0 ? { diagnostics: diags } : {}),
          }
        }
        const path = resolved.path
        const customParser = effectiveCustomVersionParser()
        const probed = await probeRemoteCliVersion({
          remote: options.remote,
          agentId: 'codex',
          executable: path,
          ...(vArgs ? { versionArgs: vArgs } : {}),
          ...(leadingRunnerArgs ? { prefixArgs: leadingRunnerArgs } : {}),
          ...(customParser ? { customParser } : {}),
          ...(activeSpec.env ? { env: activeSpec.env } : {}),
          timeoutMs: 10_000,
        })
        lastProbeStatus = probed.status
        const ver = probed.ok ? sanitizeEngineVersion(probed.parsedVersion ?? probed.rawVersion) : undefined
        const versionChanged = ver !== undefined && (
          (observedVersion !== undefined && ver !== observedVersion)
          || (detectedVersion !== undefined && ver !== detectedVersion)
        )
        if (versionChanged) {
          invalidateOutdatedServers([spec.command, activeSpec.command, ...candidates], path)
        }
        if (ver) detectedVersion = ver
        const postProf = effectiveProfile()
        const postSpec = resolveLaunchSpec()
        const compat = currentCompatibility()
        if (versionChanged && (currentVersion() !== prevVersion || compat.status !== prevCompat)) {
          notifyAdapterCapChanged()
        }
        const signedIn = postProf?.authCheck
          ? (await probeStructuredProfileAuth(postProf, path, {
              remote: options.remote,
              ...(postSpec.env ? { env: postSpec.env } : {}),
            })) ?? 'unknown'
          : 'unknown'
        const diags = collectDiagnostics()
        return {
          found: true,
          path,
          signedIn,
          ...(ver ? { version: ver } : {}),
          compatStatus: compat.status,
          ...(compat.minimumVersion ? { minimumVersion: compat.minimumVersion } : {}),
          ...(compat.warning ? { compatWarning: compat.warning } : {}),
          ...(compat.upgradeHint ? { upgradeHint: compat.upgradeHint } : {}),
          probeStatus: lastProbeStatus,
          ...(diags.length > 0 ? { diagnostics: diags } : {}),
        }
      }
      const path = resolveLocalExecutable(candidates, activeSpec.env)
      if (path === undefined) {
        lastProbeStatus = 'missing'
        const diags = collectDiagnostics()
        return {
          found: false,
          signedIn: 'unknown',
          probeStatus: 'missing',
          upgradeHint: effectiveInstallHint(),
          ...(diags.length > 0 ? { diagnostics: diags } : {}),
        }
      }
      const customParser = effectiveCustomVersionParser()
      const probed = await probeCliVersion({
        agentId: 'codex',
        executable: path,
        versionArgs: vArgs,
        ...(leadingRunnerArgs ? { prefixArgs: leadingRunnerArgs } : {}),
        ...(customParser ? { customParser } : {}),
        ...(activeSpec.env ? { env: activeSpec.env } : {}),
      })
      lastProbeStatus = probed.status
      const newStamp = probed.fingerprint?.stamp
      const ver = probed.ok ? sanitizeEngineVersion(probed.parsedVersion ?? probed.rawVersion) : undefined
      const fpChanged = newStamp !== undefined && lastBinFingerprint !== undefined && newStamp !== lastBinFingerprint
      const versionChanged = ver !== undefined && (
        (observedVersion !== undefined && ver !== observedVersion)
        || (detectedVersion !== undefined && ver !== detectedVersion)
      )
      if (fpChanged || versionChanged) {
        invalidateOutdatedServers([spec.command, activeSpec.command, ...candidates], path)
      }
      if (newStamp !== undefined) lastBinFingerprint = newStamp
      if (ver) detectedVersion = ver
      else if (fpChanged) detectedVersion = undefined
      const postProf = effectiveProfile()
      const postSpec = resolveLaunchSpec()
      const compat = currentCompatibility()
      if ((fpChanged || versionChanged) && (currentVersion() !== prevVersion || compat.status !== prevCompat)) {
        notifyAdapterCapChanged()
      }
      const signedIn = postProf?.authCheck
        ? (await probeStructuredProfileAuth(postProf, path, {
            ...(postSpec.env ? { env: postSpec.env } : {}),
          })) ?? 'unknown'
        : 'unknown'
      const diags = collectDiagnostics()
      return {
        found: true,
        path,
        signedIn,
        ...(ver ? { version: ver } : {}),
        compatStatus: compat.status,
        ...(compat.minimumVersion ? { minimumVersion: compat.minimumVersion } : {}),
        ...(compat.warning ? { compatWarning: compat.warning } : {}),
        ...(compat.upgradeHint ? { upgradeHint: compat.upgradeHint } : {}),
        probeStatus: lastProbeStatus,
        ...(diags.length > 0 ? { diagnostics: diags } : {}),
      }
    },
    async listModels(): Promise<ModelInfo[]> { return (await readCatalog()).models },
    async catalog(opts?: { background?: boolean; bypassCache?: boolean }): Promise<CatalogInfo> { return readCatalog(opts) },
    defaultModel(): string | undefined { return undefined },
    onCapabilitiesChanged(cb: () => void): () => void {
      adapterCapListeners.add(cb)
      return () => { adapterCapListeners.delete(cb) }
    },
    capabilities(): AgentCapabilities {
      const liveNative = new Set<string>()
      for (const h of allCodexHosts()) {
        for (const tn of h.getProbedNativeTools()) liveNative.add(tn)
      }
      const probedNativeTools = [...liveNative]
      const lowerProbed = new Set(probedNativeTools.map((t) => t.toLowerCase()))
      const probedHasBrowser = [...lowerProbed].some((t) => t === 'browser_subagent' || t === 'browser_use' || t.startsWith('browser_') || t.startsWith('playwright_'))
      const probedHasSchedule = lowerProbed.has('schedule') || lowerProbed.has('cron') || lowerProbed.has('cron_create') || lowerProbed.has('schedule_task')
      const probedHasReminder = lowerProbed.has('reminder') || lowerProbed.has('create_reminder')
      const probedHasMonitor = lowerProbed.has('watcher') || lowerProbed.has('monitor') || lowerProbed.has('create_watcher')
      const baseCaps: AgentCapabilities = {
        fork: 'native', ask: ['fork', 'snapshot'], steer: true,
        queue: { supported: true, durable: false }, withdraw: false, discover: true, resume: true,
        forkProbe: 'schema_confirmed_turn_unverified',
        transport: 'app-server', contextUsage: true, mcpServers: true, subagents: true,
        terminalHandoff: true, approvalEnforcement: true,
        commands: true, skills: true, planMode: true, compact: true,
        nativeFs: true,
        nativeExec: true,
        nativeWeb: true,
        nativeBrowser: probedHasBrowser,
        nativeSchedule: probedHasSchedule,
        nativeReminder: probedHasReminder,
        nativeMonitor: probedHasMonitor,
        ...(probedNativeTools.length > 0 ? { probedNativeTools } : {}),
      }
      const ov = effectiveProfile()?.capabilityOverrides
      return ov ? mergeAgentCapabilities(baseCaps, ov) : baseCaps
    },
    async listCommands(opts?: { cwd?: string | undefined; sessionId?: string | undefined }): Promise<CommandListResult> {
      if (opts?.sessionId) {
        for (const h of allCodexHosts()) {
          const s = [...h.threads].find((t) => t.sessionId === opts.sessionId && !t.dead)
          if (s) return s.listCommands()
        }
      }
      return host.withServerLease('commands', async () => {
        const res = await host.listCommandsForCwd(opts?.cwd)
        return { ...res, source: 'runtime' as const }
      })
    },
    async configure(opts: ConfigureSessionOptions): Promise<unknown> {
      if (opts.permissionMode !== undefined) return { hotSwitched: false }
      let s: CodexSession | undefined
      let targetHost: CodexHost = host
      for (const h of allCodexHosts()) {
        const hit = [...h.threads].find((t) => t.sessionId === opts.sessionId && !t.dead && t.threadId !== undefined)
        if (hit) { s = hit; targetHost = h; break }
      }
      if (!s || !s.threadId) return { hotSwitched: false }
      if (!s.server || s.server.exited) {
        await targetHost.ensure()
      }
      const updatePatch: Record<string, unknown> = {}
      const prevModel = s.model
      const prevEffort = s.effort
      const prevPlan = s.planMode
      const prevModeId = s.modeId
      const prevPermModeId = s.lastPermissionModeId

      let nextModel = s.model
      let modelChanged = false
      if (opts.model !== undefined) {
        nextModel = opts.model && opts.model !== 'default' ? opts.model : undefined
        if (nextModel !== s.model) {
          modelChanged = true
          updatePatch.model = nextModel ?? null
        }
      }
      let nextEffort = s.effort
      let effortChanged = false
      if (opts.effort !== undefined) {
        const rawEffort = opts.effort ?? undefined
        nextEffort = rawEffort !== undefined ? targetHost.clampEffortForModel(nextModel, rawEffort) : undefined
        if (nextEffort !== s.effort) {
          effortChanged = true
          updatePatch.effort = nextEffort ?? null
        }
      } else if (modelChanged && s.effort !== undefined) {
        const clamped = targetHost.clampEffortForModel(nextModel, s.effort)
        if (clamped !== s.effort) {
          nextEffort = clamped
          effortChanged = true
          updatePatch.effort = nextEffort ?? null
        }
      }
      let modeChanged = false
      let nextPlan = s.planMode
      let nextModeId = s.modeId
      let nextPermModeId = s.lastPermissionModeId
      let nextPendingSandbox: CodexPermissionModeId | undefined
      let nextPendingApproval: 'on-request' | 'never' | undefined

      if (opts.planMode !== undefined || opts.modeId !== undefined) {
        if (isCodexBotReadOnlyLocked(s.botRuntime)) {
          const requestedNonReadOnlyMode =
            typeof opts.modeId === 'string' && opts.modeId.trim() !== '' && opts.modeId !== 'read-only' && opts.modeId !== 'plan'
          const clearingModeId =
            opts.modeId === null || (typeof opts.modeId === 'string' && opts.modeId.trim() === '')
          const leavingPlanWithoutReadOnly =
            (opts.planMode === false || clearingModeId)
            && opts.modeId !== 'read-only'
            && opts.modeId !== 'plan'
            && opts.planMode !== true
          if (requestedNonReadOnlyMode || leavingPlanWithoutReadOnly) {
            throw new Error('E_FORBIDDEN: cannot escalate sandbox mode on a read-only locked Bot session')
          }
        } else if (s.botRuntime && isCodexPermissionModeId(opts.modeId)) {
          const requestedSandbox = CODEX_PERMISSION_PROFILES[opts.modeId].sandbox
          if (clampCodexBotSandbox(requestedSandbox, s.botRuntime) !== requestedSandbox) {
            throw new Error(`E_FORBIDDEN: cannot escalate Codex sandbox mode to "${requestedSandbox}" past Bot policy ceiling`)
          }
        }
        // Temporarily project candidate model/effort so `buildCollaborationMode` reflects the requested change.
        s.model = nextModel
        s.effort = nextEffort
        try {
          if (isCodexPermissionModeId(opts.modeId)) {
            const prof = CODEX_PERMISSION_PROFILES[opts.modeId]
            if (s.planMode !== false || s.modeId !== opts.modeId) {
              nextPlan = false
              nextModeId = opts.modeId
              nextPermModeId = opts.modeId
              modeChanged = true
            }
            nextPendingSandbox = prof.sandbox
            nextPendingApproval = s.botRuntime ? 'on-request' : prof.approvalPolicy
            updatePatch.sandbox = prof.sandbox
            updatePatch.approvalPolicy = nextPendingApproval
            const collab = await targetHost.buildCollaborationMode(s, 'default')
            if (collab !== undefined) updatePatch.collaborationMode = collab
          } else {
            const targetCollab: 'plan' | 'default' = opts.planMode === true || opts.modeId === 'plan' ? 'plan' : 'default'
            const resolvedModeId = targetCollab === 'plan'
              ? 'plan'
              : (opts.modeId === 'default'
                ? 'default'
                : (s.lastPermissionModeId && (targetHost.hasPermissionProfiles() || Boolean(s.botRuntime)) ? s.lastPermissionModeId : 'default'))
            if (s.planMode !== (targetCollab === 'plan') || s.modeId !== resolvedModeId) {
              nextPlan = targetCollab === 'plan'
              nextModeId = resolvedModeId
              modeChanged = true
            }
            if (prevPlan && targetCollab === 'default' && s.pendingTurnSandbox) {
              nextPendingSandbox = s.pendingTurnSandbox
              nextPendingApproval = s.pendingTurnApprovalPolicy
              updatePatch.sandbox = s.pendingTurnSandbox
              if (s.pendingTurnApprovalPolicy) updatePatch.approvalPolicy = s.pendingTurnApprovalPolicy
            }
            const collab = await targetHost.buildCollaborationMode(s, targetCollab)
            if (collab !== undefined) updatePatch.collaborationMode = collab
          }
        } finally {
          s.model = prevModel
          s.effort = prevEffort
        }
      }

      if (Object.keys(updatePatch).length > 0) {
        try {
          const outcome = await targetHost.tryUpdateThreadSettings(s, updatePatch)
          if (outcome.status === 'unsupported') {
            // Older Codex CLI without `thread/settings/update` cannot unset a previously applied model/effort override
            // via `turn/start` (omitting the field keeps the old thread override). Be honest so the hub reopens cleanly.
            const resettingOverriddenModel = modelChanged && nextModel === undefined && s.threadHasModelOverride
            const resettingOverriddenEffort = effortChanged && nextEffort === undefined && s.threadHasEffortOverride
            if (resettingOverriddenModel || resettingOverriddenEffort) {
              s.model = prevModel
              s.effort = prevEffort
              s.planMode = prevPlan
              s.modeId = prevModeId
              s.lastPermissionModeId = prevPermModeId
              return { hotSwitched: false }
            }
            if (modelChanged) s.dirtyModel = true
            if (nextPendingSandbox !== undefined) {
              s.dirtySandbox = true
              s.pendingTurnSandbox = nextPendingSandbox
            }
            if (nextPendingApproval !== undefined) {
              s.dirtyApproval = true
              s.pendingTurnApprovalPolicy = nextPendingApproval
            }
          } else {
            const appliedSet = new Set(outcome.appliedFields)
            const skippedSet = new Set(outcome.skippedFields)
            if (modelChanged) {
              s.dirtyModel = !appliedSet.has('model')
              if (appliedSet.has('model')) s.threadHasModelOverride = nextModel !== undefined
            }
            if (effortChanged && appliedSet.has('effort')) {
              s.threadHasEffortOverride = nextEffort !== undefined
            }
            if (nextPendingSandbox !== undefined) {
              s.dirtySandbox = skippedSet.has('sandbox') || !appliedSet.has('sandbox')
              s.pendingTurnSandbox = nextPendingSandbox
            }
            if (nextPendingApproval !== undefined) {
              s.dirtyApproval = skippedSet.has('approvalPolicy') || !appliedSet.has('approvalPolicy')
              s.pendingTurnApprovalPolicy = nextPendingApproval
            }
          }
        } catch (err) {
          s.model = prevModel
          s.effort = prevEffort
          s.planMode = prevPlan
          s.modeId = prevModeId
          s.lastPermissionModeId = prevPermModeId
          const typedErr = classifyCodexSettingsError(err)
          if (typedErr) throw typedErr
          // Unexpected non-method-unavailable failure: record diagnostic and never lie `{ hotSwitched: true }`.
          targetHost.recordDiagnostic(
            'codex_configure_failed',
            'warn',
            `thread/settings/update failed: ${errorMessageOf(err).slice(0, 160)}`,
          )
          return { hotSwitched: false }
        }
      }

      if (prevPlan && !nextPlan) {
        // Leaving plan mode: ensure the next normal turn restores non-plan sandbox/approval policy.
        s.dirtySandbox = true
        s.dirtyApproval = true
      }

      s.model = nextModel
      s.effort = nextEffort
      s.planMode = nextPlan
      s.modeId = nextModeId
      s.lastPermissionModeId = nextPermModeId

      if (modelChanged && nextModel) s.emit({ kind: 'model', model: nextModel })
      if (effortChanged && nextEffort) s.emit({ kind: 'effort', effort: nextEffort })
      if (modeChanged && s.modeId) {
        const tier = isCodexPermissionModeId(s.modeId) ? tierForNativeMode('codex', s.modeId) : undefined
        s.emit({ kind: 'mode_changed', planMode: s.planMode, modeId: s.modeId, ...(tier !== undefined ? { permissionMode: tier } : {}) })
      }
      return {
        hotSwitched: true,
        planMode: s.planMode,
        ...(s.model ? { model: s.model } : {}),
        ...(s.effort ? { effort: s.effort } : {}),
        ...(s.modeId ? { modeId: s.modeId } : {}),
      }
    },
    async listSessions(cwd?: string): Promise<EngineSessionMeta[]> {
      return host.withServerLease('sessions', async (rpc) => {
        const out: EngineSessionMeta[] = []
        let cursor: string | null = null
        for (let page = 0; page < 10; page++) { // real schema: {data, nextCursor}; timestamps are epoch SECONDS
          const r = (await rpc.request('thread/list', { limit: 100, sortKey: 'updated_at', ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) }, { timeout: 30_000 })) as { data?: Array<Record<string, unknown>>; threads?: Array<Record<string, unknown>>; nextCursor?: string | null } | undefined
          for (const t of r?.data ?? r?.threads ?? []) {
            if (t.ephemeral === true) continue
            const subMeta = codexSubagentMetaFromThread(t)
            const parentRef = subMeta?.parentThreadId ?? nonEmptyStr(t.parentThreadId)
            out.push({
              engineRef: String(t.id), cwd: typeof t.cwd === 'string' ? t.cwd : undefined,
              // Engine NAME only: `preview` is the first user message, and the platform must not turn owner text into a title.
              title: cleanSessionTitle(t.name, { fromModel: false }) ?? '',
              lastAt: typeof t.updatedAt === 'number' ? t.updatedAt * (t.updatedAt < 1e12 ? 1000 : 1) : undefined,
              createdAt: typeof t.createdAt === 'number' ? t.createdAt * (t.createdAt < 1e12 ? 1000 : 1) : undefined,
              startedBy: 'device' as const, engine: 'codex',
              ...(parentRef !== undefined ? { parentEngineRef: parentRef } : {}),
            })
          }
          cursor = r?.nextCursor ?? null
          if (cursor === null) break
        }
        return out
      })
    },
    askSide(o: SideAskOptions): Promise<SideAskResult> { return host.askSide(o) },
    /** Engine-model title fallback: one ephemeral snapshot thread, a tiny prompt, no platform session touched. */
    async suggestTitle(snapshot: string): Promise<string | undefined> {
      const r = await host.askSide({
        mode: 'snapshot', cwd: lastSessionCwd ?? tmpdir(), snapshot,
        question: 'Give this conversation a concise title (2-6 words in English, or 6-18 characters in Chinese; same language as the conversation). Reply with only the title, no quotes or trailing punctuation.',
        timeoutMs: 30_000, maxReplyChars: 80,
      })
      return r.text
    },
    async syncTitle(engineRef: string, title: string): Promise<boolean> {
      const clean = title.trim().slice(0, 200)
      if (!engineRef || !clean) return false
      try {
        return await host.withServerLease('sync-title', async (rpc) => {
          await setThreadNameWithRetry(rpc, engineRef, clean)
          return true
        })
      } catch {
        return false
      }
    },
    async open(opts: OpenOptions): Promise<AdapterSession> {
      const prof = effectiveProfile()
      const enforceMin = (options.enforceMinimumVersion === true || prof?.enforceMinimumVersion === true)
        && prof?.ignoreMinimumVersion !== true
      const preCompat = currentCompatibility()
      if (enforceMin && preCompat.status === 'too_old') {
        throw makeCliTooOldError('codex', preCompat, effectiveDisplayName(prof))
      }
      let targetHost = host
      if (opts.botRuntime) {
        // Isolated Bot runtime: dedicated CodexHost with isolated CODEX_HOME, HOME, config.toml, and AA_BOT_MCP_TOKEN!
        const botPermissionMode = opts.botRuntime.permissionMode
        const botIsolatedEnv = { ...opts.botRuntime.isolatedEnv }
        const botFingerprint = createHash('sha256')
          .update(JSON.stringify({
            botToken: opts.botRuntime.botToken,
            providerAuth: opts.botRuntime.providerAuth ?? null,
            externalMcpServers: opts.botRuntime.externalMcpServers.map((e) => ({ slug: e.slug, name: e.name, url: e.url })),
            codeWritePolicy: opts.botRuntime.codeWritePolicy ?? null,
            docsEnabled: opts.botRuntime.docsEnabled ?? null,
          }))
          .digest('hex')
          .slice(0, 24)
        const hostKey = `${opts.botRuntime.botId}\u0000${opts.botRuntime.configDir}\u0000${botFingerprint}\u0000${opts.botRuntime.permissionMode}\u0000${opts.botRuntime.permissionModeId ?? ''}\u0000${opts.botRuntime.executionStance ?? ''}\u0000${opts.botRuntime.nativeToolPolicy ?? ''}\u0000${opts.botRuntime.headless ? '1' : '0'}`
        const resolveBotSpec = (): CodexServerSpec => {
          const baseLaunch = resolveLaunchSpec(botPermissionMode)
          return {
            command: baseLaunch.command,
            ...(baseLaunch.args ? { args: [...baseLaunch.args] } : {}),
            ...(baseLaunch.fallbackArgs !== undefined ? { fallbackArgs: [...baseLaunch.fallbackArgs] } : {}),
            ...(baseLaunch.commandCandidates ? { commandCandidates: [...baseLaunch.commandCandidates] } : {}),
            ...(baseLaunch.extraSearchDirs ? { extraSearchDirs: [...baseLaunch.extraSearchDirs] } : {}),
            env: { ...(baseLaunch.env ?? {}), ...botIsolatedEnv },
            isolatedEnv: true,
            configKey: hostKey,
          }
        }
        const isolatedSpec = resolveBotSpec()
        let existingBotHost = botHosts.get(hostKey)
        if (!existingBotHost) {
          // Retire any superseded host for this same botId (e.g. rotated token / permission / config.toml change)
          // safely: drain busy hosts until their active turns/side-asks finish instead of force-killing them mid-turn!
          for (const [k, oldHost] of botHosts) {
            if (k.startsWith(`${opts.botRuntime.botId}\u0000`) && k !== hostKey) {
              botHosts.delete(k)
              oldHost.markServerOutdated()
              if (oldHost.hasActiveWork()) {
                drainingBotHosts.add(oldHost)
                oldHost.setOnIdle(() => {
                  drainingBotHosts.delete(oldHost)
                  void oldHost.close().catch(() => undefined)
                })
              } else {
                void oldHost.close().catch(() => undefined)
              }
            }
          }
          existingBotHost = new CodexHost(isolatedSpec, pool, {
            getSpec: resolveBotSpec,
            getCliVersion: () => currentVersion(),
            getVersionArgs: () => effectiveVersionArgs(),
            getInstallHint: () => effectiveInstallHint(),
            getWithheldCommands: () => effectiveWithheldCommands(),
            diagnostics: adapterDiagnostics,
            onObservedVersion,
            onVersionFreshnessNeeded: triggerVersionFreshness,
            isRemote: Boolean(options.remote),
          })
          existingBotHost.onCapabilitiesChanged(notifyAdapterCapChanged)
          botHosts.set(hostKey, existingBotHost)
        }
        targetHost = existingBotHost
      }
      const specOverride = opts.botRuntime ? undefined : resolveLaunchSpec(opts.mode)
      let srv: PooledCodexServer
      try {
        srv = await targetHost.ensureServer({
          allowDraining: false,
          ...(specOverride ? { specOverride } : {}),
        })
      } catch (ensureErr) {
        if (!(ensureErr instanceof ProtocolError)) {
          const failProf = effectiveProfile()
          const failCompat = currentCompatibility()
          if (failCompat.status === 'too_old' && isCodexCliCompatStartupError(ensureErr)) {
            throw makeCliTooOldError('codex', failCompat, effectiveDisplayName(failProf))
          }
        }
        throw ensureErr
      }
      // Re-check minimum version after handshake in case `initialize.userAgent` revealed a too-old binary
      // or matched a `versionRules[]` rule enabling/disabling `enforceMinimumVersion`.
      const postProf = effectiveProfile()
      const postEnforceMin = (options.enforceMinimumVersion === true || postProf?.enforceMinimumVersion === true)
        && postProf?.ignoreMinimumVersion !== true
      const postCompat = currentCompatibility()
      if (postEnforceMin && postCompat.status === 'too_old') {
        srv.markOutdated()
        targetHost.markServerOutdated()
        throw makeCliTooOldError('codex', postCompat, effectiveDisplayName(postProf))
      }
      let rpc: JsonRpcPeer = srv.rpc
      const s = new CodexSession(opts.sessionId, targetHost, idleMs)
      s.botRuntime = opts.botRuntime
      s.sessionAttachmentDir = opts.sessionAttachmentDir
      targetHost.trackThread(s, srv)
      try {
        const effectiveCwd = opts.botRuntime ? resolveBotWorkingDir(opts.botRuntime, opts.cwd) : opts.cwd
        if (!opts.botRuntime) lastSessionCwd = opts.cwd
        const requestedBotModeId = opts.botRuntime?.permissionModeId ?? opts.modeId
        const explicitProf = isCodexPermissionModeId(requestedBotModeId) ? CODEX_PERMISSION_PROFILES[requestedBotModeId] : undefined
        const botPermissionTier = opts.botRuntime?.permissionMode ?? 'full'
        const effectiveTier = opts.botRuntime ? botPermissionTier : (opts.mode ?? 'full')
        const botPlanOpen = Boolean(opts.botRuntime && (requestedBotModeId === 'plan' || opts.planMode === true))
        const isReadonlyPolicyBot = isCodexBotReadOnlyLocked(opts.botRuntime)
        const rawBotBaseSandbox: CodexPermissionModeId = isReadonlyPolicyBot
          ? 'read-only'
          : (explicitProf ? explicitProf.sandbox : SANDBOX[botPermissionTier])
        const botBaseSandbox: CodexPermissionModeId = clampCodexBotSandbox(rawBotBaseSandbox, opts.botRuntime)
        const botSandbox: CodexPermissionModeId = botPlanOpen ? 'read-only' : botBaseSandbox
        const explicitModelOverride = opts.model && opts.model !== 'default' ? opts.model : undefined
        const effectiveModel = explicitModelOverride ?? opts.botRuntime?.providerAuth?.model
        const effectiveInstructions = opts.botRuntime ? opts.botRuntime.systemContract : opts.system
        const permissionFields = opts.botRuntime
          ? { sandbox: botSandbox, approvalPolicy: 'on-request' as const }
          : explicitProf
            ? { sandbox: explicitProf.sandbox, approvalPolicy: explicitProf.approvalPolicy }
            : { sandbox: SANDBOX[effectiveTier], approvalPolicy: (effectiveTier === 'full' ? 'never' : 'on-request') as 'never' | 'on-request' }
        const params: Record<string, unknown> = {
          cwd: effectiveCwd,
          ...(effectiveInstructions ? { developerInstructions: effectiveInstructions } : {}),
          ...(effectiveModel && effectiveModel !== 'default' ? { model: effectiveModel } : {}),
          ...permissionFields,
        }
        s.model = effectiveModel && effectiveModel !== 'default' ? effectiveModel : undefined
        s.effort = opts.effort
        s.cwd = effectiveCwd
        // Anchor `lastPermissionModeId`/`pendingTurnSandbox` to the Bot's configured non-plan sandbox so exiting
        // Plan Mode restores configured write permissions instead of staying permanently clamped to `'read-only'`.
        const restoredSandbox: CodexPermissionModeId = opts.botRuntime ? botBaseSandbox : permissionFields.sandbox
        s.lastPermissionModeId = restoredSandbox
        s.pendingTurnSandbox = restoredSandbox
        s.pendingTurnApprovalPolicy = permissionFields.approvalPolicy
        if (opts.botRuntime) {
          s.planMode = botPlanOpen
          s.modeId = botPlanOpen ? 'plan' : botSandbox
        } else {
          if (opts.planMode === true || opts.modeId === 'plan') {
            s.planMode = true
            s.modeId = 'plan'
          } else if (explicitProf) {
            s.planMode = false
            s.modeId = explicitProf.sandbox
          } else if (opts.modeId === 'default') {
            s.planMode = false
            s.modeId = 'default'
          } else if (opts.planMode === false) {
            s.planMode = false
            s.modeId = undefined
          }
        }
        const protectBotSystemContract = Boolean(opts.botRuntime?.systemContract)
        const computeThreadMcpConfig = (activeSrv: PooledCodexServer) => {
          const ver = activeSrv.cliVersion ?? targetHost.serverCliVersion() ?? detectedVersion
          return !opts.botRuntime && opts.pluginMcp && supportsCodexThreadMcp(ver)
            ? buildCodexThreadMcpConfig(opts.pluginMcp)
            : undefined
        }
        if (opts.engineRef !== undefined) {
          s.threadId = opts.engineRef
          // Omit `model` on `thread/resume` unless explicitly requested as an override (preserves saved model/provider/effort).
          const resumeBaseParams: Record<string, unknown> = {
            threadId: opts.engineRef,
            cwd: effectiveCwd,
            ...(effectiveInstructions ? { developerInstructions: effectiveInstructions } : {}),
            ...(explicitModelOverride ? { model: explicitModelOverride } : {}),
            ...permissionFields,
          }
          const allowMinimalResume = !protectBotSystemContract && 'developerInstructions' in resumeBaseParams
          const requestResume = async (activeRpc: JsonRpcPeer, activeSrv: PooledCodexServer): Promise<Record<string, unknown> | undefined> => {
            const activeMcpConfig = computeThreadMcpConfig(activeSrv)
            const resumeTiers: CodexRpcParamTier[] = activeMcpConfig
              ? [
                  { label: 'with-mcp-and-excludeTurns', params: { ...resumeBaseParams, config: activeMcpConfig, excludeTurns: true } },
                  {
                    label: 'with-mcp-no-excludeTurns',
                    params: { ...resumeBaseParams, config: activeMcpConfig },
                    when: (err) => !/mcp_servers|config|timed out|timeout|\bmcp\b/i.test(errorMessageOf(err)),
                  },
                  {
                    label: 'no-mcp-with-excludeTurns',
                    params: { ...resumeBaseParams, excludeTurns: true },
                    when: (err, prev) =>
                      prev.label !== 'with-mcp-no-excludeTurns'
                      && !/excludeTurns|exclude_turns/i.test(errorMessageOf(err)),
                  },
                  { label: 'baseline', params: resumeBaseParams },
                  ...(allowMinimalResume
                    ? [{ label: 'minimal', params: stripOptionalThreadStartFields(resumeBaseParams), when: isMinimalThreadFieldError }]
                    : []),
                ]
              : [
                  { label: 'with-excludeTurns', params: { ...resumeBaseParams, excludeTurns: true } },
                  { label: 'baseline', params: resumeBaseParams },
                  ...(allowMinimalResume
                    ? [{ label: 'minimal', params: stripOptionalThreadStartFields(resumeBaseParams), when: isMinimalThreadFieldError }]
                    : []),
                ]
            const call = await targetHost.request('thread/resume', resumeTiers, {
              rpc: activeRpc,
              timeout: 30_000,
              fallbackLevel: (ev) => (activeMcpConfig && !ev.toLabel.startsWith('with-mcp') ? 'warn' : 'info'),
              isFallbackError: (err, tier) => {
                const msg = errorMessageOf(err)
                // Do not waste param-fallback tiers on lifecycle/missing-thread errors handled by the resume recovery ladder.
                if (
                  ARCHIVED_RESUME_RE.test(msg)
                  || CLOSING_OR_WRITER_RE.test(msg)
                  || STUCK_LOCAL_WRITER_RE.test(msg)
                  || MISSING_ROLLOUT_RE.test(msg)
                ) {
                  return false
                }
                if (tier.label.startsWith('with-mcp')) {
                  return isCodexInvalidParams(err) || /mcp_servers|config|timed out|timeout|\bmcp\b/i.test(msg)
                }
                return isCodexInvalidParams(err)
              },
            })
            if (activeMcpConfig && !call.tierLabel.startsWith('with-mcp')) {
              s.emit({
                kind: 'notice',
                tone: 'info',
                code: 'W_CODEX_THREAD_MCP_FALLBACK',
                text: 'Codex app-server declined thread-scoped plugin MCP config on resume; continuing with developerInstructions baseline.',
              })
            }
            return call.result as Record<string, unknown> | undefined
          }
          const attemptResumeWithRecovery = async (): Promise<Record<string, unknown> | undefined> => {
            let activeRpc = rpc
            let activeSrv = srv
            let retriedArchive = false
            let retriedStuckWriter = false
            let writerRetryIdx = 0
            while (true) {
              try {
                return await requestResume(activeRpc, activeSrv)
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err)
                // 1. Archived thread -> `thread/unarchive` and retry once.
                if (!retriedArchive && ARCHIVED_RESUME_RE.test(msg)) {
                  retriedArchive = true
                  await activeRpc.request('thread/unarchive', { threadId: opts.engineRef }, { timeout: 30_000 }).catch((unErr) => {
                    const uMsg = unErr instanceof Error ? unErr.message : String(unErr)
                    if (!/no archived rollout found/i.test(uMsg)) throw err
                  })
                  continue
                }
                // 2. Transient closing / active writer -> short bounded backoff retries.
                if (writerRetryIdx < RESUME_TRANSIENT_DELAYS_MS.length && CLOSING_OR_WRITER_RE.test(msg)) {
                  const delay = RESUME_TRANSIENT_DELAYS_MS[writerRetryIdx++]!
                  await new Promise((r) => setTimeout(r, delay))
                  continue
                }
                // 3. Codex 0.174 stuck live local writer -> detach `s` from srv1 BEFORE marking outdated / spawning srv2
                //    so srv1 exiting during respawn can NEVER mark `s.dead = true` or emit a spurious `exited` event!
                if (!retriedStuckWriter && STUCK_LOCAL_WRITER_RE.test(msg)) {
                  retriedStuckWriter = true
                  targetHost.detachThread(s)
                  srv.markOutdated()
                  targetHost.markServerOutdated()
                  srv = await targetHost.ensureServer({
                    allowDraining: false,
                    ...(specOverride ? { specOverride } : {}),
                  })
                  activeSrv = srv
                  activeRpc = srv.rpc
                  rpc = activeRpc
                  targetHost.trackThread(s, srv)
                  continue
                }
                throw err
              }
            }
          }
          try {
            const resumed = await attemptResumeWithRecovery()
            if (explicitModelOverride) s.threadHasModelOverride = true
            if (typeof resumed?.model === 'string' && resumed.model.trim() && s.model === undefined) {
              s.model = resumed.model.trim()
            }
            if (typeof resumed?.modelProvider === 'string' && resumed.modelProvider.trim()) {
              s.modelProvider = resumed.modelProvider.trim()
            }
            if (!opts.botRuntime && opts.planMode === undefined && opts.modeId === undefined && resumed?.collaborationMode !== undefined) {
              const rawMode = resumed.collaborationMode
              const modeId = typeof rawMode === 'string'
                ? rawMode
                : typeof recOf(rawMode)?.mode === 'string'
                  ? String(recOf(rawMode)!.mode)
                  : undefined
              if (modeId) {
                if (modeId === 'plan') {
                  s.modeId = 'plan'
                  s.planMode = true
                } else if (modeId === 'default') {
                  // Codex collaborationMode='default' only means "not Plan mode", not a permission tier;
                  // preserve `lastPermissionModeId` so permission-profile servers keep `danger-full-access` / `workspace-write`.
                  s.planMode = false
                } else {
                  s.modeId = modeId
                  s.planMode = false
                }
              }
            }
            targetHost.claimRootThread(s, opts.engineRef)
            if (s.planMode) await targetHost.applyCollaborationMode(s, 'plan')
            return s
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err)
            // 4. ONLY fall back to fresh `thread/start` when the error proves the rollout/thread is gone.
            //    Never silently wipe a saved conversation on transient, auth, timeout, model, or writer errors!
            if (!MISSING_ROLLOUT_RE.test(detail)) {
              throw err
            }
            s.threadId = undefined
            s.emit({ kind: 'notice', tone: 'warn', code: 'E_CODEX_RESUME_FALLBACK', text: `Could not resume thread ${opts.engineRef}; started a fresh thread (${detail.slice(0, 160)})` })
          }
        }
        // Mark `threadSource: 'user'` so Codex Desktop recognizes sessions created here as normal user threads;
        // per Spike S2, optionally pass thread-scoped `config.mcp_servers.aa` for ordinary sessions (NEVER touch CODEX_HOME!)
        // and fail-open to `developerInstructions`-only / minimal `thread/start` if the server rejects newer fields.
        const threadMcpConfig = computeThreadMcpConfig(srv)
        const allowMinimalStart = !protectBotSystemContract
          && ('developerInstructions' in params || 'ephemeral' in params || 'experimentalRawEvents' in params)
        type ThreadStartReply = { thread?: { id?: string }; threadId?: string; model?: string; modelProvider?: string } | undefined
        const startTiers: CodexRpcParamTier[] = threadMcpConfig
          ? [
              { label: 'with-mcp-and-threadSource', params: { ...params, config: threadMcpConfig, threadSource: 'user' } },
              {
                label: 'with-mcp-no-threadSource',
                params: { ...params, config: threadMcpConfig },
                when: (err) => {
                  const msg = errorMessageOf(err)
                  return /threadSource/i.test(msg) && !/mcp_servers|config|timed out|timeout|\bmcp\b/i.test(msg)
                },
              },
              {
                label: 'no-mcp-with-threadSource',
                params: { ...params, threadSource: 'user' },
                when: (_err, prev) => prev.label !== 'with-mcp-no-threadSource',
              },
              { label: 'baseline', params },
              ...(allowMinimalStart
                ? [{ label: 'minimal', params: stripOptionalThreadStartFields(params), when: isMinimalThreadFieldError }]
                : []),
            ]
          : [
              { label: 'with-threadSource', params: { ...params, threadSource: 'user' } },
              { label: 'baseline', params },
              ...(allowMinimalStart
                ? [{ label: 'minimal', params: stripOptionalThreadStartFields(params), when: isMinimalThreadFieldError }]
                : []),
            ]
        const startCall = await targetHost.request('thread/start', startTiers, {
          rpc,
          timeout: 60_000,
          fallbackLevel: (ev) => (threadMcpConfig && !ev.toLabel.startsWith('with-mcp') ? 'warn' : 'info'),
          isFallbackError: (err, tier) => {
            const msg = errorMessageOf(err)
            if (tier.label.startsWith('with-mcp')) {
              return isCodexInvalidParams(err) || /threadSource|mcp_servers|config|timed out|timeout|\bmcp\b/i.test(msg)
            }
            if (tier.label === 'no-mcp-with-threadSource' || tier.label === 'with-threadSource') {
              return isCodexInvalidParams(err) || /threadSource/i.test(msg)
            }
            return isCodexInvalidParams(err)
          },
        })
        if (threadMcpConfig && !startCall.tierLabel.startsWith('with-mcp')) {
          s.emit({ kind: 'notice', tone: 'info', code: 'W_CODEX_THREAD_MCP_FALLBACK', text: 'Codex app-server declined thread-scoped plugin MCP config; continuing with developerInstructions baseline.' })
        }
        const r = startCall.result as ThreadStartReply
        if (params.model !== undefined) s.threadHasModelOverride = true
        if (typeof r?.model === 'string') s.model = r.model
        if (typeof r?.modelProvider === 'string' && r.modelProvider.trim()) s.modelProvider = r.modelProvider.trim()
        const id = r?.thread?.id ?? r?.threadId
        if (id === undefined) throw new Error('thread/start returned no id')
        targetHost.claimRootThread(s, id)
        if (s.planMode) await targetHost.applyCollaborationMode(s, 'plan')
        if (opts.title && opts.title.trim()) {
          void setThreadNameWithRetry(rpc, id, opts.title.trim().slice(0, 200)).catch(() => undefined)
        }
        return s
      } catch (err) {
        targetHost.forget(s)
        throw err
      }
    },
    async dispose(): Promise<void> {
      await Promise.all(allCodexHosts().map((h) => h.close().catch(() => undefined)))
      botHosts.clear()
      drainingBotHosts.clear()
      if (ownsPool) {
        await pool.disposeAll()
      }
    },
  }
}

export type { Thread }
