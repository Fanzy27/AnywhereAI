/**
 * Generalized ACP (Agent Client Protocol) adapter supporting 22+ built-in coding agent CLIs plus custom ACP agents.
 * Rebuilt on top of Orca's `AcpJsonRpcPeer`, POSIX process-group supervisor, and dialect hooks
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.; earlier DS-Bot Apache-2.0 lineage kept in NOTICE).
 *
 * Capabilities:
 *  - Incremental NDJSON framing with 16 MiB oversized-line safety + 32 MiB write backpressure queue.
 *  - Supervised POSIX process group + crash ownership journal (and pluggable RemoteSpawnTransport for SSH stdio relay).
 *  - Full ACP lifecycle: `initialize` (capability negotiation), optional `authenticate`, `session/new`,
 *    `session/load` / `session/resume`, `session/list`, `session/fork` (when advertised), `session/prompt`,
 *    `session/cancel`, `session/set_mode`, `session/set_config_option`, `session/set_model`.
 *  - Pre-session model catalog probing (initialize / CLI command / disposable session), idle process reclaim.
 *  - Native permission approval (`session/request_permission`), permission-tier enforcement, structured question forms
 *    (`elicitation/create` / `session/request_form`), full history import via `session/load`, and read-only fork `askSide`.
 */
import { extractToolCallDescription } from './background-helpers.ts'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, mkdtempSync, openSync, readSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import {
  boundText,
  canonicalizeToolStart,
  classifyFailure,
  classifyUpstreamMediaError,
  cleanSessionTitle,
  compactDiffToHunks,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  deriveDiffs,
  extractSubagentIdsFromOutput,
  formatAttachmentMediaError,
  ProtocolError,
  resolveTierForNativeMode,
  subagentCallOf,
  utf8ByteLength,
  type AgentCapabilities,
  type AgentModeDecl,
  type CliDiagnostic,
  type CliProbeStatus,
  type DiffFile,
  type InputOrigin,
  type SessionEventDraft,
  type SlashCommandDecl,
} from '@anywhereai/protocol'
import { cleanEnv, findExecutable, resolveSpawnLaunch, stripAnsiAndCr } from './env.ts'
import {
  CliDiagnosticsCollector,
  extractRejectedCliFlag,
  UNKNOWN_CLI_FLAG_RE,
} from './cli-specs.ts'
import {
  computeCatalogInputStamp,
  evaluateCliVersionCompat,
  findExecutablePastNamesakes,
  isAntigravityIdeLauncher,
  isVsCodeCopilotShim,
  makeCliTooOldError,
  parseAgentCliVersion,
  probeCliVersion,
  probeRemoteCliVersion,
  sanitizeEngineVersion,
  statExecutableFingerprint,
  type ExecutableFingerprint,
} from './cli-version.ts'
import { DraftEmitter } from './emitter.ts'
import { clampChars } from '../link/sanitize.ts'
import { AcpConnectionClosedError, AcpJsonRpcPeer, AcpRequestTimeoutError, AcpRpcError, type AcpRequestContext } from './acp-peer.ts'
import {
  commandsForAcpSpec,
  getAcpAgentSpec,
  extraSearchDirsForAcp,
  isBundledDshRuntimePath,
  mergeOpenCodeConfigContent,
  parseLineModelListing,
  parseRawAgyModelListing,
  probeAcpAuthStatus,
  specFromCustomAcp,
  type AcpAgentSpec,
  type AcpDialectHooks,
  type CustomAcpAgentConfig,
} from './acp-dialects.ts'
import {
  compareCliVersions,
  loadAgentProfilesFile,
  mergeAgentCapabilities,
  parseCliVersion,
  resolveVersionedAcpSpec,
  type AgentProfileConfig,
} from './agent-profiles.ts'
import {
  cleanupAcpForkedSession,
  rewindAcpForkedSession,
  supportsAcpStoreRewind,
} from './acp-fork-rewind.ts'
import {
  buildAntigravityForkTerminalCommand,
  cleanupAntigravitySourceFork,
  detectAntigravityConversationStore,
  exportAntigravityConversationRemote,
  exportAntigravityConversationToCliStore,
  isSafeAntigravityAppDataDir,
  isSafeAntigravityConversationId,
} from './antigravity-cli-export.ts'
import { encodeAcpElicitationAnswers, parseAcpElicitationForm } from './acp-elicitation.ts'
import { parseSpawnFailureLine, spawnSupervisedProcess, type SupervisedProcess } from '../runtime/supervisor.ts'
import type { OwnershipHandle, ProviderOwnershipJournal } from '../runtime/ownership-journal.ts'
import { finalizeImportedEvents, findAntigravityTranscriptFile, isSafePathSegment, normalizeImportedCwd, sanitizeImportedEvent } from '../discovery/transcript-import.ts'
import type {
  AgentAdapter,
  OpenOptions,
  AnswerInput,
  AdapterSession,
  DetectResult,
  ModelInfo,
  LaunchSpec,
  CatalogInfo,
  CliCompatibilityInfo,
  PermissionTier,
  EngineSessionMeta,
  ImportedHistoryBatch,
  SideAskOptions,
  SideAskResult,
  TerminalHandoffPreparation,
  ForkOptions,
  RemoteSpawnTransport,
  LocalAttachment,
  CommandListResult,
  ConfigureSessionOptions,
  ConfigureSessionResult,
  ExecuteCommandOptions,
  ExecuteCommandResult,
  LiveCapabilitySnapshot,
  SubagentListOutcome,
} from './types.ts'
import { stripLocalAttachments } from '../attachments.ts'
import { resolveVerifiedBase64ImageMime, transcodeImageToSafeJpeg } from '../image-normalize.ts'
import { evaluateBotToolPermission, extractAcpMcpCallTarget, extractNonMcpNativeTools, isBotRuntimeReadOnlyClamped, isBotRuntimeReadOnlyLocked, isHeadlessBotRuntime, probeLiveMcpServerTools, resolveBotSafeRuntimeDirs, resolveBotWorkingDir, type ResolvedBotRuntime } from '../bot-executor-isolation.ts'

const CONTEXT_COMMAND_SLASH_RE = /(^|[\s\u0085])\/(?=[^\s\u0085/]+(?![^\s\u0085]))/g

/**
 * Escape leading `/command` tokens in injected context text with a zero-width space (`/\u200b`)
 * so CLIs like Antigravity 1.5.25 do not execute slash commands accidentally embedded in context notes.
 */
export function escapeAcpContextCommands(text: string): string {
  return text.replace(CONTEXT_COMMAND_SLASH_RE, '$1/\u200b')
}

/**
 * Merge adjacent `{ type: 'text' }` blocks with `'\n'` when a dialect concatenates text blocks without
 * whitespace (e.g. Antigravity 1.5.25 `gluesTextBlocks`).
 */
export function normalizeAcpPromptBlocks(
  blocks: readonly Record<string, unknown>[],
  opts?: { gluesTextBlocks?: boolean | undefined },
): Array<Record<string, unknown>> {
  if (!opts?.gluesTextBlocks) return blocks.map((b) => ({ ...b }))
  const out: Array<Record<string, unknown>> = []
  for (const block of blocks) {
    const prev = out[out.length - 1]
    if (
      block['type'] === 'text'
      && typeof block['text'] === 'string'
      && prev
      && prev['type'] === 'text'
      && typeof prev['text'] === 'string'
    ) {
      prev['text'] = prev['text'] && block['text'] ? `${prev['text']}\n${block['text']}` : `${prev['text']}${block['text']}`
    } else {
      out.push({ ...block })
    }
  }
  return out
}

export function buildAcpPromptBlocks(
  text: string,
  attachments: readonly LocalAttachment[] | undefined,
  supportsImage = true,
  opts?: {
    includeAttachmentId?: boolean | undefined
    gluesTextBlocks?: boolean | undefined
    escapeContextCommands?: boolean | undefined
    contextBlocks?: readonly string[] | undefined
    isInjectedContext?: boolean | undefined
  },
): Array<Record<string, unknown>> {
  const escapeCtx = opts?.escapeContextCommands === true
  const maybeEscape = (s: string): string => (escapeCtx ? escapeAcpContextCommands(s) : s)
  const blocks: Array<Record<string, unknown>> = []

  for (const ctxBlock of opts?.contextBlocks ?? []) {
    if (ctxBlock) blocks.push({ type: 'text', text: maybeEscape(ctxBlock) })
  }

  let enriched = opts?.isInjectedContext ? maybeEscape(text) : text
  const images: Array<Record<string, unknown>> = []
  const withId = opts?.includeAttachmentId === true
  for (const att of attachments ?? []) {
    const effectivePath = att.normalizedLocalPath || att.localPath
    const idTag = withId && att.id ? ` (attachment_id=${att.id})` : ''
    if (supportsImage && att.base64Image && !att.imageError) {
      const verifiedMime = resolveVerifiedBase64ImageMime(att.base64Image, att.mediaType ?? 'image/png')
      images.push({
        type: 'image',
        mimeType: verifiedMime,
        data: att.base64Image,
      })
      if (effectivePath) {
        const note = maybeEscape(`[Attached image: ${att.name}${idTag} at ${effectivePath}]`)
        enriched = enriched ? `${enriched}\n${note}` : note
      } else if (idTag) {
        const note = maybeEscape(`[Attached image: ${att.name}${idTag}]`)
        enriched = enriched ? `${enriched}\n${note}` : note
      }
    } else {
      const rawNote = effectivePath ? `[Attached file: ${att.name}${idTag} at ${effectivePath}]` : `[Attached file: ${att.name}${idTag}]`
      const note = maybeEscape(rawNote)
      enriched = enriched ? `${enriched}\n${note}` : note
    }
  }
  if (enriched !== '' || (images.length === 0 && blocks.length === 0)) {
    blocks.push({ type: 'text', text: enriched })
  }
  blocks.push(...images)
  return normalizeAcpPromptBlocks(blocks, { gluesTextBlocks: opts?.gluesTextBlocks })
}

const CATALOG_CACHE_TTL_MS = 5 * 60_000
const DEFAULT_IDLE_RECLAIM_MS = (() => {
  const parsed = Number.parseInt(process.env.AA_CLI_IDLE_RECLAIM_MS || '', 10)
  return Number.isFinite(parsed) && parsed >= 10_000 ? parsed : 5 * 60_000
})()
/** Default idle reclaim TTL for long-lived interactive managed Bots (`chief`/`project`/`custom`): 6 hours (0 disables). */
const DEFAULT_BOT_ACP_IDLE_RECLAIM_MS = (() => {
  const raw = (process.env.AA_BOT_ACP_IDLE_RECLAIM_MS ?? '').trim()
  if (raw === '0') return 0
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 10_000 ? parsed : 6 * 3_600_000
})()
/** Grace window after an interactive Bot's ACP session closes before stopping the isolated ACP host process (15 min). */
const DEFAULT_BOT_ACP_HOST_GRACE_MS = 15 * 60_000
/** Maximum number of concurrently cached isolated per-Bot ACP host processes before priority-LRU eviction of idle hosts. */
const DEFAULT_MAX_ISOLATED_BOT_HOSTS = (() => {
  const parsed = Number.parseInt(process.env.AA_MAX_ISOLATED_BOT_HOSTS || '', 10)
  return Number.isFinite(parsed) && parsed >= 4 ? parsed : 12
})()

/** True when `rt` represents a long-lived interactive managed Bot (`chief` / `project` / `custom` / `external`). */
export function isLongLivedInteractiveBotRuntime(
  rt?: Pick<ResolvedBotRuntime, 'botKind' | 'executionMode'> | null,
): boolean {
  if (!rt) return false
  return rt.botKind !== 'monitor' && rt.botKind !== 'reporter'
}

/** Resolve session & host idle reclaim timers for an ACP host (long-lived interactive Bots avoid 5+5 min churn). */
export function resolveAcpIdleReclaimTimeouts(opts: {
  idleReclaimMs?: number | undefined
  botIdleReclaimMs?: number | undefined
  isolatedBotRuntime?: Pick<ResolvedBotRuntime, 'botKind' | 'executionMode'> | undefined
}): { sessionIdleMs: number; hostIdleMs: number } {
  if (isLongLivedInteractiveBotRuntime(opts.isolatedBotRuntime)) {
    if (opts.idleReclaimMs === 0) return { sessionIdleMs: 0, hostIdleMs: 0 }
    const sessionIdleMs = opts.botIdleReclaimMs ?? DEFAULT_BOT_ACP_IDLE_RECLAIM_MS
    if (sessionIdleMs <= 0) return { sessionIdleMs: 0, hostIdleMs: 0 }
    return {
      sessionIdleMs,
      hostIdleMs: Math.min(sessionIdleMs, DEFAULT_BOT_ACP_HOST_GRACE_MS),
    }
  }
  const base = opts.idleReclaimMs ?? DEFAULT_IDLE_RECLAIM_MS
  return { sessionIdleMs: base, hostIdleMs: base }
}

/** Pick the lowest-priority, least-recently-used idle Bot host key to evict when the isolated pool reaches capacity. */
export function pickIdleBotHostEvictionKey(
  entries: readonly { key: string; botKind?: ResolvedBotRuntime['botKind'] | undefined; lastActivityAt: number; idle: boolean }[],
): string | undefined {
  const tierOf = (kind: ResolvedBotRuntime['botKind'] | undefined): number => {
    if (kind === 'monitor' || kind === 'reporter') return 0
    if (kind === 'custom' || kind === 'external') return 1
    if (kind === 'project') return 2
    if (kind === 'chief') return 3
    return 1
  }
  let best: (typeof entries)[number] | undefined
  for (const e of entries) {
    if (!e.idle) continue
    if (!best) { best = e; continue }
    const td = tierOf(e.botKind) - tierOf(best.botKind)
    if (td < 0 || (td === 0 && e.lastActivityAt < best.lastActivityAt)) {
      best = e
    }
  }
  return best?.key
}
/** How long to wait for child `close`/`exit` + stderr drain after `stdout`/`stdin` closes before force-reaping. */
const DEFAULT_EXIT_GRACE_MS = 1_500
/** Short wait after `exit` for `close` so buffered stderr chunks finish draining even if a grandchild leaked an fd. */
const POST_EXIT_CLOSE_WAIT_MS = 250

const WIN_MSYS_USR_SHELL_RE = /^\/usr\/bin\/(?:ba)?sh(?:\.exe)?$/i
const WIN_GIT_MSYS_SHELL_RE = /(?:^|[\\/])(?:git|msys|mingw)[^\\/]*[\\/](?:.*[\\/])?(?:ba)?sh(?:\.exe)?$/i

/**
 * Strip dialect-specific env keys (`spec.stripEnv`) and scrub MSYS / Git Bash `SHELL` values on Windows
 * for Cursor Agent, matching keys case-insensitively on `win32` while honoring explicit `launchEnvOverrides`.
 */
export function sanitizeAcpSpawnEnv(
  base: Record<string, string>,
  opts: {
    stripKeys?: readonly string[] | undefined
    launchEnvOverrides?: Record<string, string> | undefined
    dialectId?: string | undefined
    scrubWindowsShell?: boolean | undefined
    platform?: NodeJS.Platform | undefined
  },
): Record<string, string> {
  const platform = opts.platform ?? process.platform
  const isWin = platform === 'win32'
  const out = { ...base }
  const overrideKeysLower = opts.launchEnvOverrides
    ? new Set(Object.keys(opts.launchEnvOverrides).map((k) => k.toLowerCase()))
    : undefined
  const hasOverride = (key: string): boolean => {
    if (!opts.launchEnvOverrides) return false
    return isWin
      ? overrideKeysLower!.has(key.toLowerCase())
      : Object.prototype.hasOwnProperty.call(opts.launchEnvOverrides, key)
  }

  if (opts.stripKeys && opts.stripKeys.length > 0) {
    const lowerSet = new Set(opts.stripKeys.map((k) => k.toLowerCase()))
    for (const k of Object.keys(out)) {
      if (isWin ? lowerSet.has(k.toLowerCase()) : opts.stripKeys.includes(k)) {
        if (hasOverride(k)) continue
        delete out[k]
      }
    }
  }

  const shouldScrubWinShell = opts.scrubWindowsShell
    ?? (opts.dialectId ? getAcpAgentSpec(opts.dialectId)?.scrubWindowsShell === true : false)
  if (isWin && shouldScrubWinShell && !hasOverride('SHELL')) {
    for (const k of Object.keys(out)) {
      if (k.toLowerCase() !== 'shell') continue
      const val = out[k]?.trim()
      if (val && (WIN_MSYS_USR_SHELL_RE.test(val) || WIN_GIT_MSYS_SHELL_RE.test(val))) {
        delete out[k]
      }
    }
  }

  return out
}

/**
 * Resolve non-absolute stdio MCP server `command` entries via `findExecutable` when a dialect
 * requires absolute stdio commands (`dialect.absoluteMcpCommands === true`, local transport only).
 */
export function normalizeAcpMcpServers<T extends Record<string, unknown>>(
  servers: readonly T[],
  opts: {
    absoluteMcpCommands?: boolean | undefined
    remote?: boolean | undefined
    resolveCommand?: ((cmd: string) => string | undefined) | undefined
  },
): T[] {
  if (!opts.absoluteMcpCommands || opts.remote || servers.length === 0) {
    return servers.map((s) => ({ ...s }))
  }
  const resolveCmd = opts.resolveCommand ?? ((cmd: string) => findExecutable(cmd))
  return servers.map((entry) => {
    const cmd = typeof entry['command'] === 'string' ? entry['command'].trim() : ''
    if (!cmd || isAbsolute(cmd)) return { ...entry }
    const resolved = resolveCmd(cmd)
    return resolved ? { ...entry, command: resolved } : { ...entry }
  })
}

function formatAcpStderrTail(raw: string): string {
  const cleaned = stripAnsiAndCr(raw)
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0)
    .join('\n')
    .trim()
  if (!cleaned) return ''
  return cleaned.length > 1_000 ? cleaned.slice(-1_000) : cleaned
}

const kindOf = (k: unknown): 'allow_once' | 'allow_always' | 'deny' =>
  k === 'allow_once' ? 'allow_once' : k === 'allow_always' ? 'allow_always' : 'deny'

const textOf = (c: unknown): string =>
  c !== null && typeof c === 'object' && (c as { type?: string }).type === 'text'
    ? String((c as { text?: unknown }).text ?? '')
    : ''

const toolKind = (k: unknown): 'read' | 'edit' | 'run' | 'search' | 'web' | 'other' => {
  switch (k) {
    case 'read': return 'read'
    case 'edit': case 'delete': case 'move': return 'edit'
    case 'execute': return 'run'
    case 'search': return 'search'
    case 'fetch': return 'web'
    default: return 'other'
  }
}

const isRec = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

const isPlanModeId = (id: string | undefined): boolean =>
  typeof id === 'string' && /(^|[_:-])plan($|[_:-])/i.test(id.trim())

const ACP_MODE_ACTIONS = new Map<string, string>([
  ['plan', 'plan'],
  ['compact', 'compact'],
  ['review', 'review'],
])

function normalizeAcpCommands(raw: unknown, withheld?: readonly string[]): SlashCommandDecl[] {
  if (!Array.isArray(raw)) return []
  const blocked = new Set((withheld ?? []).map((w) => w.toLowerCase()))
  const out: SlashCommandDecl[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isRec(item)) continue
    const rawName = typeof item['name'] === 'string' ? item['name'].trim().replace(/^\/+/, '') : ''
    const name = rawName.slice(0, 120)
    if (!name || seen.has(name) || blocked.has(name.toLowerCase())) continue
    seen.add(name)
    const description = typeof item['description'] === 'string' ? item['description'].slice(0, 2_000) : ''
    const input = isRec(item['input']) ? item['input'] : undefined
    const hint = typeof input?.['hint'] === 'string' && input['hint'].trim() !== '' ? input['hint'].trim().slice(0, 500) : undefined
    const modeAction = ACP_MODE_ACTIONS.get(name.toLowerCase())
    out.push({
      name,
      description,
      ...(hint ? { argumentHint: hint } : {}),
      source: 'native',
      scope: 'builtin',
      ...(modeAction ? { modeAction } : {}),
    })
    if (out.length >= 500) break
  }
  return out
}

function parseAcpModes(
  reply: Record<string, unknown> | undefined,
  config: readonly ConfigOption[],
): { availableModes: AgentModeDecl[]; currentModeId?: string } {
  const modesObj = isRec(reply?.['modes']) ? reply!['modes'] : undefined
  const rawList = Array.isArray(modesObj?.['availableModes'])
    ? modesObj!['availableModes']
    : Array.isArray(reply?.['availableModes'])
      ? reply!['availableModes']
      : undefined
  const availableModes: AgentModeDecl[] = []
  const seen = new Set<string>()
  if (Array.isArray(rawList)) {
    for (const item of rawList) {
      if (!isRec(item)) continue
      const id = typeof item['id'] === 'string' && item['id'].trim() !== '' ? item['id'].trim().slice(0, 120) : ''
      if (!id || seen.has(id)) continue
      seen.add(id)
      const label = typeof item['name'] === 'string' && item['name'].trim() !== ''
        ? item['name'].trim().slice(0, 200)
        : typeof item['label'] === 'string' && item['label'].trim() !== ''
          ? item['label'].trim().slice(0, 200)
          : id.slice(0, 200)
      const description = typeof item['description'] === 'string' && item['description'].trim() !== ''
        ? item['description'].trim().slice(0, 2_000)
        : undefined
      availableModes.push({ id, label, ...(description ? { description } : {}) })
      if (availableModes.length >= 64) break
    }
  }
  let currentModeId = typeof modesObj?.['currentModeId'] === 'string' && modesObj['currentModeId'].trim() !== ''
    ? modesObj['currentModeId'].trim().slice(0, 120)
    : typeof reply?.['currentModeId'] === 'string' && reply['currentModeId'].trim() !== ''
      ? reply['currentModeId'].trim().slice(0, 120)
      : undefined
  const modeOpt = findOption(config, 'mode')
  if (availableModes.length === 0 && modeOpt?.options) {
    for (const o of modeOpt.options) {
      const id = o.value.trim().slice(0, 120)
      if (!id || seen.has(id)) continue
      seen.add(id)
      availableModes.push({ id, label: (o.name ?? id).slice(0, 200) })
    }
  }
  if (!currentModeId && modeOpt?.currentValue) {
    currentModeId = modeOpt.currentValue.trim().slice(0, 120) || undefined
  }
  return { availableModes, ...(currentModeId ? { currentModeId } : {}) }
}

function appendDialectFullAccessMode(
  modes: readonly AgentModeDecl[],
  dialect: AcpDialectHooks | undefined,
): AgentModeDecl[] {
  const out = modes.map((m) => ({ ...m }))
  const fm = dialect?.fullAccessMode
  if (fm && !out.some((m) => m.id === fm.id)) {
    out.push({ id: fm.id, label: fm.label, ...(fm.description ? { description: fm.description } : {}) })
  }
  return out
}

function collectExplicitPreservedEnv(
  explicitSpecEnv?: Record<string, string>,
  launchEnv?: Record<string, string>,
): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  if (explicitSpecEnv) {
    for (const [k, v] of Object.entries(explicitSpecEnv)) {
      if (k.toUpperCase() === 'ELECTRON_RUN_AS_NODE') {
        out[k] = v
      }
    }
  }
  if (launchEnv) {
    Object.assign(out, launchEnv)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function mergeProbeArgs(baseArgs: readonly string[], probeArgs: readonly string[]): string[] {
  const overridesAppData = probeArgs.some((a) => a === '--app-data-dir' || a.startsWith('--app-data-dir='))
  if (!overridesAppData) return [...baseArgs, ...probeArgs]
  const filtered: string[] = []
  for (let i = 0; i < baseArgs.length; i++) {
    const a = baseArgs[i]!
    if (a === '--app-data-dir') {
      i++
      continue
    }
    if (a.startsWith('--app-data-dir=')) continue
    filtered.push(a)
  }
  return [...filtered, ...probeArgs]
}

function modesFromDialect(dialect: AcpDialectHooks | undefined): AgentModeDecl[] {
  if (dialect?.defaultModes && dialect.defaultModes.length > 0) {
    return appendDialectFullAccessMode(dialect.defaultModes, dialect)
  }
  const pm = dialect?.permissionModes
  if (!pm || (pm.configId && pm.configId !== 'mode')) return appendDialectFullAccessMode([], dialect)
  const out: AgentModeDecl[] = []
  const seen = new Set<string>()
  for (const id of [pm.read, pm.write, pm.full]) {
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) continue
    seen.add(id)
    out.push({ id, label: id })
  }
  return appendDialectFullAccessMode(out, dialect)
}

/** One `configOptions` entry the agent advertises (ACP session config: model / thought_level / mode …). */
interface ConfigOption {
  id: string
  category?: string
  name?: string
  currentValue?: string
  options?: Array<{ value: string; name?: string }>
}

function flattenSelectOptions(raw: unknown): Array<{ value: string; name?: string }> {
  if (!Array.isArray(raw)) return []
  const items = raw.filter(isRec)
  const nonEmptyGroups = items.filter((x) => Array.isArray(x['options']) && x['options'].some((c) => isRec(c) && typeof c['value'] === 'string'))
  const includeGroupPrefix = nonEmptyGroups.length > 1
  const out: Array<{ value: string; name?: string }> = []
  for (const x of items) {
    if (typeof x['value'] === 'string') {
      out.push({ value: x['value'], ...(typeof x['name'] === 'string' ? { name: x['name'] } : {}) })
      continue
    }
    // Standard ACP `SessionConfigSelectGroup`: `{ group, name, options: [{ value, name }] }` (e.g. `dsh --profile acp`).
    if (Array.isArray(x['options'])) {
      const groupName = typeof x['name'] === 'string' && x['name'].trim() !== ''
        ? x['name'].trim()
        : (typeof x['group'] === 'string' && x['group'].trim() !== '' ? x['group'].trim() : undefined)
      for (const child of x['options']) {
        if (!isRec(child) || typeof child['value'] !== 'string') continue
        const rawChildName = typeof child['name'] === 'string' && child['name'].trim() !== '' ? child['name'].trim() : undefined
        const displayName = rawChildName
          ? (includeGroupPrefix && groupName && !rawChildName.toLowerCase().startsWith(groupName.toLowerCase())
            ? `${groupName} / ${rawChildName}`
            : rawChildName)
          : undefined
        out.push({ value: child['value'], ...(displayName ? { name: displayName } : {}) })
      }
    }
  }
  return out
}

function configOptionsOf(raw: unknown): ConfigOption[] {
  return Array.isArray(raw)
    ? raw.filter(isRec).flatMap((o) => {
        const id = typeof o['id'] === 'string' ? o['id'] : undefined
        if (id === undefined) return []
        const flattened = Array.isArray(o['options']) ? flattenSelectOptions(o['options']) : undefined
        return [{
          id,
          ...(typeof o['category'] === 'string' ? { category: o['category'] } : {}),
          ...(typeof o['name'] === 'string' ? { name: o['name'] } : {}),
          ...(typeof o['currentValue'] === 'string' ? { currentValue: o['currentValue'] } : {}),
          ...(flattened !== undefined ? { options: flattened } : {}),
        }]
      })
    : []
}

const categoryOf = (o: ConfigOption): string => o.category ?? o.id
const findOption = (opts: readonly ConfigOption[], category: string): ConfigOption | undefined =>
  opts.find((o) => categoryOf(o) === category || o.id === category)

const EFFORT_OPTION_KEYS = ['thought_level', 'reasoning_effort', 'model_reasoning_effort', 'effort', 'reasoning'] as const
const EFFORT_OPTION_KEY_SET = new Set<string>(EFFORT_OPTION_KEYS)
const KNOWN_REASONING_EFFORT_VALUES = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])

function findEffortOption(opts: readonly ConfigOption[]): ConfigOption | undefined {
  for (const key of EFFORT_OPTION_KEYS) {
    const found = findOption(opts, key)
    if (found) return found
  }
  return undefined
}

/**
 * Split composite ACP model IDs such as `gpt-5.4[xhigh]` or `gpt-5.4/xhigh` into base model + reasoning effort
 * when the session advertises `configOptions` (e.g. `codex-acp` where `configOptions[model]` only accepts base IDs
 * and effort must be sent via `reasoning_effort`). Never splits exact advertised model IDs, Claude `[1m]` context
 * suffixes, or legitimate `provider/model` IDs such as `qwen/max`, `google/ultra`, or `openrouter/auto`.
 */
export function parseCompositeModelEffort(
  modelId: string,
  config: readonly ConfigOption[] = [],
  opts: { allowWithoutConfig?: boolean; knownBaseIds?: ReadonlySet<string>; ignoreExactModelOption?: boolean } = {},
): { baseModel: string; effort: string } | undefined {
  const trimmed = modelId.trim()
  if (!trimmed) return undefined
  const modelOpt = findOption(config, 'model')
  if (!opts.ignoreExactModelOption && modelOpt?.options?.some((o) => o.value === trimmed)) return undefined

  const bracketMatch = /^(.+)\[([A-Za-z0-9_-]+)\]$/.exec(trimmed)
  const slashMatch = bracketMatch ? null : /^(.+)\/([A-Za-z0-9_-]+)$/.exec(trimmed)
  const match = bracketMatch ?? slashMatch
  if (!match) return undefined
  const isSlash = slashMatch !== null
  const baseModel = match[1]!.trim()
  const rawEffort = match[2]!.trim()
  if (!baseModel || !rawEffort) return undefined

  const effortOpt = findEffortOption(config)
  const effortLower = rawEffort.toLowerCase()
  const effortOptions = effortOpt?.options ?? []
  const matchedAdvertised = effortOptions.find((o) => o.value.toLowerCase() === effortLower)?.value
  const isKnownEffort = KNOWN_REASONING_EFFORT_VALUES.has(effortLower)
  if (matchedAdvertised === undefined && !isKnownEffort) return undefined

  const baseKnownInConfig = Boolean(modelOpt?.options?.some((o) => o.value === baseModel))
  const baseKnownInSet = Boolean(opts.knownBaseIds?.has(baseModel))
  const hasSeparateConfig = effortOpt !== undefined || modelOpt !== undefined
  if (isSlash) {
    // Single-slash IDs like `qwen/max`, `google/ultra`, `openrouter/auto`, `deepseek/high` are legitimate
    // `provider/model` identifiers and must NEVER be split unless `baseModel` is a known base model
    // (or `provider/model/effort` already carries a provider prefix AND a known reasoning effort suffix).
    if (!baseKnownInConfig && !baseKnownInSet) {
      if (!baseModel.includes('/') || !isKnownEffort) return undefined
      if (!hasSeparateConfig && !opts.allowWithoutConfig) return undefined
    }
  } else if (!baseKnownInConfig && !baseKnownInSet && !hasSeparateConfig && !opts.allowWithoutConfig) {
    return undefined
  }

  return {
    baseModel,
    effort: matchedAdvertised ?? effortLower,
  }
}

function collectCompositeSlashBases(ids: readonly string[], effortOpt: ConfigOption | undefined): Set<string> {
  const exactSet = new Set(ids)
  const counts = new Map<string, number>()
  const effortOpts = effortOpt?.options ?? []
  for (const id of ids) {
    const m = /^(.+)\/([A-Za-z0-9_-]+)$/.exec(id.trim())
    if (!m) continue
    const base = m[1]!.trim()
    const eff = m[2]!.trim().toLowerCase()
    if (!base || !eff) continue
    const validEff = KNOWN_REASONING_EFFORT_VALUES.has(eff) || effortOpts.some((o) => o.value.toLowerCase() === eff)
    if (!validEff) continue
    counts.set(base, (counts.get(base) ?? 0) + 1)
  }
  const known = new Set<string>()
  for (const [base, count] of counts) {
    if (count >= 2 || exactSet.has(base)) known.add(base)
  }
  return known
}

const ACP_UNKNOWN_SUBCOMMAND_RE = /(?:unknown|unrecognized|invalid)\s+subcommand/i
const ACP_SSH_FAILURE_RE = /\bexit 255\b|ssh connection.*dropped|permission denied \(publickey|host key verification failed|ssh: connect to host/i
const ACP_NETWORK_OR_TIMEOUT_RE = /\b(?:timed?\s*out|etimedout|econnrefused|econnreset|enotfound|eai_again|ehostunreach|enetunreach|socket hang up|tls handshake|certificate|502|503|504)\b/i
const ACP_OS_SPAWN_RE = /\b(?:ENOENT|EACCES|EPERM|EISDIR|ENOTDIR)\b/
const DEFAULT_TRANSIENT_START_RETRY_DELAYS_MS: readonly number[] = [250, 500]

function isUnknownCliFlagOrSubcommand(text: string): boolean {
  return UNKNOWN_CLI_FLAG_RE.test(text) || ACP_UNKNOWN_SUBCOMMAND_RE.test(text)
}

function shouldUpgradeStartErrorToTooOld(
  err: unknown,
  errText: string,
  opts: {
    initCompleted: boolean
    exitCode?: number | null | undefined
    dialect?: AcpDialectHooks | undefined
    isRemote?: boolean | undefined
    spawnError?: Error | undefined
  },
): boolean {
  if (err instanceof ProtocolError) return false
  if (opts.spawnError) return false
  if (opts.isRemote && (opts.exitCode === 255 || ACP_SSH_FAILURE_RE.test(errText))) return false
  if (isAcpAuthError(err, opts.dialect)) return false
  if (err instanceof AcpRequestTimeoutError) return false
  if (ACP_NETWORK_OR_TIMEOUT_RE.test(errText)) return false
  if (ACP_OS_SPAWN_RE.test(errText)) return false
  if (err instanceof Error && /ACP host was closed while starting/i.test(err.message)) return false
  // Only rewrite genuine CLI flag/subcommand, JSON-RPC protocol/handshake, or pre/mid-init exit incompatibility errors.
  if (isUnknownCliFlagOrSubcommand(errText)) return true
  if (err instanceof AcpRpcError) return true
  if (!opts.initCompleted) return true
  if (err instanceof AcpConnectionClosedError) return true
  return /ACP agent exited|protocol|handshake|initialize/i.test(errText)
}

function resolveAcpModeTier(
  dialectId: string | undefined,
  dialect: AcpDialectHooks | undefined,
  modeId: string | undefined,
): PermissionTier | undefined {
  const clean = modeId?.trim()
  if (!clean) return undefined
  if (dialect?.fullAccessMode && clean === dialect.fullAccessMode.id) return 'full'
  const pm = dialect?.permissionModes
  if (pm) {
    if (pm.read && clean === pm.read) return 'read'
    if (!dialect?.fullAccessMode && pm.full && clean === pm.full && pm.full !== pm.write) return 'full'
    if (pm.write && clean === pm.write) return 'write'
    if (!dialect?.fullAccessMode && pm.full && clean === pm.full) return 'full'
  }
  return resolveTierForNativeMode(dialectId, clean)
}

function permissionTierRank(tier: PermissionTier): number {
  return tier === 'read' ? 0 : tier === 'write' ? 1 : 2
}

function isAcpAuthError(e: unknown, dialect?: AcpDialectHooks): boolean {
  const code = (e as { code?: unknown } | undefined)?.code
  const message = e instanceof Error ? e.message : String((e as { message?: unknown } | undefined)?.message ?? '')
  const data = (e as { data?: unknown } | undefined)?.data
  if (code === -32000) {
    if (dialect?.nonAuthServerError?.({ code: -32000, message, data }) === true) {
      return false
    }
    return true
  }
  return /auth(?:entication)?\s+required|not logged in|unauthenticated|login\s+required|token[_\s-]?(?:expired|revoked)|invalid[_\s-]?api[_\s-]?key/i.test(message)
}

function isAcpTransportOrAuthError(e: unknown, dialect?: AcpDialectHooks): boolean {
  // Any non-JSON-RPC error from `setOption` (process crash/exit, SIGKILL, SSH drop, peer not running,
  // stream close, timeout, capacity error) is a transport/runtime failure — never an unsupported model/effort.
  if (!(e instanceof AcpRpcError)) return true
  if (isAcpAuthError(e, dialect)) return true
  if (/ACP request timed out|timed?\s*out/i.test(e.message)) return true
  return false
}

function isTransientAcpStartError(e: unknown): boolean {
  if (!(e instanceof AcpRpcError) || e.code !== -32603) return false
  const data = isRec(e.data) ? e.data : undefined
  const errName = typeof data?.['errorName'] === 'string' ? data['errorName'] : ''
  if (
    errName === 'CatalogNotReady'
    || errName === 'ServerUnavailable'
    || errName === 'ServiceUnavailable'
    || errName === 'ServiceUnavailableError'
  ) {
    return true
  }
  const msg = e.message ?? ''
  return msg === 'session_busy'
    || /\b(?:CatalogNotReady|ServerUnavailable|ServiceUnavailable(?:Error)?|session_busy)\b/i.test(msg)
}

function isAcpMethodOrParamUnsupported(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String((err as { message?: unknown } | undefined)?.message ?? '')
  const code = (err as { code?: unknown } | undefined)?.code
  return code === -32601 || code === -32602 || /method not found/i.test(msg)
}

interface Listed {
  models: ModelInfo[]
  rawModels: ModelInfo[]
  config: ConfigOption[]
  currentModel?: string
  currentEffort?: string
}

interface PendingAcpAnswer {
  resolve: (input: AnswerInput | null) => void
}

interface HistoryCapture {
  sessionId: string
  streamId: string
  seq: number
  title?: string
  lastAt?: number
  events: SessionEventDraft[]
  hasOpenTurn: boolean
  pendingUserChunks: string[]
  toolParents?: Map<string, string[]>
  subagentSpawns?: Map<string, { path: string[]; label?: string; childId?: string }>
  linkedSubagents?: Set<string>
}

interface AcpSubagentEntry {
  taskId: string
  name?: string
  parentId: string
  depth: number
  status: 'running' | 'done' | 'failed' | 'stopped'
}

interface AcpPendingSubagentSpawn {
  path: string[]
  label?: string
  tool: string
  asyncLaunch: boolean
  childId?: string
}

function isAsyncSubagentLauncherTool(tool: string): boolean {
  const norm = tool.toLowerCase().replace(/[^a-z0-9]/g, '')
  return norm === 'invokesubagent' || norm === 'spawnagent' || norm === 'spawnsubagent'
}

function extractAcpExplicitAgentPath(u: Record<string, unknown>): string[] | undefined {
  const meta = isRec(u['_meta']) ? u['_meta'] : undefined
  const raw = Array.isArray(u['agentPath']) ? u['agentPath'] : Array.isArray(meta?.['agentPath']) ? meta['agentPath'] : undefined
  if (!raw || raw.length === 0) return undefined
  const out = raw.filter((x): x is string => typeof x === 'string' && x.trim() !== '').slice(0, 8)
  return out.length > 0 ? out : undefined
}

function extractAcpParentCallId(u: Record<string, unknown>): string | undefined {
  const meta = isRec(u['_meta']) ? u['_meta'] : undefined
  const cand =
    u['parentToolCallId'] ?? u['parentToolUseId'] ?? u['parent_tool_use_id']
    ?? meta?.['parentToolCallId'] ?? meta?.['parentToolUseId'] ?? meta?.['parent_tool_use_id']
  return typeof cand === 'string' && cand.trim() !== '' ? cand.trim().slice(0, 200) : undefined
}

function extractAcpChildSessionId(u: Record<string, unknown>, outputText?: string): string | undefined {
  const meta = isRec(u['_meta']) ? u['_meta'] : undefined
  for (const cand of [
    u['childSessionId'], u['child_session_id'], u['conversationId'], u['conversation_id'],
    u['subagentId'], u['subagent_id'], u['agentId'], u['agent_id'],
    meta?.['childSessionId'], meta?.['child_session_id'], meta?.['conversationId'], meta?.['conversation_id'],
  ]) {
    if (typeof cand === 'string' && cand.trim() !== '') return cand.trim().slice(0, 200)
  }
  const fromRawOut = u['rawOutput'] !== undefined ? extractSubagentIdsFromOutput(u['rawOutput']) : []
  if (fromRawOut.length > 0) return fromRawOut[0]
  if (outputText) {
    const fromText = extractSubagentIdsFromOutput(outputText)
    if (fromText.length > 0) return fromText[0]
  }
  return undefined
}

interface CachedHistoryCapture {
  at: number
  title?: string
  events: SessionEventDraft[]
}

const HISTORY_CACHE_TTL_MS = 300_000
const MAX_PROTOCOL_LONG_TEXT = 180_000
const MAX_ACP_DIFF_SIDE = 48_000
const MAX_ACP_DIFF_TOTAL = 160_000
const MAX_ACP_DIFF_FILES = 200
const ACP_TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'error', 'cancelled', 'canceled', 'done', 'succeeded'])

function isTerminalAcpToolStatus(status: unknown): boolean {
  return typeof status === 'string' && ACP_TERMINAL_TOOL_STATUSES.has(status.toLowerCase())
}

function acpToolResultOf(status: unknown): 'ok' | 'failed' {
  const s = typeof status === 'string' ? status.toLowerCase() : ''
  if (s === 'failed' || s === 'error' || s === 'cancelled' || s === 'canceled') return 'failed'
  return 'ok'
}

function clampId(raw: unknown, fallback: string): string {
  const s = typeof raw === 'string' ? raw.trim() : raw !== undefined && raw !== null ? String(raw).trim() : ''
  return (s || fallback).slice(0, 200)
}

function clampLongText(text: string): string {
  return text.length <= MAX_PROTOCOL_LONG_TEXT ? text : boundText(text, MAX_PROTOCOL_LONG_TEXT, { mode: 'head-tail' }).text
}

function serializeAcpRawInput(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed || trimmed === '{}' || trimmed === 'null') return undefined
    return boundText(raw, 32_768).text
  }
  if (typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw as object).length === 0) return undefined
  if (Array.isArray(raw) && raw.length === 0) return undefined
  try {
    const encoded = JSON.stringify(raw)
    return encoded ? boundText(encoded, 32_768).text : undefined
  } catch {
    return boundText(String(raw), 32_768).text
  }
}

function sanitizeAcpToolStart(u: Record<string, unknown>, fallbackCallId: string) {
  const callId = clampId(u['toolCallId'], fallbackCallId)
  const raw = u['rawInput'] !== undefined ? u['rawInput'] : u['args']
  const input = serializeAcpRawInput(raw)
  const locations = extractAcpLocations(u['locations'])
  const rawName = typeof u['name'] === 'string' ? u['name'].trim() : ''
  const metaObj = isRec(u['_meta']) ? u['_meta'] : undefined
  const metaToolName = (
    (typeof metaObj?.['toolName'] === 'string' && metaObj['toolName'].trim())
    || (typeof metaObj?.['tool_name'] === 'string' && metaObj['tool_name'].trim())
    || (isRec(metaObj?.['claudeCode']) && typeof metaObj['claudeCode']['toolName'] === 'string' && metaObj['claudeCode']['toolName'].trim())
    || ''
  )
  const effectiveName = rawName || metaToolName
  const rawTitle = typeof u['title'] === 'string' ? u['title'].trim() : ''
  const lazyMcp = effectiveName ? extractAcpMcpCallTarget(effectiveName, raw) : undefined
  // Prefer the canonical tool name (`name` / `_meta.toolName`) over display `title` so tools like
  // `invoke_subagent` or `Agent` are never masked by a human title (e.g. "Codebase Researcher").
  const rawTool = lazyMcp
    ? lazyMcp.tool
    : (effectiveName || rawTitle || (typeof u['kind'] === 'string' && u['kind'].trim() ? u['kind'].trim() : 'tool'))
  const rawKind = typeof u['kind'] === 'string' ? toolKind(u['kind']) : undefined
  const canon = canonicalizeToolStart(
    rawTool,
    raw,
    { ...(lazyMcp ? { server: lazyMcp.server } : {}), hintKind: rawKind },
    locations,
  )
  const oneLineTool = (canon.toolName || rawTool).replace(/[\r\n]+/g, ' ').trim() || 'tool'
  const tool = oneLineTool.slice(0, 200)
  const title = (rawTitle || canon.title)?.slice(0, 2_000)
  const safeLocations = canon.locations && canon.locations.length > 0
    ? canon.locations.slice(0, 100).map((l) => ({ ...l, path: l.path.slice(0, 4_096) }))
    : undefined
  const server = canon.server ? canon.server.slice(0, 200) : undefined
  const toolName = canon.toolName ? canon.toolName.slice(0, 200) : undefined
  return { callId, raw, input, tool, toolKind: canon.toolKind, title, locations: safeLocations, server, toolName }
}

function clampDiffSide(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  return utf8ByteLength(text) <= maxBytes ? text : boundText(text, maxBytes, { mode: 'head-tail' }).text
}

function compactAndBoundAcpDiffs(rawDiffs: readonly DiffFile[]): DiffFile[] {
  const compacted: DiffFile[] = []
  for (const d of rawDiffs) {
    if (compacted.length >= MAX_ACP_DIFF_FILES) break
    const hunks = compactDiffToHunks(d)
    for (const h of hunks) {
      if (compacted.length >= MAX_ACP_DIFF_FILES) break
      compacted.push({ path: h.path.slice(0, 4_096), oldText: h.oldText, newText: h.newText })
    }
  }
  let remainingDiffBytes = MAX_ACP_DIFF_TOTAL
  const safeDiffs: DiffFile[] = []
  for (const d of compacted) {
    if (remainingDiffBytes <= 0) break
    const oldBudget = Math.min(MAX_ACP_DIFF_SIDE, Math.max(0, Math.floor(remainingDiffBytes / 2)))
    const oldText = d.oldText === null ? null : clampDiffSide(d.oldText, oldBudget)
    if (oldText !== null) remainingDiffBytes -= utf8ByteLength(oldText)
    const newBudget = Math.min(MAX_ACP_DIFF_SIDE, Math.max(0, remainingDiffBytes))
    const newText = clampDiffSide(d.newText, newBudget)
    remainingDiffBytes -= utf8ByteLength(newText)
    safeDiffs.push({ path: d.path, oldText, newText })
  }
  return safeDiffs
}

function buildAcpToolEnded(
  callId: string,
  u: Record<string, unknown>,
  dialectNorm: { text?: string; exitCode?: number },
  raw: unknown,
): Record<string, unknown> {
  const rawDiffs: DiffFile[] = []
  let contentText = ''
  if (Array.isArray(u['content'])) {
    const parts: string[] = []
    for (const part of u['content']) {
      if (!isRec(part)) continue
      if (part['type'] === 'diff' && typeof part['path'] === 'string' && typeof part['newText'] === 'string') {
        rawDiffs.push({
          path: part['path'].slice(0, 4_096),
          oldText: typeof part['oldText'] === 'string' ? part['oldText'] : null,
          newText: part['newText'],
        })
      } else {
        const t = textOf(isRec(part['content']) ? part['content'] : part)
        if (t) parts.push(t)
      }
    }
    contentText = parts.join('\n')
  }
  const merged = contentText || dialectNorm.text || ''
  if (rawDiffs.length === 0 && raw !== undefined && raw !== null) {
    const derived = deriveDiffs(String(u['title'] ?? u['kind'] ?? 'edit').slice(0, 200), raw)
    for (const d of derived) rawDiffs.push({ path: d.path.slice(0, 4_096), oldText: d.oldText, newText: d.newText })
  }
  const bounded = merged ? boundText(merged, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : undefined
  const safeDiffs = compactAndBoundAcpDiffs(rawDiffs)
  return {
    kind: 'tool_call_ended',
    callId,
    result: acpToolResultOf(u['status']),
    ...(bounded !== undefined ? { content: [{ type: 'text', text: bounded }] } : {}),
    ...(safeDiffs.length > 0 ? { diff: safeDiffs } : {}),
    ...(dialectNorm.exitCode !== undefined ? { exitCode: dialectNorm.exitCode } : {}),
  }
}

interface SideAskCapture {
  acpId: string
  chunks: string[]
  maxChars: number
}

/**
 * `agy acp` surfaces upstream executor/transport errors (e.g. Google Cloud Code HTTP 404/500/503) by
 * streaming a standalone `\n⚠ <STATUS> (code <NNN>): <message>\n` `agent_message_chunk` and then
 * resolving `session/prompt` with a normal stopReason instead of a JSON-RPC error.
 *
 * Match ONLY when the entire final assistant text after the last tool call (or turn start) is that
 * single standalone error banner, so ordinary assistant prose quoting `⚠ NOT_FOUND ...` is never
 * misclassified as a failed turn.
 */
const AGY_ERROR_BANNER_RE = /^⚠\s+((?:[A-Z][A-Z0-9_]+\s*\(code\s+\d{3}\)|HTTP\s+\d{3}|Agent execution terminated due to error|agent executor error|transport error)[^\r\n]*)$/i
const DEFAULT_ANTIGRAVITY_TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_500]
const MAX_ANTIGRAVITY_SANDBOX_RECOVERY_ATTEMPTS = 2

export function detectAntigravityErrorText(turnTailText: string): string | undefined {
  if (!turnTailText) return undefined
  const trimmed = turnTailText.trim()
  if (!trimmed || trimmed.includes('\n')) return undefined
  const m = AGY_ERROR_BANNER_RE.exec(trimmed)
  return m?.[1]?.trim() || undefined
}

/** True when an Antigravity upstream failure class is a transient API/transport blip worth retrying in-session. */
export function isRetryableAntigravityFailure(failure: ReturnType<typeof classifyFailure>): boolean {
  return failure === 'provider' || failure === 'overloaded'
}

function buildAntigravityContinuationPrompt(errorReason: string, hadTurnActivity: boolean): string {
  const cleanReason = clampChars(errorReason.replace(/\s+/g, ' ').trim(), 300)
  return hadTurnActivity
    ? `[System retry notice] The previous step stopped due to a transient upstream API error (${cleanReason}). Continue directly from the current state and complete the task without repeating already-completed actions.`
    : `[System retry notice] The previous model call failed immediately due to a transient upstream API error (${cleanReason}). Please proceed with the user's latest request above.`
}

function buildAntigravitySandboxRecoveryPrompt(
  deniedTools: string,
  opts?: { readOnlyBlocked?: boolean; stewardBlocked?: boolean; botKind?: string },
): string {
  const clean = clampChars(deniedTools.replace(/\s+/g, ' ').trim(), 240)
  if (opts?.stewardBlocked) {
    const dispatchVia = opts.botKind === 'chief' ? '`project_dispatch` / `agent_send`' : '`agent_send`'
    return `[System steward boundary notice] Your previous native tool call (${clean}) was blocked because you are operating in \`delegate_only\` steward mode: you MUST NOT directly read repository code, run research/web searches, edit code, run shell commands, or spawn native subagents. Do NOT retry native tools. Instead, call \`anywhere\` MCP (\`session_list(query=..., include_archived=true)\` to find reusable history, then ${dispatchVia} to dispatch to an execution session) or \`anywhere-memory\` MCP for Vault memory/docs, or reply concisely in text.`
  }
  if (opts?.readOnlyBlocked) {
    return `[System sandbox notice] Your previous tool call (${clean}) was blocked because this Bot is currently configured in read-only permission mode (file writes and shell commands are disabled), which halted the step before you could reply. Do NOT retry mutating or shell calls. Continue using read-only tools or authorized \`anywhere\` and \`anywhere-memory\` MCP tools, or reply concisely in text explaining the read-only limitation.`
  }
  return `[System sandbox notice] Your previous tool call (${clean}) was blocked by AnywhereAI's Bot security boundary (sensitive host credential/config/system paths and unbound personal MCP servers are denied), which halted the step before you could reply. Do NOT retry the blocked call. Continue using authorized \`anywhere\` and \`anywhere-memory\` MCP tools (or allowed non-sensitive workspace tools), or reply concisely in text explaining the limitation.`
}

/**
 * Parse token usage fields from an ACP `PromptResponse.usage` / `Usage` / `_meta.usage` object.
 * Supports both camelCase (ACP SDK `Usage`: `inputTokens`, `outputTokens`, `cachedReadTokens`,
 * `cachedWriteTokens`, `thoughtTokens`, `totalTokens`) and snake_case variants.
 * Returns normalized inclusive `input` (`uncached + cacheRead + cacheWrite`) + `output` totals,
 * or `undefined` when no positive token counts are present (never reads context-only `used`/`size`).
 */
export function extractAcpTokenUsage(raw: unknown): {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
} | undefined {
  if (!isRec(raw)) return undefined
  const num = (v: unknown): number | undefined => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return undefined
    return Math.round(v)
  }
  const pick = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const n = num(raw[k])
      if (n !== undefined) return n
    }
    return undefined
  }
  const rawInput = pick('inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens')
  const rawOutput = pick('outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens')
  const cacheRead = pick('cachedReadTokens', 'cached_read_tokens', 'cacheReadTokens', 'cache_read_input_tokens', 'cachedInputTokens', 'cached_input_tokens') ?? 0
  const cacheWrite = pick('cachedWriteTokens', 'cached_write_tokens', 'cacheWriteTokens', 'cache_creation_input_tokens') ?? 0
  const reasoning = pick('thoughtTokens', 'thought_tokens', 'reasoningTokens', 'reasoning_tokens', 'reasoningOutputTokens', 'reasoning_output_tokens') ?? 0
  const totalTokens = pick('totalTokens', 'total_tokens')

  // Require at least one explicit token counter so context-only `{ used, size }` objects are ignored.
  if (rawInput === undefined && rawOutput === undefined && cacheRead === 0 && cacheWrite === 0 && reasoning === 0) {
    return undefined
  }

  const inBase = rawInput ?? 0
  const outBase = rawOutput ?? 0
  const cacheSum = cacheRead + cacheWrite

  // Disambiguate whether ACP server's `inputTokens` already includes cached tokens or is disjoint.
  let isInputDisjoint = cacheSum > 0 && inBase < cacheSum
  if (!isInputDisjoint && cacheSum > 0 && totalTokens !== undefined && totalTokens > 0) {
    const inclusiveNoThought = inBase + outBase
    const inclusiveWithThought = inBase + outBase + reasoning
    const disjointNoThought = inBase + cacheSum + outBase
    const disjointWithThought = inBase + cacheSum + outBase + reasoning
    const matchesInclusive = Math.abs(totalTokens - inclusiveNoThought) <= 2 || (reasoning > 0 && Math.abs(totalTokens - inclusiveWithThought) <= 2)
    const matchesDisjoint = Math.abs(totalTokens - disjointNoThought) <= 2 || (reasoning > 0 && Math.abs(totalTokens - disjointWithThought) <= 2)
    if (matchesDisjoint && !matchesInclusive) isInputDisjoint = true
  }
  const input = isInputDisjoint ? inBase + cacheSum : inBase

  // If `thoughtTokens` is reported separately from `outputTokens` (e.g. totalTokens == input + outputTokens + thoughtTokens),
  // fold it into `output` so `input + output` matches actual billed tokens while preserving `reasoning`.
  let output = outBase
  if (reasoning > 0 && totalTokens !== undefined && totalTokens > 0) {
    const withoutThought = Math.abs(totalTokens - (input + outBase)) <= 2
    const withThought = Math.abs(totalTokens - (input + outBase + reasoning)) <= 2
    if (withThought && !withoutThought) output = outBase + reasoning
  }

  if (input + output <= 0) return undefined
  return {
    input,
    output,
    ...(cacheRead > 0 ? { cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWrite } : {}),
    ...(reasoning > 0 ? { reasoning } : {}),
  }
}

/** Per-turn fork & cursor anchor metadata recorded on an ACP session (live or via `session/load` replay). */
export interface AcpCompletedTurn {
  startedAtMs: number
  endedAtMs: number
  userMessageId?: string | undefined
  agentMessageId?: string | undefined
  thoughtMessageId?: string | undefined
  entityIds: Set<string>
  assistantText: string
  forkCursorId?: string | undefined
  rewindCursorId?: string | undefined
}

interface AcpCursorRecord {
  cursorId: string
  anchorType?: string | undefined
  anchorId?: string | undefined
  anchorPosition?: string | undefined
  canFork: boolean
  canRewind: boolean
  afterTurnIndex?: number | undefined
}

function extractAcpMessageId(u: Record<string, unknown>): string | undefined {
  const raw = u['messageId'] ?? u['message_id']
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined
}

function sha256Fingerprint(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`
}

function upsertAcpCursor(
  cursors: Map<string, AcpCursorRecord>,
  u: Record<string, unknown>,
): AcpCursorRecord | undefined {
  const rawId = u['cursorId'] ?? u['cursor_id']
  if (typeof rawId !== 'string' || !rawId.trim()) return undefined
  const cursorId = rawId.trim()
  const prev = cursors.get(cursorId)
  const anchorRaw = isRec(u['anchor']) ? u['anchor'] : undefined
  const entityRaw = isRec(anchorRaw?.['entity']) ? anchorRaw['entity'] : undefined
  const anchorType = typeof anchorRaw?.['type'] === 'string'
    ? anchorRaw['type']
    : typeof entityRaw?.['type'] === 'string'
      ? entityRaw['type']
      : prev?.anchorType
  const anchorIdRaw = anchorRaw?.['messageId'] ?? anchorRaw?.['message_id']
    ?? anchorRaw?.['toolCallId'] ?? anchorRaw?.['tool_call_id']
    ?? anchorRaw?.['compactionId'] ?? anchorRaw?.['compaction_id']
    ?? entityRaw?.['id']
    ?? entityRaw?.['messageId'] ?? entityRaw?.['message_id']
    ?? entityRaw?.['toolCallId'] ?? entityRaw?.['tool_call_id']
  const anchorId = typeof anchorIdRaw === 'string' && anchorIdRaw.trim() ? anchorIdRaw.trim() : prev?.anchorId
  const anchorPosition = typeof anchorRaw?.['position'] === 'string' ? anchorRaw['position'] : prev?.anchorPosition

  let canFork = prev?.canFork ?? false
  let canRewind = prev?.canRewind ?? false
  if ('capabilities' in u) {
    const caps = isRec(u['capabilities']) ? u['capabilities'] : undefined
    canFork = Boolean(caps && caps['fork'] !== undefined && caps['fork'] !== null && caps['fork'] !== false)
    canRewind = Boolean(caps && caps['rewind'] !== undefined && caps['rewind'] !== null && caps['rewind'] !== false)
  }

  const next: AcpCursorRecord = {
    cursorId,
    ...(anchorType ? { anchorType } : {}),
    ...(anchorId ? { anchorId } : {}),
    ...(anchorPosition ? { anchorPosition } : {}),
    canFork,
    canRewind,
    ...(prev?.afterTurnIndex !== undefined ? { afterTurnIndex: prev.afterTurnIndex } : {}),
  }
  cursors.set(cursorId, next)
  return next
}

function linkAcpCursorsToTurns(
  turns: readonly AcpCompletedTurn[],
  cursors: ReadonlyMap<string, AcpCursorRecord>,
): void {
  for (const t of turns) {
    t.forkCursorId = undefined
    t.rewindCursorId = undefined
  }
  for (const c of cursors.values()) {
    let matchedIdx: number | undefined
    if (c.anchorId) {
      if (c.anchorPosition === 'before' && c.anchorType === 'user_message') {
        for (let i = 1; i < turns.length; i++) {
          if (turns[i]!.userMessageId === c.anchorId) {
            matchedIdx = i - 1
            break
          }
        }
      } else if (c.anchorPosition === 'after') {
        for (let i = turns.length - 1; i >= 0; i--) {
          const t = turns[i]!
          if (t.agentMessageId === c.anchorId || t.thoughtMessageId === c.anchorId || t.entityIds.has(c.anchorId)) {
            matchedIdx = i
            break
          }
        }
      }
    }
    if (matchedIdx !== undefined) {
      c.afterTurnIndex = matchedIdx
      const t = turns[matchedIdx]!
      if (c.canFork) t.forkCursorId = c.cursorId
      if (c.canRewind) t.rewindCursorId = c.cursorId
    } else if (c.afterTurnIndex !== undefined && c.afterTurnIndex >= 0 && c.afterTurnIndex < turns.length) {
      const t = turns[c.afterTurnIndex]!
      if (c.canFork && !t.forkCursorId) t.forkCursorId = c.cursorId
      if (c.canRewind && !t.rewindCursorId) t.rewindCursorId = c.cursorId
    }
  }
}

export function resolveAcpForkTurnIndex(
  completedTurns: readonly AcpCompletedTurn[],
  opts?: ForkOptions,
): number | undefined {
  if (completedTurns.length === 0 || !opts) return undefined
  if (
    opts.upToTurn !== undefined
    && opts.totalCompletedTurns !== undefined
    && opts.totalCompletedTurns === completedTurns.length
    && opts.upToTurn >= 1
    && opts.upToTurn <= completedTurns.length
  ) {
    return opts.upToTurn - 1
  }
  if (opts.upToAt !== undefined) {
    const anyTs = completedTurns.some((t) => t.startedAtMs > 0 || t.endedAtMs > 0)
    if (anyTs) {
      let selected = -1
      let tied = 0
      for (let i = 0; i < completedTurns.length; i++) {
        const t = completedTurns[i]!
        const anchor = t.startedAtMs > 0 ? t.startedAtMs : t.endedAtMs
        if (anchor > 0 && anchor <= opts.upToAt) {
          if (selected >= 0 && (completedTurns[selected]!.startedAtMs || completedTurns[selected]!.endedAtMs) === anchor) tied += 1
          else tied = 0
          selected = i
        }
      }
      if (tied > 0 && opts.upToTurn !== undefined && opts.upToTurn >= 1 && opts.upToTurn <= completedTurns.length) {
        return opts.upToTurn - 1
      }
      if (selected >= 0) return selected
    }
  }
  if (opts.upToTurn !== undefined && opts.upToTurn >= 1 && opts.upToTurn <= completedTurns.length) {
    return opts.upToTurn - 1
  }
  return undefined
}

/** Captures turn boundaries, messageIds, and cursors during `session/load` replay without emitting platform events. */
class AcpForkReplayCapture {
  readonly turns: AcpCompletedTurn[] = []
  readonly cursors = new Map<string, AcpCursorRecord>()
  private current: AcpCompletedTurn | undefined
  private inUserChunks = false
  sawRewindCursor = false

  private flushCurrent(): void {
    if (!this.current) return
    this.turns.push(this.current)
    if (this.turns.length > 2_000) this.turns.shift()
    this.current = undefined
  }

  onUpdate(u: Record<string, unknown>): void {
    const kind = u['sessionUpdate']
    const ts = parseEpochMs(u['timestamp'] ?? u['createdAt'] ?? u['created_at']) ?? 0
    if (kind === 'cursor_update') {
      const rec = upsertAcpCursor(this.cursors, u)
      if (rec?.canRewind) this.sawRewindCursor = true
      return
    }
    if (kind === 'user_message_chunk') {
      const msgId = extractAcpMessageId(u)
      if (!this.inUserChunks) {
        this.flushCurrent()
        this.current = {
          startedAtMs: ts,
          endedAtMs: ts,
          ...(msgId ? { userMessageId: msgId } : {}),
          entityIds: new Set<string>(msgId ? [msgId] : []),
          assistantText: '',
        }
        this.inUserChunks = true
      } else if (msgId && this.current && !this.current.userMessageId) {
        this.current.userMessageId = msgId
        this.current.entityIds.add(msgId)
      }
      return
    }
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk' || kind === 'tool_call' || kind === 'tool_call_update') {
      this.inUserChunks = false
      if (!this.current) {
        this.current = { startedAtMs: ts, endedAtMs: ts, entityIds: new Set<string>(), assistantText: '' }
      }
      if (ts > 0) this.current.endedAtMs = Math.max(this.current.endedAtMs, ts)
      if (kind === 'agent_message_chunk') {
        const msgId = extractAcpMessageId(u)
        if (msgId) {
          this.current.agentMessageId = msgId
          this.current.entityIds.add(msgId)
        }
        const txt = textOf(u['content'])
        if (txt && this.current.assistantText.length < 65_536) {
          this.current.assistantText += txt.slice(0, 65_536 - this.current.assistantText.length)
        }
      } else if (kind === 'agent_thought_chunk') {
        const msgId = extractAcpMessageId(u)
        if (msgId) {
          this.current.thoughtMessageId = msgId
          this.current.entityIds.add(msgId)
        }
      } else {
        const cid = typeof u['toolCallId'] === 'string' && u['toolCallId'].trim() ? u['toolCallId'].trim() : undefined
        if (cid) this.current.entityIds.add(cid)
      }
    }
  }

  finalize(): void {
    this.inUserChunks = false
    this.flushCurrent()
    linkAcpCursorsToTurns(this.turns, this.cursors)
  }
}

class AcpSession implements AdapterSession {
  readonly sessionId: string
  readonly emitter: DraftEmitter
  acpId: string | undefined
  cwd: string | undefined
  botRuntime: ResolvedBotRuntime | undefined
  sessionAttachmentDir: string | undefined
  mountedAcpMcpServers: readonly string[] = []
  readonly observedNativeTools = new Set<string>()
  dead = false
  running = false
  /** Assistant text accumulated since turn start or the last tool call (bounded, used for Antigravity error-turn detection). */
  turnTailText = ''
  /** Buffered standalone Antigravity error banner chunk, flushed only if non-error text arrives or retries are exhausted. */
  pendingErrorBanner = ''
  /** True once this turn has produced tool calls, reasoning, or non-banner text (guides retry continuation phrasing). */
  turnHadActivity = false
  /** Tools hard-denied by isolated Bot sandbox during the current `session/prompt` attempt. */
  botDeniedToolsInAttempt: string[] = []
  /** True when the latest Bot denial in this attempt was due to read-only permission mode (not sensitive host path). */
  botDeniedReadOnlyInAttempt = false
  /** True when the latest Bot denial in this attempt was due to `delegate_only` steward boundary enforcement. */
  botDeniedStewardInAttempt = false
  /** True once non-whitespace assistant text arrived after the latest Bot-sandbox tool denial in this attempt. */
  producedTextSinceBotDenial = false
  /** True once token usage (`usage.tokens`) was already emitted during the current `session/prompt` attempt. */
  attemptEmittedTokens = false
  /** Buffered root `usage_update` token snapshot during an active `session/prompt` attempt (flushed once when the attempt settles). */
  pendingAttemptTokens: ReturnType<typeof extractAcpTokenUsage> | undefined
  /** Last emitted subagent token signature per subagent lane (`path.join('\0')`), preventing duplicate ticks. */
  readonly lastSubagentUsageSig = new Map<string, string>()
  /** Suppress replayed `session/update` frames while `session/load` is re-attaching an existing session. */
  suppressReplay = false
  pendingCommandsUpdate = false
  pendingModeId: string | undefined
  pendingModeEvent = false
  mode: PermissionTier = 'full'
  readonly pending = new Map<string, PendingAcpAnswer>()
  /** One-time hints so a fallback is explained instead of silently leaving the user stuck (set by the permission paths). */
  readAutoApprovedNoticed = false
  fullModeWarned = false
  readonly calls = new Set<string>()
  /** Display-only fallback descriptions keyed by toolCallId (attached only if an authoritative `task_started` omits description). */
  readonly toolCallDescriptions = new Map<string, string>()
  /** Live background tasks declared authoritatively via ACP `task_started` / `task_updated` / `task_ended` updates. */
  readonly bgTasks = new Set<string>()
  /** Parent agentPath recorded when each tool call starts, so nested subagent updates resolve their exact path. */
  readonly toolParents = new Map<string, string[]>()
  /** Read-only subagent catalog (tool spawns + ACP agent tasks) exposed via `listSubagents()`. */
  readonly subagentCatalog = new Map<string, AcpSubagentEntry>()
  /** Maps spawning toolCallId -> resolved childId (conversationId / childSessionId / callId). */
  readonly subagentCallToChild = new Map<string, string>()
  /** Maps ACP taskId -> childId in `subagentCatalog`. */
  readonly taskToChildId = new Map<string, string>()
  /** Child IDs that already emitted `session_linked` (deduplicates tool spawn vs explicit `task_started`). */
  readonly linkedSubagentIds = new Set<string>()
  /** Task IDs that already emitted `task_started` (prevents duplicate task rows). */
  readonly emittedAgentTaskIds = new Set<string>()
  /** Child ACP session IDs routed into this parent session under their subagent `agentPath`. */
  readonly linkedChildSessions = new Map<string, { childId: string; path: string[] }>()
  /** In-flight subagent spawn tool calls awaiting completion or child ID discovery. */
  readonly pendingSubagentSpawns = new Map<string, AcpPendingSubagentSpawn>()
  /** Local Antigravity child transcript tailers (stopped on child completion or session close). */
  readonly subagentTailers = new Map<string, { stop: () => void; bump: () => void }>()
  /** Persistent incremental byte/line cursors for local Antigravity child tailers so re-attach on `send_message` never replays duplicates. */
  readonly subagentTailerCursors = new Map<string, {
    filePath?: string
    byteOffset: number
    partialLine: string
    lineCount: number
    totalBytesRead: number
    pendingCalls: Array<{ callId: string; toolName: string; argsObj: unknown }>
  }>()
  model: string | undefined
  effort: string | undefined
  config: ConfigOption[] = []
  commands: SlashCommandDecl[] = []
  availableModes: AgentModeDecl[] = []
  modeId: string | undefined
  /** Actual ACP wire mode applied while `mode === 'full'` under a synthetic `fullAccessMode` (e.g. `accept-edits` or fallback `default` for Antigravity `turbo`). */
  fullAccessWireModeId: string | undefined
  planMode = false
  /** True while `adapter.open()` is still applying initial permission/mode/model settings; hides half-initialized wire defaults from concurrent `listCommands()` / `configure()`. */
  initializing = false
  /** True specifically while `adapter.open()` is applying initial permission/mode settings; buffers late pre-apply `current_mode_update` frames. */
  applyingInitialMode = false
  turnEpoch = 0
  requestSeq = 0
  turnStartedAtMs: number | undefined
  turnUserMessageId: string | undefined
  turnAgentMessageId: string | undefined
  turnThoughtMessageId: string | undefined
  readonly turnEntityIds = new Set<string>()
  turnAssistantText = ''
  /** Completed turns observed in this ACP session (live or via `session/load` replay) for middle-node fork & cursors. */
  readonly completedTurns: AcpCompletedTurn[] = []
  /** ACP session cursors announced via `cursor_update` notifications. */
  readonly cursors = new Map<string, AcpCursorRecord>()
  /** True once `session/load` replay metadata has been captured for this session. */
  replayCaptured = false
  activeReplayCapture: AcpForkReplayCapture | undefined
  /** One-shot guard so future unknown `sessionUpdate` kinds never flood the timeline with notices. */
  reportedUnknownUpdate = false
  /** Pending permission tier switch queued while a turn runs on CLIs that reject mid-turn mode writes (e.g. Hermes `-32603`). */
  deferredTier: PermissionTier | undefined
  /** Pending interaction mode switch queued independently from `deferredTier`. */
  deferredModeId: { modeId: string; updateTier?: boolean | undefined } | undefined
  /** In-flight flush promise so queued prompts wait for deferred mode switches before sending `session/prompt`. */
  deferredFlushPromise: Promise<void> | undefined
  readonly ownerProc: SupervisedProcess | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private readonly host: AcpHost

  constructor(sessionId: string, host: AcpHost, ownerProc?: SupervisedProcess) {
    this.sessionId = sessionId
    this.emitter = new DraftEmitter(sessionId, Date.now, { bufferEarly: true })
    this.host = host
    this.ownerProc = ownerProc
  }

  recordToolParent(callId: string, path: readonly string[]): void {
    if (this.toolParents.size >= 512) {
      const oldest = this.toolParents.keys().next().value
      if (oldest !== undefined) this.toolParents.delete(oldest)
    }
    this.toolParents.set(callId, [...path])
  }

  registerSubagent(
    childId: string,
    parentPath: readonly string[],
    opts: {
      taskId?: string
      toolCallId?: string
      label?: string
      status?: 'running' | 'done' | 'failed' | 'stopped'
      background?: boolean
      emitTask?: boolean
    } = {},
  ): void {
    const cleanId = childId.trim().slice(0, 200)
    if (!cleanId) return
    const parentOwnerId = parentPath.length > 0 ? parentPath[parentPath.length - 1]! : this.sessionId
    const existing = this.subagentCatalog.get(cleanId)
    const taskId = opts.taskId ?? existing?.taskId ?? cleanId
    const nextLabel = (opts.label?.trim() || existing?.name)?.slice(0, 200)
    const nextStatus = opts.status ?? existing?.status ?? 'running'
    this.subagentCatalog.set(cleanId, {
      taskId,
      ...(nextLabel ? { name: nextLabel } : {}),
      parentId: existing?.parentId ?? parentOwnerId,
      depth: existing?.depth ?? (parentPath.length + 1),
      status: nextStatus,
    })
    this.taskToChildId.set(taskId, cleanId)
    if (opts.toolCallId) {
      this.subagentCallToChild.set(opts.toolCallId, cleanId)
    }
    this.linkedChildSessions.set(cleanId, { childId: cleanId, path: [...parentPath, cleanId] })
    if (!this.linkedSubagentIds.has(cleanId)) {
      this.linkedSubagentIds.add(cleanId)
      this.emitter.emit({ kind: 'session_linked', parent: parentOwnerId, child: cleanId, via: 'tool_call' }, parentPath)
    }
    if (opts.emitTask && !this.emittedAgentTaskIds.has(taskId)) {
      this.emittedAgentTaskIds.add(taskId)
      this.emitter.emit({
        kind: 'task_started',
        taskId,
        taskType: 'agent',
        ...(nextLabel ? { description: nextLabel } : {}),
        ...(opts.toolCallId ? { toolCallId: opts.toolCallId } : {}),
        childSessionId: cleanId,
        ...(this.model ? { model: this.model } : {}),
        ...(this.effort ? { effort: this.effort } : {}),
        ...(this.cwd ? { cwd: this.cwd } : {}),
        background: opts.background ?? false,
        stoppable: false,
      }, parentPath)
    }
  }

  markSubagentStatus(
    childOrTaskId: string,
    status: 'running' | 'done' | 'failed' | 'stopped',
    opts: { summary?: string; emitTaskEnd?: boolean; parentPath?: readonly string[]; stopTailer?: boolean } = {},
  ): void {
    const childId = this.subagentCatalog.has(childOrTaskId)
      ? childOrTaskId
      : this.taskToChildId.get(childOrTaskId) ?? this.subagentCallToChild.get(childOrTaskId)
    if (!childId) return
    const rec = this.subagentCatalog.get(childId)
    if (!rec) return
    rec.status = status
    if (status !== 'running' && opts.stopTailer !== false) {
      const tailer = this.subagentTailers.get(childId)
      if (tailer) {
        try { tailer.stop() } catch { /* ignore */ }
      }
    }
    if (status === 'running') {
      this.emittedAgentTaskIds.add(rec.taskId)
    } else if (opts.emitTaskEnd && this.emittedAgentTaskIds.delete(rec.taskId)) {
      const finalStatus = status === 'done' ? 'completed' : status
      const p = opts.parentPath ?? (this.linkedChildSessions.get(childId)?.path.slice(0, -1) ?? [])
      this.emitter.emit({
        kind: 'task_ended',
        taskId: rec.taskId,
        status: finalStatus,
        ...(opts.summary ? { summary: opts.summary.slice(0, 4_000) } : {}),
      }, p)
    } else if (!opts.emitTaskEnd) {
      this.emittedAgentTaskIds.delete(rec.taskId)
    }
  }

  /** Stop all active local subagent tailers and clear transient per-session subagent state. */
  stopSubagentTailers(opts: { clearCursors?: boolean; settleRunning?: 'stopped' | 'failed' } = {}): void {
    for (const t of [...this.subagentTailers.values()]) {
      try { t.stop() } catch { /* ignore */ }
    }
    this.subagentTailers.clear()
    this.toolParents.clear()
    this.pendingSubagentSpawns.clear()
    if (opts.clearCursors) this.subagentTailerCursors.clear()
    if (opts.settleRunning) {
      for (const rec of this.subagentCatalog.values()) {
        if (rec.status === 'running') rec.status = opts.settleRunning
      }
    }
  }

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

  resetActiveTurnMeta(): void {
    this.turnUserMessageId = undefined
    this.turnAgentMessageId = undefined
    this.turnThoughtMessageId = undefined
    this.turnEntityIds.clear()
    this.turnAssistantText = ''
  }

  recordCompletedTurn(endedAtMs: number): void {
    const turn: AcpCompletedTurn = {
      startedAtMs: this.turnStartedAtMs ?? endedAtMs,
      endedAtMs,
      ...(this.turnUserMessageId ? { userMessageId: this.turnUserMessageId } : {}),
      ...(this.turnAgentMessageId ? { agentMessageId: this.turnAgentMessageId } : {}),
      ...(this.turnThoughtMessageId ? { thoughtMessageId: this.turnThoughtMessageId } : {}),
      entityIds: new Set(this.turnEntityIds),
      assistantText: this.turnAssistantText,
    }
    this.completedTurns.push(turn)
    if (this.completedTurns.length > 2_000) this.completedTurns.shift()
    this.turnStartedAtMs = undefined
    this.resetActiveTurnMeta()
    if (this.cursors.size > 0) {
      linkAcpCursorsToTurns(this.completedTurns, this.cursors)
    }
  }

  beginReplayTracking(): void {
    this.activeReplayCapture = new AcpForkReplayCapture()
  }

  finishReplayTracking(): void {
    const cap = this.activeReplayCapture
    this.activeReplayCapture = undefined
    if (!cap) return
    cap.finalize()
    if (cap.sawRewindCursor) this.host.rewindCursorsSeen = true
    if (cap.turns.length > 0 || cap.cursors.size > 0) {
      this.completedTurns.length = 0
      for (const t of cap.turns) this.completedTurns.push(t)
      this.cursors.clear()
      for (const [k, v] of cap.cursors) this.cursors.set(k, v)
      linkAcpCursorsToTurns(this.completedTurns, this.cursors)
    }
    this.replayCaptured = true
  }

  resetReplayTracking(): void {
    this.activeReplayCapture = undefined
  }

  handleCursorUpdate(u: Record<string, unknown>): void {
    const rec = upsertAcpCursor(this.cursors, u)
    if (!rec) return
    if (rec.canRewind) this.host.rewindCursorsSeen = true
    if (this.completedTurns.length > 0) {
      linkAcpCursorsToTurns(this.completedTurns, this.cursors)
      if (
        rec.afterTurnIndex === undefined
        && this.running
        && rec.anchorPosition === 'before'
        && rec.anchorType === 'user_message'
        && rec.anchorId
        && rec.anchorId === this.turnUserMessageId
      ) {
        rec.afterTurnIndex = this.completedTurns.length - 1
      }
    }
  }

  handleSessionRewound(cursorId: string): void {
    const rec = this.cursors.get(cursorId)
    const keepTurns = rec?.afterTurnIndex !== undefined ? rec.afterTurnIndex + 1 : undefined
    this.cursors.delete(cursorId)
    if (keepTurns !== undefined && keepTurns >= 0 && keepTurns < this.completedTurns.length) {
      this.completedTurns.length = keepTurns
      for (const [cid, cur] of [...this.cursors]) {
        if (cur.afterTurnIndex !== undefined && cur.afterTurnIndex >= keepTurns) {
          this.cursors.delete(cid)
        }
      }
      linkAcpCursorsToTurns(this.completedTurns, this.cursors)
    }
  }

  private async refreshReplayForkMeta(): Promise<void> {
    if (!this.acpId || this.running || this.dead || !this.host.loadAdvertised || this.replayCaptured) return
    this.suppressReplay = true
    this.beginReplayTracking()
    try {
      await this.host.peer().request(
        'session/load',
        { sessionId: this.acpId, ...(this.cwd ? { cwd: this.cwd } : {}), mcpServers: [] },
        { timeoutMs: 30_000 },
      )
      this.finishReplayTracking()
    } catch {
      this.resetReplayTracking()
      this.replayCaptured = true
    } finally {
      this.suppressReplay = false
    }
  }

  clearRetryTimer(): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
  }

  flushPendingErrorBanner(): void {
    if (!this.pendingErrorBanner) return
    const txt = this.pendingErrorBanner
    this.pendingErrorBanner = ''
    this.emitter.emit({ kind: 'text_delta', text: txt })
  }

  recordBotSandboxDenial(toolLabel: string, category?: string): void {
    if (!this.running) return
    const clean = clampChars(toolLabel.replace(/\s+/g, ' ').trim() || 'tool', 160)
    if (this.botDeniedToolsInAttempt.length < 8) {
      this.botDeniedToolsInAttempt.push(clean)
    }
    if (category === 'permission_mode_blocked') {
      this.botDeniedReadOnlyInAttempt = true
    }
    if (category === 'steward_delegation_required') {
      this.botDeniedStewardInAttempt = true
    }
    this.producedTextSinceBotDenial = false
  }

  cancelIdle(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  scheduleIdle(): void {
    this.cancelIdle()
    const ms = this.host.sessionIdleReclaimMs()
    if (ms <= 0 || this.dead) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.dead) return
      if (this.running || this.bgTasks.size > 0 || this.pending.size > 0) {
        this.scheduleIdle()
        return
      }
      void this.close()
    }, ms)
    this.idleTimer.unref?.()
  }

  engineRef(): string | undefined { return this.acpId }
  whenEngineRef(): Promise<string | undefined> { return Promise.resolve(this.acpId) }
  currentModel(): string | undefined { return this.model }
  currentEffort(): string | undefined { return this.effort }
  state(): 'idle' | 'running' | 'closed' { return (this.dead || !this.host.isPeerAlive()) ? 'closed' : this.running ? 'running' : 'idle' }
  canSteer(): boolean { return this.running && !this.dead && this.host.isPeerAlive() && this.host.isSteerSupported() }
  activeTasks(): number { return this.bgTasks.size }
  pendingRequests(): number { return this.pending.size }

  async steer(
    inputId: string,
    text: string,
    origin?: InputOrigin,
    attachments?: readonly LocalAttachment[],
  ): Promise<boolean> {
    if (!this.canSteer() || !this.acpId) return false
    const method = this.host.activeSteerMethod()
    if (!method) return false
    const rpc = this.host.peer()
    const dialect = this.host.currentDialect()
    const supportsImage = this.host.supportsPromptImages()
    const blocks = buildAcpPromptBlocks(text, attachments, supportsImage, {
      includeAttachmentId: this.botRuntime !== undefined,
      gluesTextBlocks: dialect?.gluesTextBlocks,
      escapeContextCommands: dialect?.escapeContextCommands,
    })
    try {
      let injected = false
      if (method === 'session/steer') {
        const reply = (await rpc.request(
          'session/steer',
          { sessionId: this.acpId, contentBlocks: blocks, clientUserMessageId: inputId },
          { timeoutMs: 30_000 },
        )) as Record<string, unknown> | undefined
        injected = reply?.['steered'] === true
      } else if (method === 'mcode/session/steer') {
        // MiniMax Code's extension takes one plain text block; attachments fall back to normal queued prompt.
        const first = blocks[0]
        if (blocks.length !== 1 || first?.['type'] !== 'text' || typeof first['text'] !== 'string') {
          return false
        }
        const reply = (await rpc.request(
          'mcode/session/steer',
          { sessionId: this.acpId, text: first['text'], clientRequestId: inputId },
          { timeoutMs: 30_000 },
        )) as Record<string, unknown> | undefined
        injected = reply?.['mode'] === 'steered' || reply?.['steered'] === true || reply?.['outcome'] === 'injected'
      } else {
        const reply = (await rpc.request(
          method,
          { sessionId: this.acpId, prompt: blocks },
          { timeoutMs: 30_000 },
        )) as Record<string, unknown> | undefined
        injected = reply?.['outcome'] === 'injected' || reply?.['steered'] === true
      }
      if (!injected || this.dead) return false
      const wireAtts = stripLocalAttachments(attachments)
      this.emitter.emit({
        kind: 'user_message',
        input: text,
        inputId,
        evidence: 'acknowledged',
        ...(origin ? { origin } : {}),
        ...(wireAtts ? { attachments: wireAtts } : {}),
      })
      return true
    } catch (err) {
      if (err instanceof AcpRpcError) {
        if (err.code === -32601) {
          this.host.markSteerUnsupported(method, err.message)
        }
        return false
      }
      throw err
    }
  }

  flushDeferredModeChange(): Promise<void> {
    if (this.deferredFlushPromise) return this.deferredFlushPromise
    if (this.dead || this.running || !this.host.isPeerAlive()) return Promise.resolve()
    if (this.deferredTier === undefined && this.deferredModeId === undefined) return Promise.resolve()
    const run = (async () => {
      while (!this.dead && !this.running && this.host.isPeerAlive()) {
        const tier = this.deferredTier
        const modeReq = this.deferredModeId
        if (tier === undefined && modeReq === undefined) break
        this.deferredTier = undefined
        this.deferredModeId = undefined
        if (tier !== undefined) {
          const res = await this.host.applyPermissionMode(this, tier).catch((err) => {
            const msg = (err instanceof Error ? err.message : String(err)).slice(0, 160)
            this.host.recordDiagnostic(
              'acp_deferred_mode_flush_failed',
              'warn',
              `${this.host.displayName()} deferred permission tier "${tier}" flush failed: ${msg}`,
              { tier, reason: msg },
            )
            return undefined
          })
          if (res?.deferred) {
            if (modeReq !== undefined && this.deferredModeId === undefined) {
              this.deferredModeId = modeReq
            }
            break
          }
        }
        if (modeReq !== undefined && !this.dead && !this.running && this.host.isPeerAlive()) {
          const res = await this.host.applyModeId(this, modeReq.modeId, {
            ...(modeReq.updateTier !== undefined ? { updateTier: modeReq.updateTier } : {}),
          }).catch((err) => {
            const msg = (err instanceof Error ? err.message : String(err)).slice(0, 160)
            this.host.recordDiagnostic(
              'acp_deferred_mode_flush_failed',
              'warn',
              `${this.host.displayName()} deferred mode "${modeReq.modeId}" flush failed: ${msg}`,
              { modeId: modeReq.modeId, reason: msg },
            )
            return undefined
          })
          if (res?.deferred) break
        }
      }
    })().finally(() => {
      if (this.deferredFlushPromise === run) this.deferredFlushPromise = undefined
    })
    this.deferredFlushPromise = run
    return run
  }

  flushPendingAttemptTokens(preferTokens?: ReturnType<typeof extractAcpTokenUsage>): void {
    const chosen = preferTokens ?? this.pendingAttemptTokens
    this.pendingAttemptTokens = undefined
    if (chosen && !this.attemptEmittedTokens) {
      this.attemptEmittedTokens = true
      this.emitter.emit({ kind: 'usage', usage: { tokens: chosen } })
    }
  }
  onEvent(cb: (d: SessionEventDraft) => void): () => void { return this.emitter.onEvent(cb) }

  async prompt(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<void> {
    if (this.dead) throw new Error('ACP session is closed')
    this.cancelIdle()
    if (this.deferredFlushPromise || this.deferredTier !== undefined || this.deferredModeId !== undefined) {
      await this.flushDeferredModeChange()
      if (this.dead) throw new Error('ACP session is closed')
      this.cancelIdle()
    }
    const rpc = this.host.peer()
    this.clearRetryTimer()
    this.running = true
    const myEpoch = ++this.turnEpoch
    this.turnTailText = ''
    this.pendingErrorBanner = ''
    this.turnHadActivity = false
    this.resetActiveTurnMeta()
    this.botDeniedToolsInAttempt = []
    this.botDeniedReadOnlyInAttempt = false
    this.botDeniedStewardInAttempt = false
    this.producedTextSinceBotDenial = false
    this.attemptEmittedTokens = false
    this.pendingAttemptTokens = undefined
    this.lastSubagentUsageSig.clear()
    const wireAtts = stripLocalAttachments(attachments)
    const executorName = this.host.displayName()
    const dialect = this.host.currentDialect()
    const firstMediaError = attachments?.find((a) => a.imageError)?.imageError
    if (firstMediaError) {
      const msg = formatAttachmentMediaError({ ...firstMediaError, executor: executorName })
      this.running = false
      this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
      const startedDraft = this.emitter.emit({ kind: 'turn_started' })
      this.turnStartedAtMs = startedDraft.receivedAt
      const endedDraft = this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'failed', failure: 'invalid_request', reason: msg } })
      this.recordCompletedTurn(endedDraft.receivedAt)
      this.flushDeferredModeChange()
      this.scheduleIdle()
      return
    }
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
    const startedDraft = this.emitter.emit({ kind: 'turn_started' })
    this.turnStartedAtMs = startedDraft.receivedAt
    const supportsImage = this.host.supportsPromptImages()
    if (!supportsImage && attachments?.some((a) => a.kind === 'image' || a.mediaType?.toLowerCase().startsWith('image/') === true)) {
      this.emitter.emit({
        kind: 'notice',
        tone: 'warn',
        code: 'E_MEDIA_FALLBACK_TEXT',
        text: `${executorName} does not advertise direct image input; attached image(s) were passed as local file paths.`,
      })
    }
    const includeAttachmentId = this.botRuntime !== undefined
    const promptBlockOpts = {
      includeAttachmentId,
      gluesTextBlocks: dialect?.gluesTextBlocks,
      escapeContextCommands: dialect?.escapeContextCommands,
    }
    const initialBlocks = buildAcpPromptBlocks(text, attachments, supportsImage, promptBlockOpts)
    const retryDelays = this.host.transientRetryDelaysMs()
    let mediaFallbackTried = false

    const finishFailed = (failure: ReturnType<typeof classifyFailure>, reason: string): void => {
      if (!this.running || this.turnEpoch !== myEpoch) return
      this.clearRetryTimer()
      this.running = false
      this.calls.clear()
      this.toolCallDescriptions.clear()
      this.turnTailText = ''
      this.flushPendingErrorBanner()
      this.flushPendingAttemptTokens()
      const endedDraft = this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'failed', failure, reason } })
      this.recordCompletedTurn(endedDraft.receivedAt)
      this.flushDeferredModeChange()
      this.scheduleIdle()
    }

    const trySafeJpegFallback = async (retryIdx: number, sandboxRecoveryIdx: number): Promise<boolean> => {
      if (mediaFallbackTried || !supportsImage || !attachments?.some((a) => a.base64Image && !a.imageError)) return false
      if (this.dead || !this.running || this.turnEpoch !== myEpoch || rpc.closed) return false
      mediaFallbackTried = true
      let changed = false
      const rebuilt: LocalAttachment[] = []
      for (const att of attachments) {
        if (att.base64Image && !att.imageError) {
          const rawBuf = Buffer.from(att.base64Image, 'base64')
          const safe = await transcodeImageToSafeJpeg(
            att.normalizedLocalPath || att.localPath,
            rawBuf,
            att.mediaType ?? 'image/png',
            { maxDimension: 1600, quality: 80 },
          ).catch(() => undefined)
          if (safe && safe.data.length > 0) {
            changed = true
            rebuilt.push({
              ...att,
              mediaType: safe.mediaType,
              base64Image: safe.data.toString('base64'),
            })
            continue
          }
        }
        rebuilt.push(att)
      }
      if (!changed || this.dead || !this.running || this.turnEpoch !== myEpoch || rpc.closed) return false
      this.pendingErrorBanner = ''
      this.turnTailText = ''
      this.calls.clear()
      this.toolCallDescriptions.clear()
      runAttempt(buildAcpPromptBlocks(text, rebuilt, true, promptBlockOpts), retryIdx, sandboxRecoveryIdx)
      return true
    }

    const handlePossibleMediaFailure = (rawReason: string, retryIdx: number, sandboxRecoveryIdx: number): boolean => {
      if (dialect?.isPoisonedSessionError?.({ message: rawReason })) {
        this.pendingErrorBanner = ''
        this.emitter.emit({
          kind: 'notice',
          tone: 'warn',
          code: 'E_ACP_SESSION_POISONED',
          text: `${executorName} session exceeded its inline media budget; start a new session to continue.`,
        })
        finishFailed('invalid_request', rawReason)
        return true
      }
      const mediaErr = classifyUpstreamMediaError(rawReason, { executor: executorName, attachments })
      if (!mediaErr) return false
      // Never flush raw `⚠ INVALID_ARGUMENT (code 400): ...` into assistant bubbles when we surface a structured media error.
      this.pendingErrorBanner = ''
      const friendly = formatAttachmentMediaError(mediaErr)
      if (!mediaFallbackTried && supportsImage && attachments?.some((a) => a.base64Image && !a.imageError)) {
        void trySafeJpegFallback(retryIdx, sandboxRecoveryIdx).then((retried) => {
          if (!retried) finishFailed('invalid_request', friendly)
        })
        return true
      }
      finishFailed('invalid_request', friendly)
      return true
    }

    const scheduleTransientRetry = (retryIdx: number, failure: ReturnType<typeof classifyFailure>, reason: string): boolean => {
      if (!this.host.isAntigravity() || !isRetryableAntigravityFailure(failure) || retryIdx >= retryDelays.length) return false
      if (this.dead || !this.running || this.turnEpoch !== myEpoch || rpc.closed) return false
      const delayMs = Math.max(0, Math.round(retryDelays[retryIdx] ?? 0))
      this.pendingErrorBanner = ''
      this.turnTailText = ''
      this.calls.clear()
      this.toolCallDescriptions.clear()
      this.emitter.emit({
        kind: 'retry',
        attempt: retryIdx + 1,
        maxAttempts: retryDelays.length,
        delayMs,
        reason: clampChars(reason, 2_000),
      })
      const contPrompt = buildAntigravityContinuationPrompt(reason, this.turnHadActivity)
      const contBlocks = buildAcpPromptBlocks(contPrompt, undefined, false, {
        gluesTextBlocks: dialect?.gluesTextBlocks,
        escapeContextCommands: dialect?.escapeContextCommands,
        isInjectedContext: true,
      })
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined
        if (this.dead || !this.running || this.turnEpoch !== myEpoch) return
        if (rpc.closed) {
          finishFailed(failure, reason)
          return
        }
        runAttempt(contBlocks, retryIdx + 1)
      }, delayMs)
      this.retryTimer.unref?.()
      return true
    }

    const runAttempt = (promptBlocks: unknown[], retryIdx: number, sandboxRecoveryIdx = 0): void => {
      this.flushPendingAttemptTokens()
      this.turnTailText = ''
      this.pendingErrorBanner = ''
      this.botDeniedToolsInAttempt = []
      this.botDeniedReadOnlyInAttempt = false
      this.producedTextSinceBotDenial = false
      this.attemptEmittedTokens = false
      this.pendingAttemptTokens = undefined
      void rpc.request('session/prompt', { sessionId: this.acpId, prompt: promptBlocks }, { timeoutMs: null }).then(
        (r) => {
          if (!this.running || this.turnEpoch !== myEpoch) return
          const respRec = isRec(r) ? r : undefined
          const promptTokens = extractAcpTokenUsage(
            respRec?.['usage'] ?? (isRec(respRec?.['_meta']) ? respRec['_meta']['usage'] : undefined),
          )
          this.flushPendingAttemptTokens(promptTokens)
          const stop = (r as { stopReason?: string } | undefined)?.stopReason
          const tailText = this.turnTailText
          this.turnTailText = ''
          const agyErr = stop !== 'cancelled' && stop !== 'refusal' && this.host.isAntigravity()
            ? detectAntigravityErrorText(tailText)
            : undefined
          if (agyErr !== undefined) {
            if (handlePossibleMediaFailure(agyErr, retryIdx, sandboxRecoveryIdx)) return
            const failure = classifyFailure(agyErr)
            if (scheduleTransientRetry(retryIdx, failure, agyErr)) return
            finishFailed(failure, agyErr)
            return
          }
          // `agy acp` cancels the cascade (`CancelCascadeInvocation`) immediately when any tool confirmation
          // is denied, yet still resolves `session/prompt` with `stopReason: 'end_turn'` and zero text.
          // When isolated Bot sandbox blocked a disallowed host/personal tool, give the model a bounded
          // continuation prompt so it can finish with authorized MCP tools or explain cleanly in text.
          const deniedInAttempt = this.botDeniedToolsInAttempt.slice()
          const haltedByBotSandbox =
            stop !== 'cancelled'
            && stop !== 'refusal'
            && this.host.isAntigravity()
            && this.botRuntime !== undefined
            && deniedInAttempt.length > 0
            && !this.producedTextSinceBotDenial
          if (haltedByBotSandbox) {
            const deniedSummary = [...new Set(deniedInAttempt)].join(', ')
            const readOnlyBlocked = this.botDeniedReadOnlyInAttempt
            const stewardBlocked = this.botDeniedStewardInAttempt || this.botRuntime?.executionStance === 'delegate_only'
            if (sandboxRecoveryIdx < MAX_ANTIGRAVITY_SANDBOX_RECOVERY_ATTEMPTS && !this.dead && !rpc.closed) {
              this.calls.clear()
              this.toolCallDescriptions.clear()
              const contPrompt = buildAntigravitySandboxRecoveryPrompt(deniedSummary, {
                readOnlyBlocked,
                stewardBlocked,
                botKind: this.botRuntime?.botKind,
              })
              const contBlocks = buildAcpPromptBlocks(contPrompt, undefined, false, {
                gluesTextBlocks: dialect?.gluesTextBlocks,
                escapeContextCommands: dialect?.escapeContextCommands,
                isInjectedContext: true,
              })
              runAttempt(contBlocks, retryIdx, sandboxRecoveryIdx + 1)
              return
            }
            this.emitter.emit({
              kind: 'notice',
              tone: 'warn',
              code: 'E_BOT_TOOL_BLOCKED',
              text: stewardBlocked
                ? `管家调度边界已拦截引擎原生执行工具调用（${deniedSummary}）：当前 Bot 处于「仅调度不下场（delegate_only）」模式，具体读码、调研、改码与命令执行须通过 anywhere MCP 派给执行会话。`
                : readOnlyBlocked
                  ? `当前 Bot 处于「仅只读」权限模式，已拦截写入或命令工具调用（${deniedSummary}）；如需执行修改或命令，请在 Bot 配置中切换权限模式。`
                  : `Bot 安全边界已拦截不允许的工具调用（${deniedSummary}）：仅拦截宿主机敏感凭据/系统配置路径及未授权的个人 MCP 服务；其他正常原生工具与已授权的 anywhere / anywhere-memory MCP 工具均可使用。`,
            })
          }
          this.clearRetryTimer()
          this.running = false
          this.calls.clear()
          this.toolCallDescriptions.clear()
          this.botDeniedToolsInAttempt = []
          this.botDeniedReadOnlyInAttempt = false
          this.botDeniedStewardInAttempt = false
          this.producedTextSinceBotDenial = false
          this.flushPendingErrorBanner()
          const endedDraft = this.emitter.emit({
            kind: 'turn_ended',
            outcome: stop === 'cancelled'
              ? { kind: 'aborted' }
              : stop === 'refusal'
                ? { kind: 'failed', failure: 'invalid_request', reason: 'refusal' }
                : { kind: 'completed' },
          })
          this.recordCompletedTurn(endedDraft.receivedAt)
          this.flushDeferredModeChange()
          this.scheduleIdle()
        },
        (e: unknown) => {
          if (!this.running || this.turnEpoch !== myEpoch) return
          const reason = clampChars(e instanceof Error ? e.message : String(e), 8_000)
          const errCode = (e as { code?: unknown } | undefined)?.code
          const errData = (e as { data?: unknown } | undefined)?.data
          if (dialect?.isPoisonedSessionError?.({ ...(typeof errCode === 'number' ? { code: errCode } : {}), message: reason, data: errData })) {
            this.pendingErrorBanner = ''
            this.emitter.emit({
              kind: 'notice',
              tone: 'warn',
              code: 'E_ACP_SESSION_POISONED',
              text: `${executorName} session exceeded its inline media budget; start a new session to continue.`,
            })
            finishFailed('invalid_request', reason)
            return
          }
          if (handlePossibleMediaFailure(reason, retryIdx, sandboxRecoveryIdx)) return
          const isNonAuth = typeof errCode === 'number'
            && dialect?.nonAuthServerError?.({ code: errCode, message: reason, data: errData }) === true
          let failure: ReturnType<typeof classifyFailure>
          if (!isNonAuth && isAcpAuthError(e, dialect)) {
            failure = 'auth'
          } else {
            failure = classifyFailure(reason)
            if (isNonAuth && failure === 'auth') failure = 'provider'
          }
          if (scheduleTransientRetry(retryIdx, failure, reason)) return
          finishFailed(failure, reason)
        },
      )
    }

    runAttempt(initialBlocks, 0)
    await Promise.resolve()
  }

  async cancel(): Promise<void> {
    // Immediately unblock any open permission/elicitation prompt before notifying `session/cancel` so ACP
    // servers blocked awaiting user confirmation process cancellation right away.
    if (this.pending.size > 0) {
      for (const [reqId, entry] of [...this.pending]) {
        this.pending.delete(reqId)
        this.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId })
        entry.resolve(null)
      }
    }
    if (this.retryTimer !== undefined) {
      this.clearRetryTimer()
      if (this.running && !this.dead) {
        this.running = false
        this.turnEpoch++
        this.calls.clear()
        this.toolCallDescriptions.clear()
        this.turnTailText = ''
        this.pendingErrorBanner = ''
        this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
        this.flushDeferredModeChange()
        this.scheduleIdle()
      }
      return
    }
    if (this.acpId !== undefined && !this.dead) {
      this.host.peer().notify('session/cancel', { sessionId: this.acpId })
    }
  }

  async fork(boundary: 'last_turn_end' | 'now', opts?: ForkOptions): Promise<{ forkRef: string }> {
    if (!this.host.isForkAllowed() || !this.acpId) {
      throw Object.assign(new Error('ACP agent does not advertise session/fork'), { code: 'E_FORK_UNSUPPORTED' })
    }
    const lastCompletedTurn = this.completedTurns.at(-1)
    const hasNodeCut = opts?.upToAt !== undefined || opts?.upToTurn !== undefined
    const isHistorical =
      opts?.historicalCut === true
      || (opts?.upToTurn !== undefined && opts?.totalCompletedTurns !== undefined && opts.upToTurn < opts.totalCompletedTurns)
      || (opts?.historicalCut !== false && hasNodeCut && (
        this.running
        || lastCompletedTurn === undefined
        || (opts?.upToAt !== undefined && lastCompletedTurn.startedAtMs > opts.upToAt)
      ))

    if (!isHistorical) {
      if (this.running && boundary === 'last_turn_end') {
        throw Object.assign(
          new Error('ACP session is still running; wait for the current turn to finish before forking'),
          { code: 'E_CONFLICT', details: { reason: 'fork_busy' } },
        )
      }
      const r = (await this.host.peer().request(
        'session/fork',
        { sessionId: this.acpId, ...(this.cwd ? { cwd: this.cwd } : {}) },
        { timeoutMs: 30_000 },
      )) as { sessionId?: unknown } | undefined
      if (typeof r?.sessionId !== 'string' || !r.sessionId) {
        throw Object.assign(new Error('ACP session/fork returned no sessionId'), { code: 'E_FORK_UNSUPPORTED' })
      }
      return { forkRef: r.sessionId }
    }

    // ── Historical middle-node fork: ordered native -> protocol rewind -> platform helper fork+rewind ──
    const effectiveDialect = this.host.effectiveDialectId()
    const strategyFailures: string[] = []
    const recordStrategyFailure = (strategy: string, err: unknown): void => {
      const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim().slice(0, 160)
      const summary = `${strategy}: ${msg || 'failed'}`
      strategyFailures.push(summary)
      this.host.recordDiagnostic(
        'acp_fork_strategy_failed',
        'warn',
        `${this.host.displayName()} historical fork ${summary}`,
        { strategy, reason: (msg || 'failed').slice(0, 200) },
      )
    }

    // Populate turns / messageIds / cursors from `session/load` when session was opened via `session/resume`,
    // or when the runtime supports `session/rewind` and no cursors were emitted live during `session/new`.
    const skipPreReplay = this.host.isAntigravity() && !this.host.supportsJetbrainsAirFork()
    if (
      !skipPreReplay
      && !this.running
      && this.host.loadAdvertised
      && !this.replayCaptured
      && (
        this.completedTurns.length === 0
        || (opts?.totalCompletedTurns !== undefined && this.completedTurns.length < opts.totalCompletedTurns)
        || (opts?.upToTurn !== undefined && this.completedTurns.length < opts.upToTurn)
        || (this.host.supportsSessionRewind && this.cursors.size === 0)
      )
    ) {
      await this.refreshReplayForkMeta()
    }

    const targetTurnIndex = resolveAcpForkTurnIndex(this.completedTurns, opts)
    const targetTurn = targetTurnIndex !== undefined ? this.completedTurns[targetTurnIndex] : undefined
    const targetTurnNumber = opts?.upToTurn ?? (targetTurnIndex !== undefined ? targetTurnIndex + 1 : undefined)

    // Strategy 1: Standard ACP Session Cursor (`session/fork { cursorId }`)
    if (targetTurn?.forkCursorId) {
      try {
        const r = (await this.host.peer().request(
          'session/fork',
          {
            sessionId: this.acpId,
            ...(this.cwd ? { cwd: this.cwd } : {}),
            cursorId: targetTurn.forkCursorId,
          },
          { timeoutMs: 30_000 },
        )) as { sessionId?: unknown } | undefined
        if (typeof r?.sessionId === 'string' && r.sessionId) {
          return { forkRef: r.sessionId }
        }
        recordStrategyFailure('cursor', 'returned no sessionId')
      } catch (err) {
        // `-32602` means the cursor was rejected; fall through to other verified strategies or fail closed.
        const code = (err as { code?: unknown } | undefined)?.code
        recordStrategyFailure('cursor', err)
        if (code !== -32602) {
          if (this.running && boundary === 'last_turn_end') {
            throw Object.assign(
              new Error('ACP session is still running; wait for the current turn to finish before forking'),
              { code: 'E_CONFLICT', details: { reason: 'fork_busy' } },
            )
          }
        }
      }
    }

    // Strategy 2a: Native JetBrains AIR fork-point (`_meta.jetbrains.air.fork`) — agy >= 1.5.28, claude-acp, codex-acp
    const targetMsgId = targetTurn?.agentMessageId ?? targetTurn?.thoughtMessageId
    if (targetMsgId && this.host.supportsJetbrainsAirFork()) {
      const assistantText = targetTurn?.assistantText ?? ''
      let occurrence = 1
      if (assistantText && targetTurnIndex !== undefined) {
        occurrence = 0
        for (let i = 0; i <= targetTurnIndex; i++) {
          if (this.completedTurns[i]?.assistantText === assistantText) occurrence += 1
        }
        if (occurrence < 1) occurrence = 1
      }
      try {
        const r = (await this.host.peer().request(
          'session/fork',
          {
            sessionId: this.acpId,
            ...(this.cwd ? { cwd: this.cwd } : {}),
            _meta: {
              jetbrains: {
                air: {
                  fork: {
                    version: 1,
                    messageId: targetMsgId,
                    ...(assistantText ? { messageFingerprint: sha256Fingerprint(assistantText), messageOccurrence: occurrence } : {}),
                  },
                },
              },
            },
          },
          { timeoutMs: 30_000 },
        )) as { sessionId?: unknown } | undefined
        if (typeof r?.sessionId === 'string' && r.sessionId) {
          return { forkRef: r.sessionId }
        }
        recordStrategyFailure('jetbrains_air', 'returned no sessionId')
      } catch (err) {
        recordStrategyFailure('jetbrains_air', err)
        // Fall through to protocol rewind / platform store rewind when supported
      }
    }

    // Strategy 2b: Native Mistral Vibe (`messageId` param on `session/fork`)
    if (effectiveDialect === 'mistral-vibe' && targetMsgId) {
      try {
        const r = (await this.host.peer().request(
          'session/fork',
          {
            sessionId: this.acpId,
            ...(this.cwd ? { cwd: this.cwd } : {}),
            messageId: targetMsgId,
          },
          { timeoutMs: 30_000 },
        )) as { sessionId?: unknown } | undefined
        if (typeof r?.sessionId === 'string' && r.sessionId) {
          return { forkRef: r.sessionId }
        }
        recordStrategyFailure('mistral_vibe', 'returned no sessionId')
      } catch (err) {
        recordStrategyFailure('mistral_vibe', err)
        // Fall through
      }
    }

    // Strategy 2c: Native Goose (`_meta.conversationBefore` unix seconds when unambiguous)
    if (effectiveDialect === 'goose' && targetTurnIndex !== undefined) {
      const nextTurn = this.completedTurns[targetTurnIndex + 1]
      if (targetTurn && nextTurn && targetTurn.endedAtMs > 0 && nextTurn.startedAtMs > 0) {
        const endSec = Math.floor(targetTurn.endedAtMs / 1000)
        const nextStartSec = Math.floor(nextTurn.startedAtMs / 1000)
        if (nextStartSec > endSec) {
          try {
            const r = (await this.host.peer().request(
              'session/fork',
              {
                sessionId: this.acpId,
                ...(this.cwd ? { cwd: this.cwd } : {}),
                _meta: { conversationBefore: nextStartSec },
              },
              { timeoutMs: 30_000 },
            )) as { sessionId?: unknown } | undefined
            if (typeof r?.sessionId === 'string' && r.sessionId) {
              return { forkRef: r.sessionId }
            }
            recordStrategyFailure('goose_conversation_before', 'returned no sessionId')
          } catch (err) {
            recordStrategyFailure('goose_conversation_before', err)
            // Fall through to Goose SQLite store rewind
          }
        }
      }
    }

    // Remaining strategies (protocol fork+rewind and helper fork+store-rewind) require an idle source turn
    if (this.running && boundary === 'last_turn_end') {
      throw Object.assign(
        new Error('ACP session is still running; wait for the current turn to finish before forking'),
        { code: 'E_CONFLICT', details: { reason: 'fork_busy' } },
      )
    }

    // Strategy 3: ACP Protocol Fork + Rewind (`session/fork` -> `session/load` -> `session/rewind`)
    if (this.host.supportsSessionRewind && this.host.loadAdvertised) {
      const rpc = this.host.peer()
      let forkRef: string | undefined
      try {
        const forked = (await rpc.request(
          'session/fork',
          { sessionId: this.acpId, ...(this.cwd ? { cwd: this.cwd } : {}) },
          { timeoutMs: 30_000 },
        )) as { sessionId?: unknown } | undefined
        forkRef = typeof forked?.sessionId === 'string' && forked.sessionId ? forked.sessionId : undefined
      } catch (err) {
        recordStrategyFailure('protocol_rewind_fork', err)
      }
      if (forkRef) {
        let rewoundOk = false
        try {
          const replay = await this.host.captureReplayForkMeta(forkRef, this.cwd)
          const replayIdx = replay ? resolveAcpForkTurnIndex(replay.turns, opts) : undefined
          const rewindCursorId = replayIdx !== undefined ? replay?.turns[replayIdx]?.rewindCursorId : undefined
          if (rewindCursorId) {
            try {
              await rpc.request('session/rewind', { sessionId: forkRef, cursorId: rewindCursorId }, { timeoutMs: 30_000 })
            } catch (rwErr) {
              const code = (rwErr as { code?: unknown } | undefined)?.code
              if (code === -32601) {
                await rpc.request('_session/rewind', { sessionId: forkRef, cursorId: rewindCursorId }, { timeoutMs: 30_000 })
              } else {
                throw rwErr
              }
            }
            rewoundOk = true
            if (this.host.closeAdvertised) {
              await rpc.request('session/close', { sessionId: forkRef }, { timeoutMs: 5_000 }).catch(() => undefined)
            }
            return { forkRef }
          }
          recordStrategyFailure('protocol_rewind', 'no matching rewind cursor found in replayed fork')
        } catch (err) {
          recordStrategyFailure('protocol_rewind', err)
          rewoundOk = false
        } finally {
          if (!rewoundOk) {
            if (this.host.deleteAdvertised) {
              await rpc.request('session/delete', { sessionId: forkRef }, { timeoutMs: 5_000 }).catch(() => undefined)
            } else if (this.host.closeAdvertised) {
              await rpc.request('session/close', { sessionId: forkRef }, { timeoutMs: 5_000 }).catch(() => undefined)
            }
          }
        }
      }
    }

    // Strategy 4: Platform-orchestrated isolated helper `session/fork` + dialect store rewind
    if (effectiveDialect && supportsAcpStoreRewind(effectiveDialect) && (targetTurnNumber !== undefined || opts?.upToAt !== undefined)) {
      const forkRef = await this.host.forkInIsolatedHelper(this.acpId, this.cwd)
      const rewindCtx = {
        dialectId: effectiveDialect,
        forkRef,
        sourceRef: this.acpId,
        ...(this.cwd ? { cwd: this.cwd } : {}),
        homeDir: this.host.resolveHomeDir(),
        env: this.host.effectiveEnv(),
        ...(targetTurnNumber !== undefined ? { targetTurn: targetTurnNumber } : {}),
        ...(opts?.totalCompletedTurns !== undefined ? { totalCompletedTurns: opts.totalCompletedTurns } : {}),
        ...(opts?.upToAt !== undefined ? { upToAt: opts.upToAt } : {}),
        ...(this.host.antigravityAppDataDir() ? { antigravityAppDataDir: this.host.antigravityAppDataDir() } : {}),
        ...(this.host.remoteTransport() ? { remote: this.host.remoteTransport() } : {}),
      }
      const res = await rewindAcpForkedSession(rewindCtx)
      if (res.rewound) {
        return { forkRef }
      }
      recordStrategyFailure('store_rewind', res.reason ?? 'unresolved')
      // Fail closed: remove orphan un-truncated fork so later turns never leak or clutter storage.
      if (this.host.deleteAdvertised && this.host.isPeerAlive()) {
        await this.host.peer().request('session/delete', { sessionId: forkRef }, { timeoutMs: 5_000 }).catch(() => undefined)
      }
      await cleanupAcpForkedSession(rewindCtx).catch(() => undefined)
      throw Object.assign(
        new Error(`Could not rewind forked ${effectiveDialect} session to the selected turn (${res.reason ?? 'unresolved'}); refusing to fork from the latest turn`),
        {
          code: 'E_FORK_UNSUPPORTED',
          details: {
            reason: res.reason === 'fork_point_unresolved' ? 'fork_point_unresolved' : 'historical_fork_unsupported',
            hint: 'Fork from the latest completed turn instead',
            ...(res.reason ? { rewindReason: res.reason } : {}),
            ...(strategyFailures.length > 0 ? { strategyFailures } : {}),
          },
        },
      )
    }

    throw Object.assign(
      new Error('ACP session/fork only forks from the latest completed turn; forking from an earlier node is not supported by this ACP runtime'),
      {
        code: 'E_FORK_UNSUPPORTED',
        details: {
          reason: 'historical_fork_unsupported',
          hint: 'Fork from the latest completed turn instead',
          ...(strategyFailures.length > 0 ? { strategyFailures } : {}),
        },
      },
    )
  }

  /**
   * Rewind this ACP session back to `keepCompletedTurns` completed root turns:
   *  1. Prefer atomic historical fork-swap when `session/fork` is allowed (preserves source session on error and
   *     reuses all 4 ACP historical strategies including cursor, JetBrains AIR, protocol rewind, and 14-dialect store rewind).
   *  2. Fall back to direct in-place `session/rewind` (`_session/rewind`) when advertised without `session/fork`.
   *  3. Throw `E_FORK_UNSUPPORTED` when neither works so `DeviceNode` degrades cleanly to `context_replay`.
   */
  async rewind(opts: { keepCompletedTurns: number; totalCompletedTurns?: number | undefined; upToAt?: number | undefined }): Promise<{ mode: 'native_rewind' | 'fork_swap'; engineRef: string }> {
    if (!this.acpId) {
      throw Object.assign(new Error('ACP session has no engine id yet'), { code: 'E_FORK_UNSUPPORTED', details: { reason: 'no_engine_ref' } })
    }
    const forkOpts: ForkOptions = {
      upToTurn: opts.keepCompletedTurns,
      ...(opts.totalCompletedTurns !== undefined ? { totalCompletedTurns: opts.totalCompletedTurns } : {}),
      ...(opts.upToAt !== undefined ? { upToAt: opts.upToAt } : {}),
      historicalCut: true,
    }
    if (this.host.isForkAllowed()) {
      try {
        const out = await this.fork('last_turn_end', forkOpts)
        return { mode: 'fork_swap', engineRef: out.forkRef }
      } catch (err) {
        // If fork failed and direct in-place `session/rewind` is available, try it before giving up.
        if (!this.host.supportsSessionRewind) throw err
      }
    }
    if (this.host.supportsSessionRewind) {
      if (
        !this.running
        && this.host.loadAdvertised
        && !this.replayCaptured
        && (this.completedTurns.length < opts.keepCompletedTurns || this.cursors.size === 0)
      ) {
        await this.refreshReplayForkMeta()
      }
      const targetTurnIndex = resolveAcpForkTurnIndex(this.completedTurns, forkOpts)
      const rewindCursorId = targetTurnIndex !== undefined ? this.completedTurns[targetTurnIndex]?.rewindCursorId : undefined
      if (rewindCursorId) {
        const rpc = this.host.peer()
        try {
          await rpc.request('session/rewind', { sessionId: this.acpId, cursorId: rewindCursorId }, { timeoutMs: 30_000 })
        } catch (rwErr) {
          const code = (rwErr as { code?: unknown } | undefined)?.code
          if (code === -32601) {
            await rpc.request('_session/rewind', { sessionId: this.acpId, cursorId: rewindCursorId }, { timeoutMs: 30_000 })
          } else {
            throw rwErr
          }
        }
        if (targetTurnIndex !== undefined) {
          this.completedTurns.splice(targetTurnIndex + 1)
          const keptEntityIds = new Set<string>()
          const keptMsgIds = new Set<string>()
          for (const t of this.completedTurns) {
            if (t.userMessageId) keptMsgIds.add(t.userMessageId)
            if (t.agentMessageId) keptMsgIds.add(t.agentMessageId)
            if (t.thoughtMessageId) keptMsgIds.add(t.thoughtMessageId)
            for (const eid of t.entityIds) keptEntityIds.add(eid)
          }
          for (const [cid, rec] of [...this.cursors.entries()]) {
            if (rec.afterTurnIndex !== undefined && rec.afterTurnIndex > targetTurnIndex) {
              this.cursors.delete(cid)
            } else if (
              rec.afterTurnIndex === undefined
              && rec.anchorId
              && !keptMsgIds.has(rec.anchorId)
              && !keptEntityIds.has(rec.anchorId)
            ) {
              this.cursors.delete(cid)
            }
          }
          linkAcpCursorsToTurns(this.completedTurns, this.cursors)
        }
        return { mode: 'native_rewind', engineRef: this.acpId }
      }
    }
    throw Object.assign(
      new Error('ACP runtime does not support historical rewind to the target turn'),
      { code: 'E_FORK_UNSUPPORTED', details: { reason: 'native_rewind_unsupported' } },
    )
  }

  answer(requestId: string, input: AnswerInput): Promise<boolean> {
    const entry = this.pending.get(requestId)
    if (entry === undefined) return Promise.resolve(false)
    this.pending.delete(requestId)
    entry.resolve(input)
    return Promise.resolve(true)
  }

  async listCommands(): Promise<CommandListResult> {
    const cmds = this.commands.length > 0 ? this.commands : this.host.cachedCommands
    const modes = this.availableModes.length > 0 ? this.availableModes : this.host.cachedModes
    return {
      commands: cmds,
      ...(modes.length > 0 ? { modes } : {}),
      planMode: this.planMode,
      ...(this.modeId ? { modeId: this.modeId } : {}),
      source: 'runtime',
    }
  }

  /** Live runtime capability & MCP server verification for isolated ACP Bot sessions. */
  async inspectCapabilities(): Promise<LiveCapabilitySnapshot> {
    const rt = this.botRuntime
    if (!rt) {
      return {
        liveVerified: false,
        isolated: false,
        mountedTools: [],
        mountedMemoryTools: [],
        mcpServerStatuses: [],
      }
    }
    if (this.dead || !this.host.isPeerAlive()) {
      return {
        liveVerified: true,
        liveMcpProbed: true,
        sessionDead: true,
        isolated: true,
        mountedTools: [],
        mountedMemoryTools: [],
        mcpServerStatuses: [
          { name: 'anywhere', status: 'disconnected', error: 'ACP executor process is not running', toolCount: 0 },
          { name: 'anywhere-memory', status: 'disconnected', error: 'ACP executor process is not running', toolCount: 0 },
        ],
      }
    }
    const mountedSet = new Set(this.mountedAcpMcpServers)
    const unauthorized = this.mountedAcpMcpServers.filter((name) => !rt.allowedMcpServerNames.includes(name))
    const statuses: Array<{ name: string; status: string; error?: string; toolCount?: number; transient?: boolean }> = []
    let mountedTools: string[] = []
    let mountedMemoryTools: string[] = []

    const [hubProbe, memProbe] = await Promise.all([
      mountedSet.has('anywhere')
        ? probeLiveMcpServerTools(rt.mcpUrl, rt.botToken)
        : Promise.resolve({ ok: false, tools: [] as readonly string[], error: 'MCP server anywhere not mounted in ACP session', transient: false }),
      mountedSet.has('anywhere-memory')
        ? probeLiveMcpServerTools(rt.memoryMcpUrl, rt.botToken)
        : Promise.resolve({ ok: false, tools: [] as readonly string[], error: 'MCP server anywhere-memory not mounted in ACP session', transient: false }),
    ])

    if (hubProbe.ok) {
      mountedTools = [...hubProbe.tools]
      statuses.push({ name: 'anywhere', status: 'connected', toolCount: mountedTools.length })
    } else {
      statuses.push({
        name: 'anywhere',
        status: 'failed',
        error: hubProbe.error ?? 'unreachable',
        toolCount: 0,
        ...(hubProbe.transient === true ? { transient: true } : {}),
      })
    }
    if (memProbe.ok) {
      mountedMemoryTools = [...memProbe.tools]
      statuses.push({ name: 'anywhere-memory', status: 'connected', toolCount: mountedMemoryTools.length })
    } else {
      statuses.push({
        name: 'anywhere-memory',
        status: 'failed',
        error: memProbe.error ?? 'unreachable',
        toolCount: 0,
        ...(memProbe.transient === true ? { transient: true } : {}),
      })
    }
    for (const ext of rt.externalMcpServers) {
      if (!mountedSet.has(ext.name)) {
        statuses.push({ name: ext.name, status: 'missing', error: 'bound external MCP server not mounted' })
      } else {
        statuses.push({ name: ext.name, status: 'connected' })
      }
    }
    for (const extra of unauthorized) {
      statuses.push({ name: extra, status: 'unauthorized', error: 'unauthorized MCP server mounted' })
    }
    const probedNativeTools = extractNonMcpNativeTools([
      ...this.host.probedNativeTools,
      ...this.observedNativeTools,
    ])
    return {
      liveVerified: true,
      liveMcpProbed: true,
      isolated: unauthorized.length === 0,
      mountedTools,
      mountedMemoryTools,
      ...(probedNativeTools.length > 0 ? { probedNativeTools } : {}),
      mcpServerStatuses: statuses,
    }
  }

  async executeCommand(opts: ExecuteCommandOptions): Promise<ExecuteCommandResult> {
    if (this.dead) return { ok: false, error: 'ACP session is closed' }
    this.cancelIdle()
    try {
      const cmd = opts.command.trim().replace(/^\/+/, '')
      const cleanArgs = opts.args?.trim() ?? ''
      if (!cmd) return { ok: false, error: 'Command must not be empty' }

      if (cmd === 'plan') {
        const isFlag = !cleanArgs || /^(on|off|enter|exit|true|false)$/i.test(cleanArgs)
        const nextPlan = !cleanArgs ? !this.planMode : isFlag ? /^(on|enter|true)$/i.test(cleanArgs) : true
        try {
          const applyRes = nextPlan
            ? await this.host.applyModeId(this, this.host.resolvePlanModeId(this))
            : await this.host.applyDefaultMode(this)
          if (applyRes.deferred) {
            if (!isFlag && cleanArgs && this.running) {
              return { ok: false, error: 'Cannot send /plan prompt during an active turn' }
            }
            return {
              ok: true,
              handled: true,
              planMode: this.planMode,
              ...(this.modeId ? { modeId: this.modeId } : {}),
              output: nextPlan
                ? 'Plan mode will be enabled after the current turn finishes'
                : 'Plan mode will be disabled after the current turn finishes',
            }
          }
          if (!isFlag && cleanArgs) {
            if (this.running) return { ok: false, error: 'Cannot send /plan prompt during an active turn' }
            await this.prompt(randomUUID(), cleanArgs, { kind: 'user' }, opts.attachments)
          }
          return {
            ok: true,
            handled: true,
            planMode: this.planMode,
            ...(this.modeId ? { modeId: this.modeId } : {}),
            output: this.planMode ? 'Plan mode enabled' : 'Plan mode disabled',
          }
        } catch (err) {
          const hasSlashPlan = this.commands.some((c) => c.name === 'plan' || c.aliases?.includes('plan'))
            || this.host.cachedCommands.some((c) => c.name === 'plan' || c.aliases?.includes('plan'))
          if (hasSlashPlan) {
            if (this.running) return { ok: false, error: 'Cannot run /plan during an active turn' }
            const slashText = cleanArgs ? `/plan ${cleanArgs}` : '/plan'
            await this.prompt(randomUUID(), slashText, { kind: 'user' }, opts.attachments)
            this.planMode = nextPlan
            return { ok: true, handled: true, planMode: this.planMode }
          }
          return { ok: false, error: err instanceof Error ? err.message : 'Failed to toggle plan mode' }
        }
      }

      if (cmd === 'compact' && this.host.compactCommand()) {
        if (this.running) return { ok: false, error: 'Cannot run /compact during an active turn' }
        const target = this.host.compactCommand()!
        const slashText = cleanArgs ? `${target} ${cleanArgs}` : target
        await this.prompt(randomUUID(), slashText, { kind: 'user' }, opts.attachments)
        return { ok: true, handled: true }
      }

      const advertised = this.commands.some((c) => c.name === cmd || c.aliases?.includes(cmd))
        || this.host.cachedCommands.some((c) => c.name === cmd || c.aliases?.includes(cmd))
      if (advertised) {
        if (this.running) return { ok: false, error: `Cannot run /${cmd} during an active turn` }
        const slashText = cleanArgs ? `/${cmd} ${cleanArgs}` : `/${cmd}`
        await this.prompt(randomUUID(), slashText, { kind: 'user' }, opts.attachments)
        return { ok: true, handled: true }
      }

      return { ok: false, error: `Unknown ACP command: /${cmd}` }
    } finally {
      this.host.touchActivity()
      if (!this.running && !this.dead) this.scheduleIdle()
    }
  }

  close(): Promise<void> {
    if (this.dead) return Promise.resolve()
    this.cancelIdle()
    this.clearRetryTimer()
    const wasRunning = this.running
    this.dead = true
    this.running = false
    this.initializing = false
    this.applyingInitialMode = false
    this.turnEpoch++
    this.pendingErrorBanner = ''
    this.deferredTier = undefined
    this.deferredModeId = undefined
    this.deferredFlushPromise = undefined
    for (const [reqId, entry] of this.pending) {
      this.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId })
      entry.resolve(null)
    }
    this.pending.clear()
    this.calls.clear()
    this.bgTasks.clear()
    this.toolCallDescriptions.clear()
    this.stopSubagentTailers({ clearCursors: true, settleRunning: 'stopped' })
    this.host.sessions.delete(this)
    if (wasRunning) {
      this.flushPendingAttemptTokens()
      this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
    }
    if (this.acpId !== undefined) {
      if (wasRunning) {
        try { this.host.peer().notify('session/cancel', { sessionId: this.acpId }) } catch { /* ignore */ }
      }
      if (this.host.closeAdvertised && ![...this.host.sessions].some((other) => other.acpId === this.acpId && !other.dead)) {
        try {
          void this.host.peer().request('session/close', { sessionId: this.acpId }, { timeoutMs: 5_000 }).catch(() => undefined)
        } catch { /* ignore */ }
      }
    }
    if (this.host.isRetiringWhenIdle() && !this.host.hasActiveWork()) {
      return this.host.close().catch(() => undefined)
    }
    this.host.scheduleIdleReclaim()
    return Promise.resolve()
  }
}

export interface AcpAdapterOptions {
  dialectId?: string
  dialect?: AcpDialectHooks
  agentSpec?: AcpAgentSpec
  ownership?: ProviderOwnershipJournal
  extraSearchDirs?: string[]
  directSpawn?: boolean
  /** Optional remote transport (e.g. SSH stdio relay) — spawns the ACP CLI on a remote host instead of locally. */
  remote?: RemoteSpawnTransport
  /** Reclaim idle ACP host process after this many ms with zero open sessions (0 disables; default 5 min for ordinary/worker sessions). */
  idleReclaimMs?: number
  /** Reclaim idle interactive Bot ACP session after this many ms (0 disables; default 6 hours via `AA_BOT_ACP_IDLE_RECLAIM_MS`). */
  botIdleReclaimMs?: number
  /** Max isolated per-Bot ACP host processes kept warm before priority-LRU eviction of idle hosts (default 12). */
  maxIsolatedBotHosts?: number
  /** Grace window (ms) to wait for child exit/close + stderr drain after stdout/stdin EOF before force-reaping (default 1500 ms). */
  exitGraceMs?: number
  /** Default working directory for host launch / catalog probes. */
  defaultCwd?: string
  /** Optional launch mode/env/command overrides used when re-evaluating `agentSpec.versionRules` at spawn time. */
  launchMode?: PermissionTier
  launchEnvOverrides?: Record<string, string>
  launchCommandOverride?: string
  /** Dedicated isolated Bot executor runtime (spawns an isolated per-Bot ACP host process). */
  isolatedBotRuntime?: ResolvedBotRuntime
  /** Strictly refuse launch before spawning when below `minimumVersions` (default: seamless-adapt and upgrade to E_CLI_VERSION_UNSUPPORTED on failure). */
  enforceMinimumVersion?: boolean
  /** Backoff delays (ms) for bounded in-session retry on transient Antigravity upstream provider/overloaded errors (`[]` disables). */
  transientRetryDelaysMs?: readonly number[]
  /** Backoff delays (ms) for bounded retry on transient ACP `-32603` start/reopen errors (`[]` disables; default `[250, 500]`). */
  transientStartRetryDelaysMs?: readonly number[]
  /** Optional reloader for `agent-profiles.json` invoked during explicit `refreshVersion()` (force recheck). */
  reloadAgentSpec?: () => AcpAgentSpec | undefined
}

function candidateCommandsForAcp(command: string, agentSpec?: AcpAgentSpec): readonly string[] {
  if (!agentSpec || command !== agentSpec.command) return [command]
  return commandsForAcpSpec(agentSpec)
}

function namesakePolicyForAcp(options: AcpAdapterOptions): AcpAgentSpec['namesakePolicy'] {
  if (options.agentSpec?.namesakePolicy) return options.agentSpec.namesakePolicy
  const fallbackId = options.agentSpec?.extendsId ?? options.dialectId ?? options.agentSpec?.id
  return fallbackId ? getAcpAgentSpec(fallbackId)?.namesakePolicy : undefined
}

function skipRefusedVersionForAcp(options: AcpAdapterOptions): boolean {
  return namesakePolicyForAcp(options) === 'skip_refused_version'
    || options.agentSpec?.refusedVersionIsAnotherProgram === true
}

function excludeForAcpBinary(
  options: AcpAdapterOptions,
  opts: { local?: boolean } = {},
): ((candidate: string) => boolean) | undefined {
  const local = opts.local !== false
  switch (namesakePolicyForAcp(options)) {
    case 'skip_refused_version': return isBundledDshRuntimePath
    case 'exclude_antigravity_ide': return (c) => isAntigravityIdeLauncher(c, { local })
    case 'exclude_vscode_copilot': return (c) => isVsCodeCopilotShim(c, { local })
    default: return undefined
  }
}

function pickPathFromEnv(env?: Record<string, string>): string | undefined {
  if (!env) return undefined
  const direct = env['PATH'] ?? env['Path']
  if (direct && direct.trim()) return direct
  if (process.platform === 'win32') {
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === 'path' && v && v.trim()) return v
    }
  }
  return undefined
}

function resolveLocalSearchPath(options: AcpAdapterOptions, launchEnv?: Record<string, string>): string {
  return pickPathFromEnv(options.isolatedBotRuntime?.isolatedEnv)
    ?? pickPathFromEnv(options.launchEnvOverrides)
    ?? pickPathFromEnv(launchEnv)
    ?? pickPathFromEnv(options.agentSpec?.env)
    ?? process.env['PATH']
    ?? process.env['Path']
    ?? ''
}

function resolveLocalHomeForSearch(options: AcpAdapterOptions, launchEnv?: Record<string, string>): string | undefined {
  return options.isolatedBotRuntime?.homeDir?.trim()
    || options.launchEnvOverrides?.['HOME']?.trim()
    || launchEnv?.['HOME']?.trim()
    || options.agentSpec?.env?.['HOME']?.trim()
    || undefined
}

function resolveLocalAcpBinary(command: string, options: AcpAdapterOptions, launchEnv?: Record<string, string>): string | undefined {
  const effectiveHome = resolveLocalHomeForSearch(options, launchEnv)
  const searchEnv = options.isolatedBotRuntime
    ? options.isolatedBotRuntime.isolatedEnv
    : { ...process.env, ...(options.agentSpec?.env ?? {}), ...(launchEnv ?? {}), ...(options.launchEnvOverrides ?? {}) }
  const dirs = options.agentSpec && !options.remote
    ? [...(options.extraSearchDirs ?? []), ...extraSearchDirsForAcp(options.agentSpec, effectiveHome, { env: searchEnv })]
    : (options.extraSearchDirs ?? [])
  const searchPath = resolveLocalSearchPath(options, launchEnv)
  const exclude = excludeForAcpBinary(options)
  for (const cmd of candidateCommandsForAcp(command, options.agentSpec)) {
    const bin = findExecutable(cmd, searchPath, dirs, exclude)
    if (bin !== undefined) return bin
  }
  return undefined
}

async function resolveLocalAcpBinaryAsync(
  command: string,
  options: AcpAdapterOptions,
  launchEnv?: Record<string, string>,
): Promise<string | undefined> {
  if (!skipRefusedVersionForAcp(options)) {
    return resolveLocalAcpBinary(command, options, launchEnv)
  }
  const effectiveHome = resolveLocalHomeForSearch(options, launchEnv)
  const probeEnv = options.isolatedBotRuntime
    ? { ...options.isolatedBotRuntime.isolatedEnv }
    : { ...(options.agentSpec?.env ?? {}), ...(launchEnv ?? {}), ...(options.launchEnvOverrides ?? {}) }
  const searchEnv = options.isolatedBotRuntime ? probeEnv : { ...process.env, ...probeEnv }
  const dirs = options.agentSpec && !options.remote
    ? [...(options.extraSearchDirs ?? []), ...extraSearchDirsForAcp(options.agentSpec, effectiveHome, { env: searchEnv })]
    : (options.extraSearchDirs ?? [])
  const searchPath = resolveLocalSearchPath(options, launchEnv)
  const found = await findExecutablePastNamesakes({
    commands: candidateCommandsForAcp(command, options.agentSpec),
    ...(effectiveHome ? { homeDir: effectiveHome } : {}),
    searchPath,
    extraDirs: dirs,
    exclude: excludeForAcpBinary(options),
    skipRefusedVersion: true,
    versionArgs: options.agentSpec?.versionArgs,
    ...(Object.keys(probeEnv).length > 0 ? { env: probeEnv } : {}),
    ...(options.agentSpec?.stripEnv && options.agentSpec.stripEnv.length > 0 ? { stripEnv: options.agentSpec.stripEnv } : {}),
  })
  return found?.path
}

async function resolveRemoteAcpBinary(command: string, options: AcpAdapterOptions): Promise<string | undefined> {
  if (!options.remote) return undefined
  const exclude = excludeForAcpBinary(options, { local: false })
  const candidates = candidateCommandsForAcp(command, options.agentSpec)
  if (typeof options.remote.resolveExecutable === 'function') {
    const specId = options.agentSpec?.extendsId ?? options.dialectId ?? options.agentSpec?.id
    const policy = namesakePolicyForAcp(options)
    const isAntigravitySpec = policy === 'exclude_antigravity_ide'
    const isCopilotSpec = policy === 'exclude_vscode_copilot'
    const isRefusedNamesake = skipRefusedVersionForAcp(options)
    const rawEnv: Record<string, string> = options.isolatedBotRuntime
      ? { ...(options.agentSpec?.env ?? {}) }
      : { ...(options.agentSpec?.env ?? {}), ...(options.launchEnvOverrides ?? {}) }
    const probeEnv = Object.keys(rawEnv).length > 0
      ? sanitizeAcpSpawnEnv(rawEnv, {
          stripKeys: options.agentSpec?.stripEnv,
          launchEnvOverrides: options.isolatedBotRuntime ? undefined : options.launchEnvOverrides,
          dialectId: specId,
          scrubWindowsShell: options.agentSpec?.scrubWindowsShell,
        })
      : undefined
    const effectiveStripEnv = options.agentSpec?.stripEnv?.filter((k) =>
      options.isolatedBotRuntime || !(options.launchEnvOverrides && Object.prototype.hasOwnProperty.call(options.launchEnvOverrides, k)),
    )
    const bin = await options.remote.resolveExecutable({
      command,
      ...(candidates.length > 0 ? { commands: candidates } : {}),
      ...(options.extraSearchDirs && options.extraSearchDirs.length > 0 ? { extraDirs: options.extraSearchDirs } : {}),
      ...(options.agentSpec?.versionArgs && options.agentSpec.versionArgs.length > 0 ? { versionArgs: options.agentSpec.versionArgs } : {}),
      ...(isRefusedNamesake ? { refusedVersionIsAnotherProgram: true } : {}),
      ...(isAntigravitySpec ? { excludeAntigravityIde: true } : {}),
      ...(isCopilotSpec ? { excludeVsCodeCopilot: true } : {}),
      ...(probeEnv ? { env: probeEnv } : {}),
      ...(effectiveStripEnv && effectiveStripEnv.length > 0 ? { stripEnv: effectiveStripEnv } : {}),
    })
    return bin && (!exclude || !exclude(bin)) ? bin : undefined
  }
  for (const cmd of candidates) {
    const bin = await options.remote.which(cmd, options.extraSearchDirs ?? [])
    if (bin && (!exclude || !exclude(bin))) return bin
  }
  return undefined
}

class AcpHost {
  private proc: SupervisedProcess | undefined
  private ownershipHandle: OwnershipHandle | undefined
  private rpc: AcpJsonRpcPeer | undefined
  private starting: Promise<AcpJsonRpcPeer> | undefined
  private closeGeneration = 0
  private markActiveExplicitClose: (() => void) | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private catalogProbedAt = 0
  private catalogProbing: Promise<void> | undefined
  private catalogInputStamp: string | undefined
  private sessionProbedAt = 0
  private sessionProbing: Promise<void> | undefined
  private lastLocalBin: string | undefined
  private lastRemoteBin: string | undefined
  private detectedBinPath: string | undefined
  private detectedBinaryFingerprint: ExecutableFingerprint | undefined
  private spawnedBinPath: string | undefined
  private spawnedBinaryFingerprint: ExecutableFingerprint | undefined
  private lastProbeStatus: CliProbeStatus | undefined
  private useFallbackArgs = false
  private retireWhenIdle = false
  private retired = false
  private retiredClosed = false
  private initCapabilities: Record<string, unknown> | undefined
  private advertisedAuth: string[] = []
  private triedAuth = new Set<string>()
  private mcpHttpExplicitlyDisabled = false
  private steerSupported = false
  private steerMethodActive: string | undefined
  private baseAgentSpec: AcpAgentSpec | undefined
  private baseDialect: AcpDialectHooks | undefined
  private readonly diagnostics: CliDiagnosticsCollector
  private readonly capListeners = new Set<() => void>()
  private readonly onClosedCallbacks = new Set<() => void>()
  detectedVersion: string | undefined
  rawDetectedVersion: string | undefined
  serverVersion: string | undefined
  openingCount = 0
  activeOpsCount = 0
  lastActivityAt = Date.now()
  readonly sessions = new Set<AcpSession>()
  readonly historyCaptures = new Map<string, HistoryCapture>()
  readonly historyCache = new Map<string, CachedHistoryCapture>()
  private historyLoadChain: Promise<void> = Promise.resolve()
  readonly sideAskCaptures = new Map<string, SideAskCapture>()
  readonly forkReplayCaptures = new Map<string, AcpForkReplayCapture>()
  readonly commandProbeCaptures = new Map<string, { commands?: SlashCommandDecl[]; resolve?: () => void }>()
  readonly earlySessionCommands = new Map<string, SlashCommandDecl[]>()
  readonly earlySessionModes = new Map<string, string>()
  cachedCommands: SlashCommandDecl[] = []
  cachedModes: AgentModeDecl[] = []
  listed: Listed = { models: [], rawModels: [], config: [] }
  private hasPerModelEfforts = false
  forkAdvertised: boolean | undefined
  rewindAdvertised = false
  rewindCursorsSeen = false
  loadAdvertised = false
  resumeAdvertised = false
  listAdvertised = false
  deleteAdvertised = false
  closeAdvertised = false
  imageAdvertised: boolean | undefined
  mcpHttpAdvertised: boolean | undefined
  probedNativeTools: string[] = []
  private readonly spec: LaunchSpec
  private readonly initOpts: AcpAdapterOptions
  private readonly opts: AcpAdapterOptions

  constructor(spec: LaunchSpec, opts: AcpAdapterOptions = {}, diagnostics?: CliDiagnosticsCollector) {
    this.spec = spec
    this.initOpts = { ...opts }
    this.opts = { ...opts }
    this.baseAgentSpec = opts.agentSpec
    this.baseDialect = opts.dialect ?? opts.agentSpec?.dialect
    this.diagnostics = diagnostics ?? new CliDiagnosticsCollector()
  }

  cloneFreshHost(): AcpHost {
    return new AcpHost(this.spec, this.initOpts, this.diagnostics)
  }

  recordDiagnostic(
    code: string,
    level: CliDiagnostic['level'],
    message: string,
    detail?: CliDiagnostic['detail'],
  ): void {
    this.diagnostics.record(code, level, message, detail)
  }

  clearDiagnostic(code: string): void {
    this.diagnostics.delete(code)
  }

  recordOtherStdoutLine(line: string, truncated?: boolean): void {
    const trimmedLen = line.trim().length
    if (truncated) {
      this.recordDiagnostic(
        'acp_oversized_frame',
        'warn',
        `${this.displayName()} emitted an oversized stdout frame; frame was dropped safely.`,
        { lineChars: line.length, truncated: true },
      )
    } else if (trimmedLen > 0) {
      this.recordDiagnostic(
        'acp_non_json_stdout',
        'info',
        `${this.displayName()} emitted non-JSON output on stdout`,
        { lineChars: trimmedLen, truncated: false },
      )
    }
  }

  get supportsSessionRewind(): boolean {
    return this.rewindAdvertised || this.rewindCursorsSeen
  }

  launchMode(): PermissionTier | undefined {
    return this.opts.launchMode
  }

  setLastProbeStatus(status: CliProbeStatus | undefined): void {
    this.lastProbeStatus = status
    if (status === 'ok') {
      this.clearDiagnostic('acp_probe_failed')
    } else if (status && status !== 'missing' && status !== 'unprobed') {
      this.recordDiagnostic(
        'acp_probe_failed',
        'warn',
        `${this.displayName()} version probe returned status "${status}".`,
        { probeStatus: status },
      )
    }
  }

  markSteerUnsupported(method?: string, reason?: string): void {
    const wasSupported = this.steerSupported
    this.steerSupported = false
    this.steerMethodActive = undefined
    this.recordDiagnostic(
      'acp_steer_unsupported',
      'warn',
      `${this.displayName()} rejected ${method ?? 'steer'} with -32601; live steering disabled.`,
      {
        ...(method ? { method } : {}),
        ...(reason ? { reason: reason.slice(0, 160) } : {}),
      },
    )
    if (wasSupported) {
      this.notifyCapabilitiesChanged()
    }
  }

  isBotHost(): boolean {
    return this.opts.isolatedBotRuntime !== undefined
  }

  isRetiringWhenIdle(): boolean {
    return this.retireWhenIdle
  }

  markRetireWhenIdle(onClosed?: () => void): void {
    this.retired = true
    this.retireWhenIdle = true
    if (onClosed) this.onClosedCallbacks.add(onClosed)
    if (!this.hasActiveWork()) {
      this.retireWhenIdle = false
      void this.close()
    }
  }

  private fireClosedCallbacks(): void {
    if (this.onClosedCallbacks.size === 0) return
    const cbs = [...this.onClosedCallbacks]
    this.onClosedCallbacks.clear()
    for (const cb of cbs) {
      try { cb() } catch { /* ignore */ }
    }
  }

  onCapabilitiesChanged(cb: () => void): () => void {
    this.capListeners.add(cb)
    return () => { this.capListeners.delete(cb) }
  }

  notifyCapabilitiesChanged(): void {
    for (const cb of [...this.capListeners]) {
      try { cb() } catch { /* listener errors must not disrupt ACP lifecycle */ }
    }
  }

  recordObservedNativeTool(s: AcpSession, rawName: string | undefined): void {
    if (!rawName || !rawName.trim()) return
    const filtered = extractNonMcpNativeTools([rawName])
    if (filtered.length === 0) return
    let addedToHost = false
    for (const tn of filtered) {
      s.observedNativeTools.add(tn)
      if (!this.probedNativeTools.includes(tn)) {
        this.probedNativeTools = [...this.probedNativeTools, tn].slice(0, 256)
        addedToHost = true
      }
    }
    if (addedToHost) {
      this.notifyCapabilitiesChanged()
    }
  }

  currentAgentSpec(): AcpAgentSpec | undefined {
    return this.opts.agentSpec
  }

  displayName(): string {
    return this.opts.agentSpec?.name ?? (this.isAntigravity() ? 'Antigravity' : 'ACP')
  }

  currentDialect(): AcpDialectHooks | undefined {
    return this.opts.dialect
  }

  effectiveVersion(): string | undefined {
    return this.serverVersion ?? this.detectedVersion
  }

  displayVersion(): string | undefined {
    return sanitizeEngineVersion(this.serverVersion ?? this.detectedVersion ?? this.rawDetectedVersion)
  }

  compatibility(): CliCompatibilityInfo {
    const activeSpec = this.opts.agentSpec ?? this.baseAgentSpec
    const agentId = this.effectiveDialectId() ?? activeSpec?.id ?? 'acp'
    const binCmd = this.spawnedBinPath ?? this.detectedBinPath ?? this.lastLocalBin ?? this.lastRemoteBin ?? activeSpec?.command
    const info = evaluateCliVersionCompat(this.effectiveVersion(), {
      agentId,
      agentName: this.displayName(),
      ...(binCmd ? { command: binCmd } : {}),
      ...(activeSpec?.parseVersion ? { customParser: activeSpec.parseVersion } : {}),
      minimumVersions: activeSpec?.minimumVersions,
      outdatedBelow: activeSpec?.outdatedBelow,
      ignoreMinimumVersion: activeSpec?.ignoreMinimumVersion,
      installHint: activeSpec?.installHint,
    })
    return {
      ...info,
      ...(this.lastProbeStatus ? { probeStatus: this.lastProbeStatus } : {}),
    }
  }

  isSteerSupported(): boolean {
    return this.steerSupported
  }

  activeSteerMethod(): string | undefined {
    return this.steerMethodActive
  }

  supportsPromptImages(): boolean {
    const override = this.opts.agentSpec?.capabilityOverrides?.imagePrompts
    if (override !== undefined) return override
    if (this.opts.dialect?.dropsPromptImages === true) return false
    return this.imageAdvertised === true
  }

  allowsHttpMcp(): boolean {
    if (this.opts.dialect?.botToolsOff === true) return false
    if (this.mcpHttpAdvertised === true) return true
    if (this.mcpHttpExplicitlyDisabled) return false
    return this.opts.dialect?.supportsHttpMcpWhenUnadvertised === true
  }

  buildSessionMeta(prompt: string | undefined, isNewSession: boolean): Record<string, unknown> | undefined {
    const clean = prompt?.trim()
    if (!clean) return undefined
    if (this.opts.dialect?.systemPromptMeta) {
      return this.opts.dialect.systemPromptMeta(clean, isNewSession, this.initCapabilities)
    }
    return isNewSession ? { systemPrompt: clean } : undefined
  }

  inheritDetectedVersionFrom(parent: AcpHost): void {
    const srcBinPath = parent.spawnedBinPath ?? parent.detectedBinPath
    const srcFp = parent.spawnedBinaryFingerprint ?? parent.detectedBinaryFingerprint
    if (srcBinPath) {
      this.detectedBinPath = srcBinPath
      this.lastLocalBin = srcBinPath
    }
    if (srcFp) {
      this.detectedBinaryFingerprint = srcFp
    }
    this.useFallbackArgs = parent.useFallbackArgs
    const ver = parent.serverVersion ?? parent.detectedVersion
    if (!ver) return
    this.detectedVersion = parent.detectedVersion ?? ver
    this.rawDetectedVersion = parent.rawDetectedVersion ?? ver
    this.recomputeVersionedSpec()
  }

  recordDetectedBinary(binPath: string, fingerprint: ExecutableFingerprint | undefined): void {
    this.lastLocalBin = binPath
    this.detectedBinPath = binPath
    if (fingerprint) this.detectedBinaryFingerprint = fingerprint
  }

  isForkAllowed(): boolean {
    const override = this.opts.agentSpec?.capabilityOverrides?.fork
    if (override === 'none') return false
    if (override === 'native') return true
    return this.forkAdvertised === true
  }

  private recomputeVersionedSpec(): void {
    const effectiveVersion = this.effectiveVersion()
    if (this.baseAgentSpec?.versionRules && this.baseAgentSpec.versionRules.length > 0 && effectiveVersion) {
      const resolved = resolveVersionedAcpSpec(this.baseAgentSpec, effectiveVersion)
      this.opts.agentSpec = resolved
      this.opts.dialect = resolved.dialect ?? this.baseDialect
    } else if (this.baseAgentSpec) {
      this.opts.agentSpec = this.baseAgentSpec
      this.opts.dialect = this.baseDialect
    }
  }

  private capabilityFingerprint(): string {
    return JSON.stringify([
      this.forkAdvertised,
      this.loadAdvertised,
      this.resumeAdvertised,
      this.listAdvertised,
      this.imageAdvertised,
      this.mcpHttpAdvertised,
      this.mcpHttpExplicitlyDisabled,
      this.steerSupported,
      this.steerMethodActive ?? null,
      this.probedNativeTools,
      this.detectedVersion ?? null,
      this.serverVersion ?? null,
      this.opts.agentSpec?.capabilityOverrides ?? null,
      this.opts.agentSpec?.loginHint ?? null,
      this.opts.agentSpec?.loginCommand ?? null,
      this.opts.agentSpec?.resumeCommand ?? null,
      this.opts.dialect?.compactCommand ?? null,
    ])
  }

  /** Re-evaluate `agentSpec.versionRules` whenever CLI `--version` or ACP `initialize.agentInfo.version` becomes known. */
  applyDetectedVersion(
    version: string | undefined,
    opts: { source?: 'detect' | 'server'; rawVersion?: string | undefined; notify?: boolean } = {},
  ): boolean {
    const clean = sanitizeEngineVersion(version)
    if (!clean) return false
    const before = this.capabilityFingerprint()
    const agentId = this.effectiveDialectId() ?? this.baseAgentSpec?.id ?? 'acp'
    const canonical = parseAgentCliVersion(agentId, clean, {
      ...(this.baseAgentSpec?.parseVersion ? { customParser: this.baseAgentSpec.parseVersion } : {}),
    }) ?? clean
    if (opts.source === 'server') {
      this.serverVersion = canonical
    } else {
      this.detectedVersion = canonical
      this.rawDetectedVersion = sanitizeEngineVersion(opts.rawVersion ?? version) ?? canonical
    }
    this.recomputeVersionedSpec()
    const changed = this.capabilityFingerprint() !== before
    if (changed && opts.notify !== false) {
      this.notifyCapabilitiesChanged()
    }
    return changed
  }

  /** Clear cached host capabilities/models/versions after an in-place binary upgrade on disk. */
  invalidateForBinaryUpgrade(opts: { resetDetectedVersion?: boolean } = {}): void {
    const before = this.capabilityFingerprint()
    this.listed = { models: [], rawModels: [], config: [] }
    this.hasPerModelEfforts = false
    this.catalogProbedAt = 0
    this.catalogInputStamp = undefined
    this.sessionProbedAt = 0
    this.cachedCommands = []
    this.cachedModes = []
    this.forkAdvertised = undefined
    this.rewindAdvertised = false
    this.rewindCursorsSeen = false
    this.loadAdvertised = false
    this.resumeAdvertised = false
    this.listAdvertised = false
    this.deleteAdvertised = false
    this.closeAdvertised = false
    this.imageAdvertised = undefined
    this.mcpHttpAdvertised = undefined
    this.mcpHttpExplicitlyDisabled = false
    this.steerSupported = false
    this.steerMethodActive = undefined
    this.useFallbackArgs = false
    this.clearDiagnostic('acp_fallback_args')
    this.initCapabilities = undefined
    this.probedNativeTools = []
    this.serverVersion = undefined
    this.spawnedBinPath = undefined
    this.spawnedBinaryFingerprint = undefined
    this.detectedBinPath = undefined
    this.detectedBinaryFingerprint = undefined
    if (opts.resetDetectedVersion !== false) {
      this.detectedVersion = undefined
      this.rawDetectedVersion = undefined
    }
    this.recomputeVersionedSpec()
    if (this.capabilityFingerprint() !== before) {
      this.notifyCapabilitiesChanged()
    }
  }

  reloadBaseSpec(): void {
    const reloaded = this.opts.reloadAgentSpec?.()
    if (!reloaded) return
    const before = this.capabilityFingerprint()
    this.baseAgentSpec = reloaded
    this.baseDialect = reloaded.dialect ?? this.baseDialect
    this.initOpts.agentSpec = reloaded
    if (reloaded.dialect) this.initOpts.dialect = reloaded.dialect
    this.recomputeVersionedSpec()
    if (this.capabilityFingerprint() !== before) {
      this.notifyCapabilitiesChanged()
    }
  }

  /** Pure non-mutating check whether the local executable changed since `detect()` or `start()`. */
  async isBinaryUpgraded(opts: { bypassStatCache?: boolean; candidateBinPath?: string } = {}): Promise<boolean> {
    if (this.opts.remote) return false
    const knownFp = this.spawnedBinaryFingerprint ?? this.detectedBinaryFingerprint
    const knownPath = this.spawnedBinPath ?? this.detectedBinPath ?? this.lastLocalBin
    if (!knownFp) return false
    const livePath = opts.candidateBinPath ?? knownPath
    if (!livePath) return false
    if (knownPath && livePath !== knownPath) return true
    const current = await statExecutableFingerprint(livePath, { bypassCache: opts.bypassStatCache === true })
    if (!current || current.stamp !== knownFp.stamp) return true
    if (current.dynamicShim) {
      const prevVer = this.effectiveVersion()
      if (prevVer) {
        const launchSpec = this.effectiveLaunchSpec()
        const activeSpec = this.opts.agentSpec ?? this.baseAgentSpec
        const probed = await probeCliVersion({
          agentId: this.effectiveDialectId() ?? activeSpec?.id ?? 'acp',
          executable: livePath,
          ...(activeSpec?.versionArgs ? { versionArgs: activeSpec.versionArgs } : {}),
          ...(activeSpec?.stripEnv && activeSpec.stripEnv.length > 0 ? { stripEnv: activeSpec.stripEnv } : {}),
          ...(activeSpec?.scrubWindowsShell ? { scrubWindowsShell: true } : {}),
          ...(activeSpec?.parseVersion ? { customParser: activeSpec.parseVersion } : {}),
          ...(launchSpec.env ? { env: launchSpec.env } : {}),
          timeoutMs: 4_000,
          bypassCache: opts.bypassStatCache === true,
        }).catch(() => undefined)
        const nextVer = probed?.ok ? (probed.parsedVersion ?? probed.rawVersion) : undefined
        if (nextVer && nextVer !== prevVer) return true
      }
    }
    return false
  }

  /**
   * Check whether the local executable on disk has changed since this host detected or spawned.
   * NEVER mutates or invalidates capabilities while `this.hasActiveWork()` is true — callers that
   * need a fresh host while sessions are open should use `rotateHostIfBinaryUpgraded()`.
   */
  async checkBinaryFreshness(opts: { bypassStatCache?: boolean; candidateBinPath?: string } = {}): Promise<boolean> {
    const upgraded = await this.isBinaryUpgraded(opts)
    if (!upgraded) return false
    if (this.hasActiveWork()) {
      this.retireWhenIdle = true
      return true
    }
    this.invalidateForBinaryUpgrade({ resetDetectedVersion: true })
    if (this.proc) {
      await this.close().catch(() => undefined)
    }
    return true
  }

  async resolveLocalBinaryForRefresh(): Promise<string | undefined> {
    const launchSpec = this.effectiveLaunchSpec()
    const bin = await resolveLocalAcpBinaryAsync(launchSpec.command, this.opts, launchSpec.env)
    this.lastLocalBin = bin
    return bin
  }

  async probeLocalVersionFresh(bin: string): Promise<{
    rawVersion?: string | undefined
    parsedVersion?: string | undefined
    fingerprint?: ExecutableFingerprint | undefined
    status?: CliProbeStatus | undefined
  } | undefined> {
    const launchSpec = this.effectiveLaunchSpec()
    const activeSpec = this.opts.agentSpec ?? this.baseAgentSpec
    if (launchSpec.command === process.execPath) {
      const fp = await statExecutableFingerprint(bin, { bypassCache: true })
      return fp ? { fingerprint: fp, status: 'unprobed' } : undefined
    }
    const sanitizedOverride = launchSpec.env
      ? sanitizeAcpSpawnEnv(launchSpec.env, {
          stripKeys: activeSpec?.stripEnv,
          launchEnvOverrides: this.opts.launchEnvOverrides,
          dialectId: this.effectiveDialectId(),
          scrubWindowsShell: activeSpec?.scrubWindowsShell,
        })
      : undefined
    const probed = await probeCliVersion({
      agentId: this.effectiveDialectId() ?? activeSpec?.id ?? 'acp',
      executable: bin,
      ...(activeSpec?.versionArgs ? { versionArgs: activeSpec.versionArgs } : {}),
      ...(sanitizedOverride && Object.keys(sanitizedOverride).length > 0 ? { env: sanitizedOverride } : {}),
      ...(activeSpec?.stripEnv && activeSpec.stripEnv.length > 0 ? { stripEnv: activeSpec.stripEnv } : {}),
      ...(activeSpec?.scrubWindowsShell ? { scrubWindowsShell: true } : {}),
      ...(activeSpec?.parseVersion ? { customParser: activeSpec.parseVersion } : {}),
      bypassCache: true,
      timeoutMs: 6_000,
    })
    this.setLastProbeStatus(probed.status)
    if (!probed.ok) {
      const fp = probed.fingerprint ?? (await statExecutableFingerprint(bin, { bypassCache: true }))
      return fp ? { fingerprint: fp, status: probed.status } : { status: probed.status }
    }
    return {
      rawVersion: probed.rawVersion,
      parsedVersion: probed.parsedVersion,
      fingerprint: probed.fingerprint,
      status: probed.status,
    }
  }

  async probeRemoteVersionFresh(): Promise<{ nextVer?: string | undefined; rawVer?: string | undefined; status?: CliProbeStatus | undefined } | undefined> {
    if (!this.opts.remote) return undefined
    const launchSpec = this.effectiveLaunchSpec()
    const activeSpec = this.opts.agentSpec ?? this.baseAgentSpec
    const bin = await resolveRemoteAcpBinary(launchSpec.command, this.opts)
    this.lastRemoteBin = bin
    if (!bin) return undefined
    const probed = await probeRemoteCliVersion({
      remote: this.opts.remote,
      agentId: this.effectiveDialectId() ?? activeSpec?.id ?? 'acp',
      executable: bin,
      ...(activeSpec?.versionArgs ? { versionArgs: activeSpec.versionArgs } : {}),
      env: this.buildSpawnEnv(launchSpec),
      timeoutMs: 10_000,
      ...(activeSpec?.parseVersion ? { customParser: activeSpec.parseVersion } : {}),
    })
    this.setLastProbeStatus(probed.status)
    if (!probed.ok) {
      return { status: probed.status }
    }
    const ver = probed.parsedVersion ?? probed.rawVersion
    return { nextVer: ver, rawVer: ver, status: 'ok' }
  }

  /** Force-refresh binary fingerprint + CLI version probe (safe when called directly on an idle host). */
  async refreshVersion(): Promise<void> {
    if (this.opts.remote) {
      this.opts.remote.invalidateWhichCache?.()
      const probed = await this.probeRemoteVersionFresh()
      if (!probed?.nextVer) return
      const prevVer = this.effectiveVersion()
      if (prevVer && probed.nextVer !== prevVer) {
        if (this.hasActiveWork()) {
          this.retireWhenIdle = true
          return
        }
        this.invalidateForBinaryUpgrade({ resetDetectedVersion: true })
        if (this.proc) await this.close().catch(() => undefined)
      }
      this.applyDetectedVersion(probed.nextVer, { source: 'detect', rawVersion: probed.rawVer })
      return
    }

    const bin = await this.resolveLocalBinaryForRefresh()
    if (!bin) return
    const upgraded = await this.checkBinaryFreshness({ bypassStatCache: true, candidateBinPath: bin })
    if (upgraded && this.hasActiveWork()) return
    const probed = await this.probeLocalVersionFresh(bin)
    if (!probed) return
    const nextCanonical = probed.parsedVersion ?? probed.rawVersion
    if (!upgraded && nextCanonical && this.effectiveVersion() && nextCanonical !== this.effectiveVersion()) {
      if (this.hasActiveWork()) {
        this.retireWhenIdle = true
        return
      }
      this.invalidateForBinaryUpgrade({ resetDetectedVersion: true })
      if (this.proc) await this.close().catch(() => undefined)
    }
    this.recordDetectedBinary(bin, probed.fingerprint)
    if (nextCanonical) {
      this.applyDetectedVersion(nextCanonical, { source: 'detect', rawVersion: probed.rawVersion })
    }
  }

  /** Extract standard & snake_case ACP capabilities + agentInfo.version from an `initialize` reply and emit change notifications. */
  applyInitializeCapabilities(
    init: Record<string, unknown> | undefined,
    opts?: { preserveRuntimeProbes?: boolean },
  ): Record<string, unknown> | undefined {
    const before = this.capabilityFingerprint()
    const caps = isRec(init?.['agentCapabilities'])
      ? init!['agentCapabilities']
      : isRec(init?.['agent_capabilities'])
        ? init!['agent_capabilities']
        : undefined
    const sessionCaps = isRec(caps?.['sessionCapabilities'])
      ? caps!['sessionCapabilities']
      : isRec(caps?.['session_capabilities'])
        ? caps!['session_capabilities']
        : undefined
    const promptCaps = isRec(caps?.['promptCapabilities'])
      ? caps!['promptCapabilities']
      : isRec(caps?.['prompt_capabilities'])
        ? caps!['prompt_capabilities']
        : undefined
    const mcpCaps = isRec(caps?.['mcpCapabilities'])
      ? caps!['mcpCapabilities']
      : isRec(caps?.['mcp_capabilities'])
        ? caps!['mcp_capabilities']
        : undefined
    const agentInfo = isRec(init?.['agentInfo'])
      ? init!['agentInfo']
      : isRec(init?.['agent_info'])
        ? init!['agent_info']
        : undefined
    const serverVer = typeof agentInfo?.['version'] === 'string' && agentInfo['version'].trim()
      ? agentInfo['version'].trim()
      : undefined

    const initMeta = isRec(init?.['_meta']) ? init!['_meta'] : undefined
    const metaCaps = isRec(caps?.['_meta']) ? caps!['_meta'] : undefined
    const initAgyMeta = isRec(initMeta?.['antigravity']) ? initMeta!['antigravity'] : undefined
    const capsAgyMeta = isRec(metaCaps?.['antigravity']) ? metaCaps!['antigravity'] : undefined
    const mergedAgyMeta = initAgyMeta || capsAgyMeta
      ? {
          ...(initAgyMeta ?? {}),
          ...(capsAgyMeta ?? {}),
          ...(isRec(initAgyMeta?.['systemPrompt']) && isRec(capsAgyMeta?.['systemPrompt'])
            ? { systemPrompt: { ...initAgyMeta!['systemPrompt'], ...capsAgyMeta!['systemPrompt'] } }
            : {}),
        }
      : undefined
    const mergedMeta = initMeta || metaCaps
      ? {
          ...(initMeta ?? {}),
          ...(metaCaps ?? {}),
          ...(mergedAgyMeta ? { antigravity: mergedAgyMeta } : {}),
        }
      : undefined
    this.initCapabilities = caps || mergedMeta
      ? { ...(caps ?? {}), ...(mergedMeta ? { _meta: mergedMeta } : {}) }
      : undefined
    this.forkAdvertised = sessionCaps?.['fork'] !== undefined && sessionCaps['fork'] !== false
    this.rewindAdvertised = sessionCaps?.['rewind'] !== undefined && sessionCaps['rewind'] !== false
    this.loadAdvertised = caps?.['loadSession'] === true
      || caps?.['load_session'] === true
      || (sessionCaps?.['load'] !== undefined && sessionCaps['load'] !== false)
    this.resumeAdvertised = sessionCaps?.['resume'] !== undefined && sessionCaps['resume'] !== false
    this.listAdvertised = sessionCaps?.['list'] !== undefined && sessionCaps['list'] !== false
    this.deleteAdvertised = sessionCaps?.['delete'] !== undefined && sessionCaps['delete'] !== false
    this.closeAdvertised = sessionCaps?.['close'] !== undefined && sessionCaps['close'] !== false
    this.imageAdvertised = promptCaps?.['image'] === true
    this.mcpHttpAdvertised = mcpCaps?.['http'] === true
    this.mcpHttpExplicitlyDisabled = mcpCaps?.['http'] === false

    // Detect live steering capability advertised in `initialize._meta` (or `agentCapabilities._meta`)
    if (!opts?.preserveRuntimeProbes) {
      this.steerSupported = false
      this.steerMethodActive = undefined
    }
    const steeringMeta = isRec(initMeta?.['steering'])
      ? initMeta!['steering']
      : isRec(metaCaps?.['steering'])
        ? metaCaps!['steering']
        : undefined
    const minimaxExt = isRec(initMeta?.['minimax-code/extensions'])
      ? initMeta!['minimax-code/extensions']
      : isRec(metaCaps?.['minimax-code/extensions'])
        ? metaCaps!['minimax-code/extensions']
        : undefined
    const minimaxMethods = Array.isArray(minimaxExt?.['methods'])
      ? minimaxExt!['methods'].filter((m): m is string => typeof m === 'string')
      : []
    if (steeringMeta?.['supported'] === true) {
      this.steerSupported = true
      this.steerMethodActive = typeof steeringMeta['method'] === 'string' && steeringMeta['method'].trim()
        ? steeringMeta['method'].trim()
        : (this.opts.dialect?.steerMethod ?? '_session/steering')
    } else if (minimaxMethods.includes('mcode/session/steer')) {
      this.steerSupported = true
      this.steerMethodActive = 'mcode/session/steer'
    }

    const rawToolSources = [
      caps?.['tools'],
      caps?.['nativeTools'],
      caps?.['native_tools'],
      metaCaps?.['tools'],
      metaCaps?.['nativeTools'],
      init?.['tools'],
    ]
    const rawToolNames: string[] = []
    for (const src of rawToolSources) {
      if (!Array.isArray(src)) continue
      for (const item of src) {
        if (typeof item === 'string' && item.trim()) rawToolNames.push(item.trim())
        else if (isRec(item) && typeof item['name'] === 'string' && item['name'].trim()) rawToolNames.push(item['name'].trim())
      }
    }
    if (rawToolNames.length > 0) {
      this.probedNativeTools = extractNonMcpNativeTools([...this.probedNativeTools, ...rawToolNames])
    }

    if (serverVer) {
      this.applyDetectedVersion(serverVer, { source: 'server', notify: false })
    }
    if (this.capabilityFingerprint() !== before) {
      this.notifyCapabilitiesChanged()
    }
    return sessionCaps
  }

  private effectiveLaunchSpec(): LaunchSpec {
    const activeSpec = this.opts.agentSpec
    if (!activeSpec || activeSpec === this.baseAgentSpec) {
      return this.spec
    }
    const mergedEnv: Record<string, string> = { ...(activeSpec.env ?? {}), ...(this.opts.launchEnvOverrides ?? {}) }
    if (activeSpec.env?.['OPENCODE_CONFIG_CONTENT'] && this.opts.launchEnvOverrides?.['OPENCODE_CONFIG_CONTENT']) {
      mergedEnv['OPENCODE_CONFIG_CONTENT'] = mergeOpenCodeConfigContent(
        this.opts.launchEnvOverrides['OPENCODE_CONFIG_CONTENT'],
        activeSpec.env['OPENCODE_CONFIG_CONTENT'],
      )
    }
    const resolvedArgs = activeSpec.args({
      ...(this.opts.launchMode ? { mode: this.opts.launchMode } : {}),
      ...(this.opts.remote ? { remote: true } : {}),
      env: mergedEnv,
    })
    const command = this.opts.launchCommandOverride
      ?? (this.spec.command !== this.baseAgentSpec?.command ? this.spec.command : activeSpec.command)
    const args = command === process.execPath
      && this.spec.args?.[0]
      && !this.spec.args[0].startsWith('-')
      && resolvedArgs[0] !== this.spec.args[0]
      ? [this.spec.args[0], ...resolvedArgs]
      : resolvedArgs
    return { command, args, env: mergedEnv }
  }

  private buildSpawnEnv(launchSpec: LaunchSpec): Record<string, string> {
    const botRt = this.opts.isolatedBotRuntime
    const activeSpec = this.opts.agentSpec ?? this.baseAgentSpec
    const stripKeys = activeSpec?.stripEnv
    const applyStripAndNormalize = (base: Record<string, string>): Record<string, string> =>
      sanitizeAcpSpawnEnv(base, {
        stripKeys,
        launchEnvOverrides: this.opts.launchEnvOverrides,
        dialectId: this.effectiveDialectId(),
        scrubWindowsShell: activeSpec?.scrubWindowsShell,
      })

    if (botRt) {
      return applyStripAndNormalize(botRt.isolatedEnv)
    }

    const rawOverrides: Record<string, string> = { ...(launchSpec.env ?? {}) }
    const specOpenCodeCfg = rawOverrides['OPENCODE_CONFIG_CONTENT']
    if (
      !this.opts.remote
      && specOpenCodeCfg !== undefined
      && !this.opts.launchEnvOverrides?.['OPENCODE_CONFIG_CONTENT']
      && process.env['OPENCODE_CONFIG_CONTENT']
    ) {
      rawOverrides['OPENCODE_CONFIG_CONTENT'] = mergeOpenCodeConfigContent(
        process.env['OPENCODE_CONFIG_CONTENT'],
        specOpenCodeCfg,
      )
    }

    if (this.opts.remote) {
      return applyStripAndNormalize(rawOverrides)
    }
    return applyStripAndNormalize(cleanEnv(process.env, rawOverrides))
  }

  private buildAntigravityBotArgs(launchSpec: LaunchSpec, botRt: ResolvedBotRuntime): string[] {
    const raw = [...(launchSpec.args ?? [])]
    const leadingScript = raw.length > 0 && raw[0] !== 'acp' && !raw[0]!.startsWith('-') ? raw.shift() : undefined
    const cleaned: string[] = []
    let sawAcp = false
    for (let i = 0; i < raw.length; i++) {
      const a = raw[i]!
      const lower = a.toLowerCase()
      if (lower === '--app-data-dir' || lower === '--app_data_dir') {
        if (i + 1 < raw.length) i++
        continue
      }
      if (
        lower.startsWith('--app-data-dir=')
        || lower.startsWith('--app_data_dir=')
        || lower.startsWith('--include-default-customizations=')
        || lower.startsWith('--include_default_customizations=')
        || lower.startsWith('--dangerously-skip-permissions=')
        || lower.startsWith('--dangerously_skip_permissions=')
        || lower.startsWith('--disable-telemetry=')
        || lower.startsWith('--disable_telemetry=')
      ) {
        continue
      }
      if (lower === '--include-default-customizations' || lower === '--include_default_customizations') {
        const next = raw[i + 1]
        if (next !== undefined && !next.startsWith('-') && next !== 'acp') i++
        continue
      }
      if (
        lower === '--dangerously-skip-permissions'
        || lower === '--dangerously_skip_permissions'
        || lower === '--disable-telemetry'
        || lower === '--disable_telemetry'
      ) {
        const next = raw[i + 1]
        if (next !== undefined && /^(?:true|false|1|0|yes|no)$/i.test(next)) i++
        continue
      }
      if (a === 'acp') sawAcp = true
      cleaned.push(a)
    }
    const base = [
      ...(sawAcp ? [] : ['acp']),
      ...cleaned,
      '--app-data-dir',
      botRt.acpAppDataDir ?? `aa-bot-${botRt.botId}`,
      '--include-default-customizations=false',
      '--disable-telemetry',
    ]
    return leadingScript ? [leadingScript, ...base] : base
  }

  private buildFallbackArgs(launchSpec: LaunchSpec, env: Record<string, string>): string[] | undefined {
    const activeSpec = this.opts.agentSpec ?? this.baseAgentSpec
    if (!activeSpec?.fallbackArgs) return undefined
    const rawFallback = [...activeSpec.fallbackArgs({
      ...(this.opts.launchMode ? { mode: this.opts.launchMode } : {}),
      ...(this.opts.remote ? { remote: true } : {}),
      env,
    })]
    // When full access requires a CLI launch flag (`fullAtLaunch: true`) and a versionRule/profile supplied
    // static `fallbackArgs`, preserve the launch-time full-mode flag delta (e.g. `--yolo`) if not already present.
    if (this.opts.launchMode === 'full' && activeSpec.dialect?.permissionModes?.fullAtLaunch === true) {
      const writeArgs = activeSpec.args({ mode: 'write', ...(this.opts.remote ? { remote: true } : {}), env })
      const fullArgs = activeSpec.args({ mode: 'full', ...(this.opts.remote ? { remote: true } : {}), env })
      const writeSet = new Set(writeArgs)
      const fullDelta = fullArgs.filter((a) => !writeSet.has(a))
      for (const flag of fullDelta) {
        if (!rawFallback.includes(flag)) rawFallback.push(flag)
      }
    }
    if (
      launchSpec.command === process.execPath
      && launchSpec.args?.[0]
      && !launchSpec.args[0].startsWith('-')
      && rawFallback[0] !== launchSpec.args[0]
    ) {
      return [launchSpec.args[0], ...rawFallback]
    }
    return rawFallback
  }

  private resolveAttemptBaseArgs(launchSpec: LaunchSpec, env: Record<string, string>, useFallback = this.useFallbackArgs): string[] {
    const botRt = this.opts.isolatedBotRuntime
    if (useFallback) {
      const rawFallback = this.buildFallbackArgs(launchSpec, env)
      if (rawFallback) {
        return botRt && this.isAntigravity()
          ? this.buildAntigravityBotArgs({ ...launchSpec, args: rawFallback }, botRt)
          : rawFallback
      }
    }
    return botRt && this.isAntigravity()
      ? this.buildAntigravityBotArgs(launchSpec, botRt)
      : [...(launchSpec.args ?? [])]
  }

  private latchFallbackArgs(args: readonly string[], errText?: string): void {
    this.useFallbackArgs = true
    const rejectedFlag = errText ? extractRejectedCliFlag(errText) : undefined
    this.recordDiagnostic(
      'acp_fallback_args',
      'warn',
      `${this.displayName()} rejected primary launch flags; latched fallback args (${args.join(' ')})`,
      {
        ...(rejectedFlag ? { rejectedFlag } : {}),
        fallbackArgs: [...args],
      },
    )
  }

  peer(): AcpJsonRpcPeer {
    if (this.rpc === undefined || this.rpc.closed) throw new Error('ACP agent is not running')
    return this.rpc
  }

  isPeerAlive(): boolean {
    return this.rpc !== undefined && !this.rpc.closed
  }

  currentProc(): SupervisedProcess | undefined {
    return this.proc
  }

  hasActiveWork(): boolean {
    return this.sessions.size > 0
      || this.openingCount > 0
      || this.activeOpsCount > 0
      || this.historyCaptures.size > 0
      || this.sideAskCaptures.size > 0
      || this.forkReplayCaptures.size > 0
      || this.commandProbeCaptures.size > 0
  }

  touchActivity(): void {
    this.lastActivityAt = Date.now()
  }

  botKind(): ResolvedBotRuntime['botKind'] | undefined {
    return this.opts.isolatedBotRuntime?.botKind
  }

  sessionIdleReclaimMs(): number {
    return resolveAcpIdleReclaimTimeouts(this.opts).sessionIdleMs
  }

  cancelIdleReclaim(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  scheduleIdleReclaim(): void {
    this.cancelIdleReclaim()
    if (this.retireWhenIdle && !this.hasActiveWork()) {
      this.retireWhenIdle = false
      void this.close()
      return
    }
    const ms = resolveAcpIdleReclaimTimeouts(this.opts).hostIdleMs
    if (ms <= 0) return
    if (this.hasActiveWork()) return
    if (!this.proc) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (!this.hasActiveWork()) {
        void this.close()
      }
    }, ms)
    this.idleTimer.unref?.()
  }

  ensure(): Promise<AcpJsonRpcPeer> {
    if (this.retiredClosed) {
      return Promise.reject(new Error('ACP host was retired'))
    }
    this.cancelIdleReclaim()
    this.touchActivity()
    if (this.rpc !== undefined && !this.rpc.closed) return Promise.resolve(this.rpc)
    if (!this.starting) {
      const p = this.start().finally(() => {
        if (this.starting === p) this.starting = undefined
      })
      this.starting = p
    }
    return this.starting
  }

  compactCommand(): string | undefined {
    return this.opts.dialect?.compactCommand
  }

  isAntigravity(): boolean {
    return this.opts.dialectId === 'antigravity' || this.opts.agentSpec?.extendsId === 'antigravity'
  }

  effectiveDialectId(): string | undefined {
    return this.opts.agentSpec?.extendsId ?? this.opts.dialectId
  }

  antigravityAppDataDir(): string | undefined {
    const botRt = this.opts.isolatedBotRuntime
    if (botRt && this.isAntigravity()) {
      return botRt.acpAppDataDir ?? `aa-bot-${botRt.botId}`
    }
    if (this.isAntigravity()) {
      const args = this.effectiveLaunchSpec().args ?? []
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!
        if (a === '--app-data-dir' && typeof args[i + 1] === 'string' && args[i + 1]!.trim()) {
          return args[i + 1]!.trim()
        }
        if (a.startsWith('--app-data-dir=')) {
          const v = a.slice('--app-data-dir='.length).trim()
          if (v) return v
        }
      }
    }
    return undefined
  }

  effectiveEnv(): Record<string, string> {
    return this.buildSpawnEnv(this.effectiveLaunchSpec())
  }

  resolveHomeDir(): string {
    return this.effectiveEnv()['HOME']?.trim() || homedir()
  }

  remoteTransport(): RemoteSpawnTransport | undefined {
    return this.opts.remote
  }

  transientStartRetryDelaysMs(): readonly number[] {
    return Array.isArray(this.opts.transientStartRetryDelaysMs)
      ? this.opts.transientStartRetryDelaysMs
      : DEFAULT_TRANSIENT_START_RETRY_DELAYS_MS
  }

  async requestWithTransientRetry<T>(fn: () => Promise<T>): Promise<T> {
    const delays = this.transientStartRetryDelaysMs()
    let lastErr: unknown
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        return await fn()
      } catch (err) {
        lastErr = err
        if (attempt >= delays.length || !isTransientAcpStartError(err) || !this.isPeerAlive()) {
          throw err
        }
        const delayMs = Math.max(0, Math.round(delays[attempt] ?? 0))
        if (delayMs > 0) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, delayMs)
            t.unref?.()
          })
        }
        if (!this.isPeerAlive()) throw err
      }
    }
    throw lastErr
  }

  async findListedSessionCwd(targetSessionId: string): Promise<string | undefined> {
    if (!this.listAdvertised || !this.isPeerAlive()) return undefined
    const rpc = this.peer()
    let cursor: string | undefined
    for (let page = 0; page < 3; page++) {
      const reply = (await rpc.request(
        'session/list',
        cursor ? { cursor } : {},
        { timeoutMs: 15_000 },
      ).catch(() => undefined)) as { sessions?: unknown[]; nextCursor?: unknown } | undefined
      const items = Array.isArray(reply?.sessions) ? reply.sessions : []
      for (const raw of items) {
        if (!isRec(raw)) continue
        const id = typeof raw['sessionId'] === 'string' ? raw['sessionId'] : typeof raw['id'] === 'string' ? raw['id'] : undefined
        if (id === targetSessionId) {
          return normalizeImportedCwd(raw['cwd'])
        }
      }
      const nextCursor = typeof reply?.nextCursor === 'string' && reply.nextCursor ? reply.nextCursor : undefined
      if (!nextCursor || nextCursor === cursor || items.length === 0) break
      cursor = nextCursor
    }
    return undefined
  }

  supportsJetbrainsAirFork(): boolean {
    const activeDialect = this.opts.dialect
      ?? this.opts.agentSpec?.dialect
      ?? (this.opts.dialectId ? getAcpAgentSpec(this.opts.dialectId)?.dialect : undefined)
    const airFork = activeDialect?.jetbrainsAirFork
    if (airFork === true) return true
    if (airFork && typeof airFork === 'object' && airFork.minVersion) {
      const ver = this.serverVersion ?? this.detectedVersion
      const parsed = ver ? parseCliVersion(ver) : undefined
      const minNative = parseCliVersion(airFork.minVersion)
      if (parsed && minNative) {
        return compareCliVersions(parsed, minNative) >= 0
      }
      // Version unknown: allow only if the server actually emitted a messageId (checked by caller).
      return true
    }
    return false
  }

  private buildClientCapabilities(): Record<string, unknown> {
    const dialectCaps = this.opts.dialect?.clientCapabilities ?? {}
    const dialectSessionCaps = isRec(dialectCaps['session']) ? dialectCaps['session'] : {}
    return {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      ...dialectCaps,
      session: {
        cursors: {},
        rewind: {},
        ...dialectSessionCaps,
      },
    }
  }

  async captureReplayForkMeta(acpId: string, cwd?: string): Promise<AcpForkReplayCapture | undefined> {
    if (!this.loadAdvertised || !this.isPeerAlive()) return undefined
    const cap = new AcpForkReplayCapture()
    this.forkReplayCaptures.set(acpId, cap)
    try {
      await this.peer().request(
        'session/load',
        { sessionId: acpId, ...(cwd ? { cwd } : {}), mcpServers: [] },
        { timeoutMs: 30_000 },
      )
      cap.finalize()
      if (cap.sawRewindCursor) this.rewindCursorsSeen = true
      return cap
    } catch {
      return undefined
    } finally {
      this.forkReplayCaptures.delete(acpId)
      this.scheduleIdleReclaim()
    }
  }

  /**
   * Execute `session/fork` in a short-lived, isolated ACP helper process and wait for process exit.
   *
   * This keeps the main long-lived `AcpHost` process from caching the un-truncated `forkRef` in memory
   * and guarantees SQLite WAL / file locks on the forked conversation are fully released before
   * platform-side store rewind runs.
   */
  async forkInIsolatedHelper(
    sourceAcpId: string,
    cwd?: string,
    opts?: { appDataDirOverride?: string | undefined },
  ): Promise<string> {
    const launchSpec = this.effectiveLaunchSpec()
    const botRt = this.opts.isolatedBotRuntime
    const appDataOverride = !botRt && this.isAntigravity() && isSafeAntigravityAppDataDir(opts?.appDataDirOverride)
      ? opts!.appDataDirOverride
      : undefined
    const applyAppDataDirOverride = (rawArgs: readonly string[], dir: string): string[] => {
      const out: string[] = []
      let replaced = false
      for (let i = 0; i < rawArgs.length; i++) {
        const a = rawArgs[i]!
        if (a === '--app-data-dir' || a === '--app_data_dir') {
          if (!replaced) {
            out.push('--app-data-dir', dir)
            replaced = true
          }
          i++
          continue
        }
        if (a.startsWith('--app-data-dir=') || a.startsWith('--app_data_dir=')) {
          if (!replaced) {
            out.push('--app-data-dir', dir)
            replaced = true
          }
          continue
        }
        out.push(a)
      }
      if (!replaced) out.push('--app-data-dir', dir)
      return out
    }
    const env = this.effectiveEnv()
    const spawnCwd = cwd ?? (botRt ? (this.opts.defaultCwd ?? botRt.workingDir ?? botRt.workspaceDir) : (this.opts.defaultCwd ?? process.cwd()))
    const primaryBaseArgs = this.resolveAttemptBaseArgs(launchSpec, env, this.useFallbackArgs)
    const fallbackBaseArgs = !this.useFallbackArgs ? this.resolveAttemptBaseArgs(launchSpec, env, true) : undefined
    const applyOverride = (raw: readonly string[]): string[] =>
      appDataOverride ? applyAppDataDirOverride(raw, appDataOverride) : [...raw]

    let attemptArgs = applyOverride(primaryBaseArgs)
    let usedFallbackAttempt = false
    let fallbackErrText: string | undefined

    for (let attempt = 0; attempt < 2; attempt++) {
      let proc: SupervisedProcess
      if (this.opts.remote) {
        const bin = this.lastRemoteBin ?? (await resolveRemoteAcpBinary(launchSpec.command, this.opts))
        if (!bin) throw Object.assign(new Error(`${launchSpec.command}: not found on ${this.opts.remote.label}`), { code: 'NOT_FOUND' })
        proc = this.opts.remote.spawn({
          command: bin,
          args: attemptArgs,
          ...(spawnCwd ? { cwd: spawnCwd } : {}),
          env,
          persistent: false,
        })
      } else {
        const bin = this.lastLocalBin ?? (await resolveLocalAcpBinaryAsync(launchSpec.command, this.opts, launchSpec.env))
        if (bin === undefined) throw Object.assign(new Error(`${launchSpec.command}: not found`), { code: 'NOT_FOUND' })
        const launch = resolveSpawnLaunch(bin, attemptArgs)
        const preserveEnv = collectExplicitPreservedEnv(botRt ? undefined : launchSpec.env, launch.env)
        proc = spawnSupervisedProcess({
          command: launch.file,
          args: launch.args,
          cwd: spawnCwd,
          env: launch.env ? { ...env, ...launch.env } : env,
          lifetime: 'one-shot',
          closeRequest: 'stdin-end-and-sigterm',
          direct: this.opts.directSpawn ?? false,
          ...(launch.options?.windowsVerbatimArguments !== undefined
            ? { windowsVerbatimArguments: launch.options.windowsVerbatimArguments }
            : {}),
          ...(preserveEnv ? { preserveEnv } : {}),
        })
      }

      const stdout = proc.child.stdout
      const stdin = proc.child.stdin
      if (!stdout || !stdin) {
        await proc.stop({ immediate: true }).catch(() => undefined)
        throw new Error('ACP helper process missing stdio pipes')
      }
      stdout.on('error', () => {})
      stdin.on('error', () => {})
      let helperStderr = ''
      proc.child.stderr?.setEncoding('utf8')
      proc.child.stderr?.on('data', (chunk: string) => {
        helperStderr = (helperStderr + chunk).slice(-8_192)
      })

      const exitPromise = new Promise<void>((resolve) => {
        if (proc.child.exitCode !== null || proc.child.signalCode !== null) {
          resolve()
          return
        }
        proc.child.once('close', () => resolve())
        proc.child.once('exit', () => resolve())
      })

      const rpc = new AcpJsonRpcPeer(stdout, stdin, {
        onNotification: () => {},
        onRequest: async () => { throw new Error('ACP fork helper declines interactive requests') },
        onOtherLine: (line, truncated) => this.recordOtherStdoutLine(line, truncated),
        onClose: () => {},
      })

      let initCompleted = false
      let forkRef: string | undefined
      try {
        const init = (await rpc.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: this.buildClientCapabilities(),
          clientInfo: this.opts.agentSpec?.clientInfo ?? { name: 'anywhereai-node', version: '1' },
        }, { timeoutMs: 25_000 })) as Record<string, unknown> | undefined
        initCompleted = true
        if (usedFallbackAttempt) {
          this.latchFallbackArgs(attemptArgs, fallbackErrText)
        }

        const authMethodsRaw = init?.['authMethods']
        const advertisedAuth = Array.isArray(authMethodsRaw)
          ? authMethodsRaw.map((a) => (isRec(a) && typeof a['id'] === 'string' ? a['id'] : '')).filter(Boolean)
          : []
        const helperTriedAuth = new Set<string>()
        if (botRt && this.isAntigravity() && botRt.acpAuthMode === 'api_key' && advertisedAuth.includes('gemini-api-key')) {
          helperTriedAuth.add('gemini-api-key')
          await rpc.request('authenticate', { methodId: 'gemini-api-key' }, { timeoutMs: 15_000 })
        } else {
          const methodId = this.opts.dialect?.pickAuthMethod?.(advertisedAuth, env)
          if (methodId) {
            helperTriedAuth.add(methodId)
            await rpc.request('authenticate', { methodId }, { timeoutMs: 15_000 }).catch((err) => {
              const msg = (err instanceof Error ? err.message : String(err)).slice(0, 160)
              this.recordDiagnostic(
                'acp_authenticate_failed',
                'warn',
                `${this.displayName()} fork helper authenticate(${methodId}) failed: ${msg}`,
                { methodId, phase: 'fork_helper', reason: msg },
              )
            })
          }
        }

        const runHelperFork = () => rpc.request(
          'session/fork',
          { sessionId: sourceAcpId, ...(cwd ? { cwd } : {}) },
          { timeoutMs: 30_000 },
        ) as Promise<{ sessionId?: unknown } | undefined>
        let r: { sessionId?: unknown } | undefined
        try {
          r = await runHelperFork()
        } catch (forkErr) {
          if (
            forkErr instanceof AcpRpcError
            && forkErr.code === -32000
            && this.opts.dialect?.nonAuthServerError?.({ code: forkErr.code, message: forkErr.message, data: forkErr.data }) !== true
          ) {
            const nextAuth = advertisedAuth.find((id) => !helperTriedAuth.has(id))
            if (nextAuth) {
              helperTriedAuth.add(nextAuth)
              await rpc.request('authenticate', { methodId: nextAuth }, { timeoutMs: 15_000 })
              r = await runHelperFork()
            } else {
              throw forkErr
            }
          } else {
            throw forkErr
          }
        }
        if (typeof r?.sessionId !== 'string' || !r.sessionId) {
          throw Object.assign(new Error('ACP session/fork returned no sessionId'), { code: 'E_FORK_UNSUPPORTED' })
        }
        forkRef = r.sessionId
        const helperCloseAdvertised = (() => {
          const caps = isRec(init?.['agentCapabilities']) ? init!['agentCapabilities'] : isRec(init?.['agent_capabilities']) ? init!['agent_capabilities'] : undefined
          const sessCaps = isRec(caps?.['sessionCapabilities']) ? caps!['sessionCapabilities'] : isRec(caps?.['session_capabilities']) ? caps!['session_capabilities'] : undefined
          return this.closeAdvertised || (sessCaps?.['close'] !== undefined && sessCaps['close'] !== false)
        })()
        if (helperCloseAdvertised) {
          await rpc.request('session/close', { sessionId: forkRef }, { timeoutMs: 5_000 }).catch(() => undefined)
        }
        return forkRef
      } catch (err) {
        const errText = `${helperStderr}\n${err instanceof Error ? err.message : String(err)}`
        if (!initCompleted && attempt === 0 && !this.useFallbackArgs && isUnknownCliFlagOrSubcommand(errText) && fallbackBaseArgs) {
          const nextFallback = applyOverride(fallbackBaseArgs)
          if (JSON.stringify(nextFallback) !== JSON.stringify(attemptArgs)) {
            attemptArgs = nextFallback
            usedFallbackAttempt = true
            fallbackErrText = errText
            continue
          }
        }
        throw err
      } finally {
        rpc.close(new Error('ACP fork helper done'))
        await proc.stop().catch(() => undefined)
        await Promise.race([
          exitPromise,
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 3_000)
            t.unref?.()
          }),
        ])
      }
    }
    throw new Error('ACP fork helper failed to start')
  }

  transientRetryDelaysMs(): readonly number[] {
    if (Array.isArray(this.opts.transientRetryDelaysMs)) return this.opts.transientRetryDelaysMs
    return this.isAntigravity() ? DEFAULT_ANTIGRAVITY_TRANSIENT_RETRY_DELAYS_MS : []
  }

  private probeArgsNeedTempDir(probeSessionArgs: (tempDir: string) => string[]): boolean {
    const a = probeSessionArgs('__AA_PROBE_A__')
    const b = probeSessionArgs('__AA_PROBE_B__')
    return a.length !== b.length || a.some((v, i) => v !== b[i])
  }

  private canProbeDisposableSession(): boolean {
    const spec = this.opts.agentSpec
    if (!spec?.keepsEverySession) return true
    if (spec.discardProbeSession) return true
    if (spec.probeSessionArgs) {
      if (!this.opts.remote) return true
      if (!this.probeArgsNeedTempDir(spec.probeSessionArgs)) return true
    }
    return false
  }

  private async start(): Promise<AcpJsonRpcPeer> {
    if (this.retiredClosed) {
      throw new Error('ACP host was retired')
    }
    const startGen = this.closeGeneration
    const assertNotClosed = (): void => {
      if (this.closeGeneration !== startGen || this.retiredClosed) {
        throw new Error('ACP host was closed while starting')
      }
    }

    const initialLaunchSpec = this.effectiveLaunchSpec()
    const botRt = this.opts.isolatedBotRuntime
    const resolvedBin = this.opts.remote
      ? await resolveRemoteAcpBinary(initialLaunchSpec.command, this.opts)
      : await resolveLocalAcpBinaryAsync(initialLaunchSpec.command, this.opts, initialLaunchSpec.env)
    assertNotClosed()
    if (!resolvedBin) {
      throw Object.assign(
        new Error(
          this.opts.remote
            ? `${initialLaunchSpec.command}: not found on ${this.opts.remote.label}`
            : `${initialLaunchSpec.command}: not found`,
        ),
        { code: 'NOT_FOUND' },
      )
    }
    if (this.opts.remote) this.lastRemoteBin = resolvedBin
    else this.lastLocalBin = resolvedBin

    // Pre-spawn binary freshness check: if the binary on disk changed since `detect()` or an earlier
    // `start()` (including inherited Bot host stamps), wipe stale detectedVersion/catalog before probing.
    let liveFp: ExecutableFingerprint | undefined
    let binaryChangedBeforeSpawn = false
    if (!this.opts.remote) {
      const knownFp = this.spawnedBinaryFingerprint ?? this.detectedBinaryFingerprint
      const knownPath = this.spawnedBinPath ?? this.detectedBinPath
      liveFp = await statExecutableFingerprint(resolvedBin, { bypassCache: knownFp !== undefined })
      assertNotClosed()
      if (knownFp && (!liveFp || liveFp.stamp !== knownFp.stamp || (knownPath && knownPath !== resolvedBin))) {
        binaryChangedBeforeSpawn = true
        this.invalidateForBinaryUpgrade({ resetDetectedVersion: true })
      }
      this.detectedBinPath = resolvedBin
      if (liveFp) this.detectedBinaryFingerprint = liveFp
    }

    // Pre-spawn `versionRules` + minimum-version resolution so `open()` without prior `detect()` still
    // spawns with the right CLI flags and enforces hard minimum floors before spawning.
    const preProbeSpec = this.opts.agentSpec ?? this.baseAgentSpec
    const needsPreSpawnProbe = (!this.detectedVersion || binaryChangedBeforeSpawn)
      && preProbeSpec !== undefined
      && initialLaunchSpec.command !== process.execPath
      && Boolean(
        preProbeSpec.versionRules?.length
        || preProbeSpec.minimumVersions
        || preProbeSpec.outdatedBelow,
      )
    if (needsPreSpawnProbe) {
      const probeEnv = this.buildSpawnEnv(initialLaunchSpec)
      const agentId = this.effectiveDialectId() ?? preProbeSpec!.id
      if (this.opts.remote) {
        const probed = await probeRemoteCliVersion({
          remote: this.opts.remote,
          agentId,
          executable: resolvedBin,
          ...(preProbeSpec!.versionArgs ? { versionArgs: preProbeSpec!.versionArgs } : {}),
          env: probeEnv,
          timeoutMs: 6_000,
          ...(preProbeSpec!.parseVersion ? { customParser: preProbeSpec!.parseVersion } : {}),
        })
        assertNotClosed()
        this.setLastProbeStatus(probed.status)
        if (probed.ok) {
          const displayVer = probed.parsedVersion ?? probed.rawVersion
          this.applyDetectedVersion(displayVer, { source: 'detect', rawVersion: displayVer, notify: false })
        }
      } else {
        const sanitizedOverride = initialLaunchSpec.env
          ? sanitizeAcpSpawnEnv(initialLaunchSpec.env, {
              stripKeys: preProbeSpec!.stripEnv,
              launchEnvOverrides: this.opts.launchEnvOverrides,
              dialectId: this.effectiveDialectId(),
              scrubWindowsShell: preProbeSpec!.scrubWindowsShell,
            })
          : undefined
        const probed = await probeCliVersion({
          agentId,
          executable: resolvedBin,
          ...(preProbeSpec!.versionArgs ? { versionArgs: preProbeSpec!.versionArgs } : {}),
          ...(sanitizedOverride && Object.keys(sanitizedOverride).length > 0 ? { env: sanitizedOverride } : {}),
          ...(preProbeSpec!.stripEnv && preProbeSpec!.stripEnv.length > 0 ? { stripEnv: preProbeSpec!.stripEnv } : {}),
          ...(preProbeSpec!.scrubWindowsShell ? { scrubWindowsShell: true } : {}),
          ...(preProbeSpec!.parseVersion ? { customParser: preProbeSpec!.parseVersion } : {}),
          bypassCache: binaryChangedBeforeSpawn,
          timeoutMs: 4_000,
        }).catch(() => undefined)
        assertNotClosed()
        if (probed) this.setLastProbeStatus(probed.status)
        if (probed?.ok) {
          if (probed.fingerprint) this.detectedBinaryFingerprint = probed.fingerprint
          this.applyDetectedVersion(probed.parsedVersion ?? probed.rawVersion, {
            source: 'detect',
            rawVersion: probed.parsedVersion ?? probed.rawVersion,
            notify: false,
          })
        }
      }
    }

    const launchSpec = this.effectiveLaunchSpec()
    const preCompat = this.compatibility()
    const enforceMin = this.opts.enforceMinimumVersion === true || this.opts.agentSpec?.enforceMinimumVersion === true
    if (enforceMin && preCompat.status === 'too_old') {
      throw makeCliTooOldError(
        this.effectiveDialectId() ?? this.opts.agentSpec?.id ?? 'acp',
        preCompat,
        this.displayName(),
      )
    }

    const bin = launchSpec.command !== initialLaunchSpec.command
      ? (this.opts.remote
          ? await resolveRemoteAcpBinary(launchSpec.command, this.opts)
          : await resolveLocalAcpBinaryAsync(launchSpec.command, this.opts, launchSpec.env))
      : resolvedBin
    assertNotClosed()
    if (!bin) {
      throw Object.assign(
        new Error(
          this.opts.remote
            ? `${launchSpec.command}: not found on ${this.opts.remote.label}`
            : `${launchSpec.command}: not found`,
        ),
        { code: 'NOT_FOUND' },
      )
    }
    if (this.opts.remote) {
      this.lastRemoteBin = bin
    } else {
      const spawnFp = bin === resolvedBin && liveFp
        ? liveFp
        : await statExecutableFingerprint(bin, { bypassCache: binaryChangedBeforeSpawn })
      assertNotClosed()
      this.lastLocalBin = bin
      this.spawnedBinPath = bin
      this.spawnedBinaryFingerprint = spawnFp
      this.detectedBinPath = bin
      if (spawnFp) this.detectedBinaryFingerprint = spawnFp
    }

    const env = this.buildSpawnEnv(launchSpec)
    const spawnCwd = botRt
      ? (this.opts.defaultCwd ?? botRt.workingDir ?? botRt.workspaceDir)
      : (this.opts.defaultCwd ?? process.cwd())
    const primaryArgs = this.resolveAttemptBaseArgs(launchSpec, env, this.useFallbackArgs)

    let attemptArgs = primaryArgs
    let usedFallbackAttempt = false
    let fallbackErrText: string | undefined
    for (let attempt = 0; attempt < 2; attempt++) {
      assertNotClosed()
      let proc: SupervisedProcess
      if (this.opts.remote) {
        proc = this.opts.remote.spawn({
          command: bin,
          args: attemptArgs,
          ...(spawnCwd ? { cwd: spawnCwd } : {}),
          env,
          persistent: true,
        })
      } else {
        const launch = resolveSpawnLaunch(bin, attemptArgs)
        const preserveEnv = collectExplicitPreservedEnv(botRt ? undefined : launchSpec.env, launch.env)
        proc = spawnSupervisedProcess({
          command: launch.file,
          args: launch.args,
          cwd: spawnCwd,
          env: launch.env ? { ...env, ...launch.env } : env,
          lifetime: 'session',
          closeRequest: 'stdin-end-and-sigterm',
          direct: this.opts.directSpawn ?? false,
          ...(launch.options?.windowsVerbatimArguments !== undefined
            ? { windowsVerbatimArguments: launch.options.windowsVerbatimArguments }
            : {}),
          ...(preserveEnv ? { preserveEnv } : {}),
        })
      }

      // Declare lifecycle flags BEFORE attaching `proc.pgid.then(...)` to avoid any TDZ ReferenceError.
      let explicitClose = false
      let goneRan = false
      let ownHandle: OwnershipHandle | undefined

      if (this.closeGeneration !== startGen) {
        explicitClose = true
        await proc.stop({ immediate: true }).catch(() => undefined)
        throw new Error('ACP host was closed while starting')
      }

      this.proc = proc
      if (this.opts.ownership) {
        void proc.pgid.then((pgid) => {
          if (pgid && this.proc === proc && this.closeGeneration === startGen && !explicitClose && !goneRan) {
            ownHandle = this.opts.ownership!.register({
              pgid,
              agentId: this.opts.dialectId ?? 'acp',
            })
            this.ownershipHandle = ownHandle
          }
        })
      }

      const stdout = proc.child.stdout
      const stdin = proc.child.stdin
      if (!stdout || !stdin) {
        explicitClose = true
        if (this.proc === proc) this.proc = undefined
        if (ownHandle) {
          ownHandle.remove()
          if (this.ownershipHandle === ownHandle) this.ownershipHandle = undefined
          ownHandle = undefined
        }
        await proc.stop({ immediate: true }).catch(() => undefined)
        throw new Error('ACP child process missing stdio pipes')
      }
      // Keep harmless error absorbers attached so late EPIPE/stream errors after peer detach never become uncaught.
      stdout.on('error', () => {})
      stdin.on('error', () => {})
      let stderrTail = ''
      proc.child.stderr?.setEncoding('utf8')
      proc.child.stderr?.on('data', (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-8_192)
      })

      interface ExitInfo {
        error: Error
        code: number | null
        signal: NodeJS.Signals | null
        stderr: string
      }

      let exitSettled = false
      let exitCode: number | null = null
      let exitSignal: NodeJS.Signals | null = null
      let spawnError: Error | undefined
      let closeResolved = false
      let resolveExitWait: (() => void) | undefined
      let postExitTimer: ReturnType<typeof setTimeout> | undefined
      let lastExitInfo: ExitInfo | undefined
      const exitClosed = new Promise<void>((resolve) => { resolveExitWait = resolve })

      const markExitClosed = (): void => {
        if (postExitTimer !== undefined) {
          clearTimeout(postExitTimer)
          postExitTimer = undefined
        }
        if (!closeResolved) {
          closeResolved = true
          resolveExitWait?.()
        }
      }

      const markExplicitClose = (): void => {
        explicitClose = true
        markExitClosed()
      }
      this.markActiveExplicitClose = markExplicitClose

      const buildExitError = (fallbackStreamError?: Error): ExitInfo => {
        const cleanStderr = formatAcpStderrTail(stderrTail)
        const spawnFailure = cleanStderr
          .split('\n')
          .map((line) => parseSpawnFailureLine(line))
          .find((parsed) => parsed !== null)
        if (spawnFailure) {
          return {
            error: new Error(`ACP agent failed to start (${spawnFailure.code}): ${spawnFailure.message}`),
            code: exitCode,
            signal: exitSignal,
            stderr: cleanStderr,
          }
        }
        if (spawnError) {
          return {
            error: new Error(`ACP agent could not start: ${spawnError.message}`),
            code: exitCode,
            signal: exitSignal,
            stderr: cleanStderr,
          }
        }
        const detail = cleanStderr ? `: ${cleanStderr}` : ''
        if (exitSettled) {
          if (exitSignal) {
            const hint = exitSignal === 'SIGKILL' ? ' (possibly out of memory or killed externally)' : ''
            return {
              error: new Error(`ACP agent terminated by ${exitSignal}${hint}${detail}`),
              code: exitCode,
              signal: exitSignal,
              stderr: cleanStderr,
            }
          }
          if (this.opts.remote && exitCode === 255) {
            return {
              error: new Error(`SSH connection to ${this.opts.remote.label} dropped (exit 255)${detail}`),
              code: exitCode,
              signal: null,
              stderr: cleanStderr,
            }
          }
          return {
            error: new Error(`ACP agent exited${exitCode === null ? '' : ` (${String(exitCode)})`}${detail}`),
            code: exitCode,
            signal: null,
            stderr: cleanStderr,
          }
        }
        // Stream closed while the process is still alive: actively reap it so it does not leak as an orphan.
        void proc.stop({ immediate: true }).catch(() => undefined)
        const baseMsg = fallbackStreamError?.message || 'ACP stdout closed'
        return {
          error: new Error(`${baseMsg} (process did not exit; terminated)${detail}`),
          code: null,
          signal: null,
          stderr: cleanStderr,
        }
      }

      const gone = (error: Error): void => {
        if (explicitClose || goneRan) return
        goneRan = true
        let capsChanged = false
        if (this.proc === proc) {
          const beforeCaps = this.capabilityFingerprint()
          this.cancelIdleReclaim()
          this.proc = undefined
          this.rpc = undefined
          this.serverVersion = undefined
          this.steerSupported = false
          this.steerMethodActive = undefined
          this.retireWhenIdle = false
          if (this.retired) this.retiredClosed = true
          this.recomputeVersionedSpec()
          if (this.markActiveExplicitClose === markExplicitClose) this.markActiveExplicitClose = undefined
          capsChanged = this.capabilityFingerprint() !== beforeCaps
        }
        if (ownHandle) {
          ownHandle.remove()
          if (this.ownershipHandle === ownHandle) this.ownershipHandle = undefined
          ownHandle = undefined
        }

        const info = lastExitInfo ?? buildExitError(error)
        const rawReason = info.error.message || error.message
        const stderrClass = info.stderr ? classifyFailure(info.stderr) : 'unknown'
        const msgClass = classifyFailure(rawReason)
        const failureClass = stderrClass !== 'unknown'
          ? stderrClass
          : msgClass !== 'unknown'
            ? msgClass
            : 'runtime_exited'

        for (const s of [...this.sessions]) {
          if (s.ownerProc !== undefined && s.ownerProc !== proc) continue
          s.cancelIdle()
          s.clearRetryTimer()
          s.pendingErrorBanner = ''
          s.deferredTier = undefined
          s.deferredModeId = undefined
          s.deferredFlushPromise = undefined
          const wasRunning = s.running
          s.dead = true
          s.running = false
          s.turnEpoch++
          for (const [reqId, p] of s.pending) {
            s.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId })
            p.resolve(null)
          }
          s.pending.clear()
          s.calls.clear()
          s.bgTasks.clear()
          s.toolCallDescriptions.clear()
          s.stopSubagentTailers({ clearCursors: true, settleRunning: info.code === 0 && !info.signal && !info.stderr ? 'stopped' : 'failed' })
          this.sessions.delete(s)
          if (wasRunning) {
            s.flushPendingAttemptTokens()
            const turnReason = clampChars(
              info.code === 0 && !info.signal && !info.stderr
                ? 'ACP agent exited (0) before completing the turn'
                : rawReason,
              8_000,
            )
            s.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'failed', failure: failureClass, reason: turnReason } })
            s.emitter.emit({ kind: 'exited', code: info.code, reason: clampChars(turnReason, 2_000) })
          } else if (info.code === 0 && !info.signal) {
            s.emitter.emit({ kind: 'exited', code: 0 })
          } else {
            s.emitter.emit({ kind: 'exited', code: info.code, reason: clampChars(rawReason, 2_000) })
          }
        }
        if (this.proc === undefined) {
          this.historyCaptures.clear()
          this.sideAskCaptures.clear()
          this.forkReplayCaptures.clear()
          this.commandProbeCaptures.clear()
          this.earlySessionCommands.clear()
          this.earlySessionModes.clear()
        }
        if (capsChanged) {
          this.notifyCapabilitiesChanged()
        }
        if (this.proc === undefined) {
          if (this.retired) this.retiredClosed = true
          this.fireClosedCallbacks()
        }
      }

      const rpc = new AcpJsonRpcPeer(
        stdout,
        stdin,
        {
          onNotification: (m, p) => this.onNotice(m, isRec(p) ? p : undefined),
          onRequest: (m, p, ctx) => this.onRequest(m, isRec(p) ? p : undefined, ctx),
          onOtherLine: (line, truncated) => this.recordOtherStdoutLine(line, truncated),
          onClose: (err) => gone(err),
        },
        {
          resolveCloseError: async (streamErr) => {
            if (explicitClose) return streamErr
            if (!closeResolved) {
              const graceMs = Math.max(0, this.opts.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS)
              if (graceMs > 0) {
                let timer: ReturnType<typeof setTimeout> | undefined
                await Promise.race([
                  exitClosed,
                  new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, graceMs)
                    timer.unref?.()
                  }),
                ])
                if (timer !== undefined) clearTimeout(timer)
              }
            }
            // Yield a microtask so any final JSON-RPC response parsed right before EOF settles its turn before `gone()`.
            await Promise.resolve()
            const info = buildExitError(streamErr)
            lastExitInfo = info
            return info.error
          },
        },
      )

      proc.child.once('exit', (code, signal) => {
        exitSettled = true
        exitCode = code
        exitSignal = signal
        if (!closeResolved && postExitTimer === undefined) {
          postExitTimer = setTimeout(() => {
            postExitTimer = undefined
            markExitClosed()
            if (!explicitClose && !rpc.closed) {
              const info = buildExitError()
              lastExitInfo = info
              rpc.close(info.error)
            }
          }, POST_EXIT_CLOSE_WAIT_MS)
          postExitTimer.unref?.()
        }
      })
      proc.child.once('close', (code, signal) => {
        if (!exitSettled) {
          exitSettled = true
          exitCode = code
          exitSignal = signal
        }
        markExitClosed()
        if (!explicitClose && !rpc.closed) {
          const info = buildExitError()
          lastExitInfo = info
          rpc.close(info.error)
        }
      })
      proc.child.once('error', (e) => {
        spawnError = e
        exitSettled = true
        markExitClosed()
        if (!explicitClose && !rpc.closed) {
          const info = buildExitError()
          lastExitInfo = info
          rpc.close(info.error)
        }
      })

      let initCompleted = false
      let initializedCompat: CliCompatibilityInfo | undefined
      try {
        const init = (await rpc.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: this.buildClientCapabilities(),
          clientInfo: this.opts.agentSpec?.clientInfo ?? { name: 'anywhereai-node', version: '1' },
        }, { timeoutMs: 30_000 })) as Record<string, unknown> | undefined
        if (explicitClose || this.closeGeneration !== startGen) {
          throw new Error('ACP host was closed while starting')
        }
        initCompleted = true

        if (init?.['protocolVersion'] !== undefined && init['protocolVersion'] !== 1) {
          const rawProto = init['protocolVersion']
          const safeProto = typeof rawProto === 'number' || typeof rawProto === 'string' || typeof rawProto === 'boolean' || rawProto === null
            ? rawProto
            : String(rawProto)
          throw new ProtocolError(
            'E_CLI_PROTOCOL_INCOMPATIBLE',
            `${this.displayName()} negotiated unsupported ACP protocolVersion ${String(rawProto)} (expected 1)`,
            { agent: this.effectiveDialectId() ?? this.opts.agentSpec?.id ?? 'acp', protocolVersion: safeProto },
          )
        }

        this.applyInitializeCapabilities(init)

        // Post-initialize minimum-version check (enforced when opted in; otherwise seamless-adapt with compatWarning).
        const postCompat = this.compatibility()
        initializedCompat = postCompat
        const postEnforceMin = (this.opts.enforceMinimumVersion === true || this.opts.agentSpec?.enforceMinimumVersion === true)
          && this.opts.agentSpec?.ignoreMinimumVersion !== true
        if (postEnforceMin && postCompat.status === 'too_old') {
          throw makeCliTooOldError(
            this.effectiveDialectId() ?? this.opts.agentSpec?.id ?? 'acp',
            postCompat,
            this.displayName(),
          )
        }

        // Some ACP servers advertise models/configOptions directly on `initialize` (e.g. Grok / custom servers)
        this.rememberModels(init)

        // Optional non-interactive auth handshake (e.g. Grok XAI_API_KEY / cached_token, isolated Antigravity GEMINI_API_KEY)
        const authMethodsRaw = init?.['authMethods']
        const advertisedAuth = Array.isArray(authMethodsRaw)
          ? authMethodsRaw.map((a) => (isRec(a) && typeof a['id'] === 'string' ? a['id'] : '')).filter(Boolean)
          : []
        this.advertisedAuth = advertisedAuth
        this.triedAuth = new Set<string>()
        if (botRt && this.isAntigravity() && botRt.acpAuthMode === 'api_key' && advertisedAuth.includes('gemini-api-key')) {
          this.triedAuth.add('gemini-api-key')
          await rpc.request('authenticate', { methodId: 'gemini-api-key' }, { timeoutMs: 15_000 })
        } else {
          const methodId = this.opts.dialect?.pickAuthMethod?.(advertisedAuth, env)
          if (methodId) {
            this.triedAuth.add(methodId)
            await rpc.request('authenticate', { methodId }, { timeoutMs: 15_000 }).catch((err) => {
              const msg = (err instanceof Error ? err.message : String(err)).slice(0, 160)
              this.recordDiagnostic(
                'acp_authenticate_failed',
                'warn',
                `${this.displayName()} authenticate(${methodId}) failed: ${msg}`,
                { methodId, phase: 'start', reason: msg },
              )
            })
          }
        }
        if (explicitClose || this.closeGeneration !== startGen) {
          throw new Error('ACP host was closed while starting')
        }
        if (rpc.closed) {
          throw new AcpConnectionClosedError(
            lastExitInfo?.error.message
              ? `ACP agent exited during initialization: ${lastExitInfo.error.message}`
              : 'ACP agent exited during initialization',
          )
        }

        // CodeBuddy `>= 2.134.0` live steer capability probe: `session/steer({})` returns `-32602` when implemented
        // (proving live steering works) and `-32601` on older builds (degrading cleanly to queued turns).
        if (!explicitClose && this.closeGeneration === startGen && !this.steerSupported && this.opts.dialect?.probeSteerRpc === true) {
          const probeMethod = this.opts.dialect.steerMethod ?? 'session/steer'
          try {
            await rpc.request(probeMethod, {}, { timeoutMs: 2_000 })
            if (explicitClose || this.closeGeneration !== startGen) {
              throw new Error('ACP host was closed while starting')
            }
            if (rpc.closed) {
              throw new AcpConnectionClosedError(
                lastExitInfo?.error.message
                  ? `ACP agent exited during initialization: ${lastExitInfo.error.message}`
                  : 'ACP agent exited during initialization',
              )
            }
            this.steerSupported = true
            this.steerMethodActive = probeMethod
            this.notifyCapabilitiesChanged()
          } catch (probeErr) {
            if (explicitClose || this.closeGeneration !== startGen) {
              throw new Error('ACP host was closed while starting')
            }
            if (rpc.closed) {
              throw probeErr
            }
            if (probeErr instanceof AcpRpcError) {
              if (probeErr.code === -32602) {
                this.steerSupported = true
                this.steerMethodActive = probeMethod
                this.notifyCapabilitiesChanged()
              }
            } else {
              const isPureTimeout = probeErr instanceof AcpRequestTimeoutError
                || (probeErr instanceof Error && /^ACP request (?:"[^"]+" )?timed out/i.test(probeErr.message))
              if (!isPureTimeout) {
                throw probeErr
              }
            }
          }
        }

        // Session-free vendor model catalog RPC (e.g. Cursor `cursor/list_available_models`, Grok `x.ai/models/list`)
        if (this.listed.models.length === 0 && this.opts.dialect?.probeInitializeCatalog) {
          const initCat = await this.opts.dialect.probeInitializeCatalog(init, rpc).catch((err) => {
            const msg = (err instanceof Error ? err.message : String(err)).slice(0, 160)
            this.recordDiagnostic(
              'acp_init_catalog_failed',
              'warn',
              `${this.displayName()} initialize catalog probe failed: ${msg}`,
              { phase: 'start', reason: msg },
            )
            return undefined
          })
          if (explicitClose || this.closeGeneration !== startGen) {
            throw new Error('ACP host was closed while starting')
          }
          if (rpc.closed) {
            throw new AcpConnectionClosedError(
              lastExitInfo?.error.message
                ? `ACP agent exited during initialization: ${lastExitInfo.error.message}`
                : 'ACP agent exited during initialization',
            )
          }
          if (initCat && initCat.models.length > 0) {
            this.hasPerModelEfforts = initCat.models.some((m) => Array.isArray(m.efforts) && m.efforts.length > 0)
            this.listed = {
              ...this.listed,
              models: initCat.models,
              rawModels: initCat.models,
              ...(initCat.model ? { currentModel: initCat.model } : {}),
              ...(initCat.effort ? { currentEffort: initCat.effort } : {}),
            }
          }
        }
        if (explicitClose || this.closeGeneration !== startGen) {
          throw new Error('ACP host was closed while starting')
        }
        if (rpc.closed) {
          throw new AcpConnectionClosedError(
            lastExitInfo?.error.message
              ? `ACP agent exited during initialization: ${lastExitInfo.error.message}`
              : 'ACP agent exited during initialization',
          )
        }
      } catch (e) {
        // Snapshot compatibility BEFORE clearing `this.serverVersion` so `makeCliTooOldError` still fires
        // when `--version` failed and only `initialize.agentInfo.version` reported an unsupported version
        // (even if `gone()` already cleared `this.serverVersion` on a mid-init crash).
        const curCompat = this.compatibility()
        const failCompat = curCompat.status === 'too_old'
          ? curCompat
          : (initializedCompat?.status === 'too_old' ? initializedCompat : curCompat)
        markExplicitClose()
        rpc.close(e instanceof Error ? e : new Error(String(e)))
        if (this.proc === proc) {
          this.proc = undefined
          this.rpc = undefined
          this.serverVersion = undefined
          this.steerSupported = false
          this.steerMethodActive = undefined
          this.recomputeVersionedSpec()
          if (this.markActiveExplicitClose === markExplicitClose) this.markActiveExplicitClose = undefined
        }
        if (ownHandle) {
          ownHandle.remove()
          if (this.ownershipHandle === ownHandle) this.ownershipHandle = undefined
          ownHandle = undefined
        }
        await proc.stop({ immediate: true }).catch(() => undefined)

        if (this.closeGeneration !== startGen) {
          throw new Error('ACP host was closed while starting')
        }

        const errText = `${stderrTail}\n${e instanceof Error ? e.message : String(e)}`
        if (!initCompleted && attempt === 0 && !this.useFallbackArgs && isUnknownCliFlagOrSubcommand(errText)) {
          const fallback = this.resolveAttemptBaseArgs(launchSpec, env, true)
          if (JSON.stringify(fallback) !== JSON.stringify(attemptArgs)) {
            attemptArgs = fallback
            usedFallbackAttempt = true
            fallbackErrText = errText
            continue
          }
        }
        if (
          failCompat.status === 'too_old'
          && shouldUpgradeStartErrorToTooOld(e, errText, {
            initCompleted,
            exitCode: lastExitInfo?.code ?? exitCode,
            dialect: this.opts.dialect,
            isRemote: Boolean(this.opts.remote),
            spawnError,
          })
        ) {
          throw makeCliTooOldError(
            this.effectiveDialectId() ?? this.opts.agentSpec?.id ?? 'acp',
            failCompat,
            this.displayName(),
          )
        }
        throw e
      }
      if (this.closeGeneration !== startGen || explicitClose || rpc.closed) {
        markExplicitClose()
        rpc.close(new Error('ACP host was closed while starting'))
        if (this.proc === proc) this.proc = undefined
        await proc.stop({ immediate: true }).catch(() => undefined)
        throw new Error('ACP host was closed while starting')
      }
      if (usedFallbackAttempt) {
        this.latchFallbackArgs(attemptArgs, fallbackErrText)
      }
      this.rpc = rpc
      return rpc
    }
    throw new Error('ACP agent failed to start')
  }

  rememberModels(reply: Record<string, unknown> | undefined): void {
    const modelsRaw = isRec(reply?.['models']) ? reply!['models'] : undefined
    const rawList = Array.isArray(modelsRaw?.['availableModels'])
      ? modelsRaw!['availableModels']
      : Array.isArray(reply?.['availableModels'])
        ? reply!['availableModels']
        : undefined
    const fromList = Array.isArray(rawList)
      ? (rawList as unknown[]).filter(isRec).flatMap((m): ModelInfo[] => {
          const id = typeof m['modelId'] === 'string' ? m['modelId'] : typeof m['id'] === 'string' ? m['id'] : undefined
          if (id === undefined) return []
          return [{ id, name: typeof m['name'] === 'string' ? m['name'] : id }]
        })
      : []
    const config = configOptionsOf(reply?.['configOptions'])
    const modelOption = findOption(config, 'model')
    const fromConfig = (modelOption?.options ?? []).map((o): ModelInfo => ({ id: o.value, name: o.name ?? o.value }))
    const legacyCurrentModel =
      typeof modelsRaw?.['currentModelId'] === 'string' && modelsRaw['currentModelId']
        ? modelsRaw['currentModelId']
        : undefined

    const nextConfig = config.length > 0 ? config : this.listed.config
    const effortOpt = findEffortOption(nextConfig)

    if (this.opts.dialect?.transformModels) {
      const rawModels = fromList.length > 0 ? fromList : fromConfig
      const rawCurrentModel = legacyCurrentModel || modelOption?.currentValue || undefined
      if (rawModels.length === 0 && config.length === 0 && !rawCurrentModel) return
      const nextRawModels = rawModels.length > 0 ? rawModels : this.listed.rawModels
      if (nextRawModels.length > 0) {
        const transformed = this.opts.dialect.transformModels(nextRawModels, rawCurrentModel)
        this.listed = {
          models: transformed.models,
          rawModels: nextRawModels,
          config: nextConfig,
          ...(transformed.model ? { currentModel: transformed.model } : this.listed.currentModel ? { currentModel: this.listed.currentModel } : {}),
          ...(transformed.effort ? { currentEffort: transformed.effort } : this.listed.currentEffort ? { currentEffort: this.listed.currentEffort } : {}),
        }
        return
      }
    }

    // Modern ACP servers (e.g. codex-acp) may send BOTH legacy `models.availableModels` with composite IDs
    // (`gpt-5.4[high]` / `gpt-5.4/high`) AND canonical `configOptions[model]` with base IDs (`gpt-5.4`) plus a
    // separate `reasoning_effort` / `thought_level` option. Prefer `configOptions[model]` whenever present because
    // `session/set_config_option` only accepts values from `configOptions[model]`.
    const fromListById = new Map(fromList.map((m) => [m.id, m]))
    const compositeEffortsByBase = new Map<string, string[]>()
    let effectiveRawModels: ModelInfo[]
    if (fromConfig.length > 0) {
      const configIds = new Set(fromConfig.map((m) => m.id))
      for (const m of fromList) {
        const split = parseCompositeModelEffort(m.id, nextConfig, { knownBaseIds: configIds })
        if (!split || !configIds.has(split.baseModel)) continue
        let list = compositeEffortsByBase.get(split.baseModel)
        if (!list) {
          list = []
          compositeEffortsByBase.set(split.baseModel, list)
        }
        if (!list.includes(split.effort)) list.push(split.effort)
      }
      effectiveRawModels = fromConfig.map((m): ModelInfo => {
        const exact = fromListById.get(m.id)
        if (exact && m.name === m.id && exact.name && exact.name !== exact.id) {
          return { ...m, name: exact.name }
        }
        return m
      })
    } else if (fromList.length > 0 && effortOpt !== undefined) {
      // `configOptions[model]` omitted `options`, but a separate effort option exists and legacy `availableModels`
      // may still list composite `model[effort]` / `model/effort` entries: collapse them cleanly into base models
      // without splitting standalone `provider/model` IDs such as `qwen/max` or `openrouter/auto`.
      const slashBaseIds = collectCompositeSlashBases(fromList.map((m) => m.id), effortOpt)
      const grouped: ModelInfo[] = []
      const seenBase = new Map<string, ModelInfo>()
      for (const m of fromList) {
        const split = parseCompositeModelEffort(m.id, nextConfig, { knownBaseIds: slashBaseIds })
        if (!split) {
          if (!seenBase.has(m.id)) {
            const copy = { ...m }
            seenBase.set(m.id, copy)
            grouped.push(copy)
          }
          continue
        }
        let list = compositeEffortsByBase.get(split.baseModel)
        if (!list) {
          list = []
          compositeEffortsByBase.set(split.baseModel, list)
        }
        if (!list.includes(split.effort)) list.push(split.effort)
        if (!seenBase.has(split.baseModel)) {
          const cleanName = (m.name ?? split.baseModel)
            .replace(/\s*(?:\([^()]+\)|\[[^\]]+\])\s*$/, '')
            .trim() || split.baseModel
          const entry: ModelInfo = { id: split.baseModel, name: cleanName }
          seenBase.set(split.baseModel, entry)
          grouped.push(entry)
        }
      }
      effectiveRawModels = grouped
    } else {
      effectiveRawModels = fromList
    }

    const parsedLegacyCurrent = legacyCurrentModel
      ? parseCompositeModelEffort(legacyCurrentModel, nextConfig, {
          knownBaseIds: new Set(effectiveRawModels.map((m) => m.id)),
        })
      : undefined
    const rawCurrentModel =
      modelOption?.currentValue
      || parsedLegacyCurrent?.baseModel
      || legacyCurrentModel
      || undefined
    const parsedCurrentEffort = effortOpt?.currentValue ?? parsedLegacyCurrent?.effort

    if (effectiveRawModels.length === 0 && config.length === 0 && !rawCurrentModel) return

    const nextRawModels = fromList.length > 0 ? fromList : (effectiveRawModels.length > 0 ? effectiveRawModels : this.listed.rawModels)

    // Preserve per-model effort lists discovered earlier (e.g. Cursor `cursor/list_available_models`,
    // Grok `x.ai/models/list`) so a `session/new` response for a single active model never strips or
    // smears that one model's `thought_level` options across every other model.
    const prevById = new Map(this.listed.models.map((m) => [m.id, m]))
    const nextModels = effectiveRawModels.length > 0
      ? effectiveRawModels.map((m): ModelInfo => {
          const prev = prevById.get(m.id)
          if (!prev) return m
          return {
            ...m,
            ...(prev.contextWindow !== undefined ? { contextWindow: prev.contextWindow } : {}),
            ...(prev.efforts !== undefined ? { efforts: [...prev.efforts] } : {}),
            ...(prev.defaultEffort !== undefined ? { defaultEffort: prev.defaultEffort } : {}),
            ...(prev.default !== undefined ? { default: prev.default } : {}),
          }
        })
      : this.listed.models
    const hasCompositePerModelEfforts = compositeEffortsByBase.size > 0
    if (hasCompositePerModelEfforts) this.hasPerModelEfforts = true
    const finalModels = (effortOpt && (effortOpt.options ?? []).length > 0) || hasCompositePerModelEfforts
      ? nextModels.map((m) => {
          const compositeEfforts = compositeEffortsByBase.get(m.id)
          if (effortOpt && (effortOpt.options ?? []).length > 0 && (!this.hasPerModelEfforts || !rawCurrentModel || m.id === rawCurrentModel)) {
            return {
              ...m,
              efforts: (effortOpt.options ?? []).map((o) => o.value),
              ...(effortOpt.currentValue !== undefined ? { defaultEffort: effortOpt.currentValue } : {}),
            }
          }
          if (compositeEfforts && compositeEfforts.length > 0) {
            const defEff =
              (m.id === rawCurrentModel && parsedCurrentEffort && compositeEfforts.includes(parsedCurrentEffort) ? parsedCurrentEffort : undefined)
              ?? (compositeEfforts.includes('high') ? 'high' : compositeEfforts.includes('medium') ? 'medium' : compositeEfforts[0])
            return {
              ...m,
              efforts: [...compositeEfforts],
              ...(defEff !== undefined ? { defaultEffort: defEff } : {}),
            }
          }
          if (effortOpt && (effortOpt.options ?? []).length > 0 && !this.hasPerModelEfforts) {
            return {
              ...m,
              efforts: (effortOpt.options ?? []).map((o) => o.value),
              ...(effortOpt.currentValue !== undefined ? { defaultEffort: effortOpt.currentValue } : {}),
            }
          }
          return m
        })
      : nextModels

    this.listed = {
      models: finalModels,
      rawModels: nextRawModels,
      config: nextConfig,
      ...(rawCurrentModel ? { currentModel: rawCurrentModel } : this.listed.currentModel ? { currentModel: this.listed.currentModel } : {}),
      ...(parsedCurrentEffort ? { currentEffort: parsedCurrentEffort } : this.listed.currentEffort ? { currentEffort: this.listed.currentEffort } : {}),
    }
  }

  private async probeCommandModels(): Promise<boolean> {
    const agentSpec = this.opts.agentSpec
    if (!agentSpec?.modelListArgs || agentSpec.modelListArgs.length === 0) return false
    try {
      const bot = this.opts.isolatedBotRuntime
      const spec = this.effectiveLaunchSpec()
      const args = [...agentSpec.modelListArgs]
      if (bot && this.isAntigravity()) {
        args.push('--app-data-dir', this.antigravityAppDataDir()!)
        // Preserve an interpreter's script argument, as in start().
        if (spec.args?.[0] && spec.args[1] === 'acp') args.unshift(spec.args[0])
      }
      const env = this.effectiveEnv()
      const cwd = bot ? { cwd: this.opts.defaultCwd ?? bot.workingDir ?? bot.workspaceDir } : {}
      let stdout = ''
      if (this.opts.remote) {
        const bin = await resolveRemoteAcpBinary(spec.command, this.opts)
        if (!bin) return false
        const res = await this.opts.remote.exec({
          command: bin,
          args, env, ...cwd,
          timeoutMs: 12_000,
        })
        if (res.code === 0) stdout = res.stdout
      } else {
        const bin = await resolveLocalAcpBinaryAsync(spec.command, this.opts, spec.env)
        if (!bin) return false
        const launch = resolveSpawnLaunch(bin, args)
        const execEnv = launch.env ? { ...env, ...launch.env } : env
        stdout = await new Promise<string>((resolve) => {
          execFile(launch.file, launch.args, { encoding: 'utf8', timeout: 12_000, env: execEnv, ...cwd, windowsHide: true, ...(launch.options ?? {}) }, (err, out) => {
            resolve(err ? '' : out)
          })
        })
      }
      if (this.isAntigravity()) {
        const availableModels = parseRawAgyModelListing(stdout)
        if (availableModels.length === 0) return false
        this.rememberModels({ availableModels })
        return true
      }
      const parsed = (agentSpec.parseModelList ?? parseLineModelListing)(stdout)
      if (parsed.length > 0) {
        const defaultEntry = parsed.find((m) => m.default)
        this.listed = {
          ...this.listed,
          models: parsed,
          ...(this.listed.rawModels.length === 0 ? { rawModels: parsed } : {}),
          ...(!this.listed.currentModel && defaultEntry ? { currentModel: defaultEntry.id } : {}),
        }
        return true
      }
    } catch {
      // Ignore CLI listing failure; callers may fall back to session probe
    }
    return false
  }

  /**
   * Single deduplicated disposable `session/new` probe shared by both `probeCatalogIfNeeded()`
   * and `probeCommandsIfNeeded()`: gathers real runtime models, default model/effort, native modes,
   * and `available_commands_update` in ONE roundtrip, then cleans up the probe session via
   * `session/delete`, `session/close` + `discardProbeSession`, or an isolated temp `--session-dir`.
   */
  private probeDisposableSession(cwd?: string, opts?: { bypassCache?: boolean }): Promise<void> {
    if (!this.canProbeDisposableSession()) return Promise.resolve()
    if (
      !opts?.bypassCache
      && this.listed.models.length > 0
      && (this.cachedCommands.length > 0 || this.cachedModes.length > 0)
      && Date.now() - this.sessionProbedAt < CATALOG_CACHE_TTL_MS
    ) {
      return Promise.resolve()
    }
    if (this.sessionProbing && !opts?.bypassCache) return this.sessionProbing
    const run = this.doProbeDisposableSession(cwd).finally(() => {
      if (this.sessionProbing === run) this.sessionProbing = undefined
      this.sessionProbedAt = Date.now()
    })
    this.sessionProbing = run
    return run
  }

  private async runIsolatedProbeSession(cwd?: string): Promise<boolean> {
    const agentSpec = this.opts.agentSpec
    if (!agentSpec?.probeSessionArgs) return false
    const needsTempDir = this.probeArgsNeedTempDir(agentSpec.probeSessionArgs)
    if (this.opts.remote && needsTempDir) return false

    const launchSpec = this.effectiveLaunchSpec()
    const env = this.buildSpawnEnv(launchSpec)
    let bin: string | undefined
    let tempSessionDir: string | undefined
    let probeCwd: string
    if (this.opts.remote) {
      bin = await resolveRemoteAcpBinary(launchSpec.command, this.opts)
      if (!bin) return false
      probeCwd = cwd ?? this.opts.defaultCwd ?? '/'
    } else {
      bin = await resolveLocalAcpBinaryAsync(launchSpec.command, this.opts, launchSpec.env)
      if (!bin) return false
      tempSessionDir = mkdtempSync(join(tmpdir(), 'aa-acp-sess-'))
      probeCwd = cwd ?? this.opts.defaultCwd ?? tempSessionDir
    }

    const probeExtraArgs = agentSpec.probeSessionArgs(tempSessionDir ?? '')
    const primaryBaseArgs = this.resolveAttemptBaseArgs(launchSpec, env, this.useFallbackArgs)
    const fallbackBaseArgs = !this.useFallbackArgs ? this.resolveAttemptBaseArgs(launchSpec, env, true) : undefined
    let attemptBaseArgs = primaryBaseArgs
    let usedFallbackAttempt = false
    let fallbackErrText: string | undefined

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        let proc: SupervisedProcess | undefined
        let rpc: AcpJsonRpcPeer | undefined
        let timer: NodeJS.Timeout | undefined
        let isolatedProbeId: string | undefined
        let initCompleted = false
        let probeStderr = ''
        const fullArgs = mergeProbeArgs(attemptBaseArgs, probeExtraArgs)
        try {
          if (this.opts.remote) {
            proc = this.opts.remote.spawn({
              command: bin,
              args: fullArgs,
              ...(probeCwd ? { cwd: probeCwd } : {}),
              env,
            })
          } else {
            const launch = resolveSpawnLaunch(bin, fullArgs)
            const preserveEnv = collectExplicitPreservedEnv(launchSpec.env, launch.env)
            proc = spawnSupervisedProcess({
              command: launch.file,
              args: launch.args,
              cwd: probeCwd,
              env: launch.env ? { ...env, ...launch.env } : env,
              lifetime: 'one-shot',
              closeRequest: 'stdin-end-and-sigterm',
              direct: this.opts.directSpawn ?? false,
              ...(launch.options?.windowsVerbatimArguments !== undefined
                ? { windowsVerbatimArguments: launch.options.windowsVerbatimArguments }
                : {}),
              ...(preserveEnv ? { preserveEnv } : {}),
            })
          }
          const stdout = proc.child.stdout
          const stdin = proc.child.stdin
          if (!stdout || !stdin) return false
          proc.child.stderr?.setEncoding('utf8')
          proc.child.stderr?.on('data', (chunk: string) => {
            probeStderr = (probeStderr + chunk).slice(-8_192)
          })
          let capturedCmds: SlashCommandDecl[] | undefined
          let resolveCmds: (() => void) | undefined
          rpc = new AcpJsonRpcPeer(stdout, stdin, {
            onNotification: (method, params) => {
              if (method !== 'session/update' || !isRec(params) || !isRec(params['update'])) return
              const u = params['update']
              if (u['sessionUpdate'] === 'available_commands_update') {
                capturedCmds = normalizeAcpCommands(u['availableCommands'], this.opts.dialect?.withheldCommands)
                resolveCmds?.()
              }
            },
            onRequest: () => Promise.resolve({ outcome: { outcome: 'cancelled' } }),
            onOtherLine: (line, truncated) => this.recordOtherStdoutLine(line, truncated),
          })
          const activeRpc = rpc
          proc.child.on('exit', (code) => {
            activeRpc.close(new Error(`ACP probe exited${code === null ? '' : ` (${String(code)})`}`))
          })
          proc.child.on('error', (e) => {
            activeRpc.close(new Error(`ACP probe failed to start: ${e.message}`))
          })
          const initTimeoutMs = this.opts.remote ? 25_000 : 12_000
          const newSessionTimeoutMs = this.opts.remote ? 25_000 : 18_000
          const initReply = (await rpc.request('initialize', {
            protocolVersion: 1,
            clientCapabilities: this.buildClientCapabilities(),
            clientInfo: agentSpec.clientInfo ?? { name: 'anywhereai-node', version: '1' },
          }, { timeoutMs: initTimeoutMs })) as Record<string, unknown> | undefined
          initCompleted = true
          if (usedFallbackAttempt) {
            this.latchFallbackArgs(attemptBaseArgs, fallbackErrText)
          }

          // Extract sessionCaps locally without clobbering live `AcpHost` runtime probes (e.g. CodeBuddy `steerSupported`).
          // Only populate initial capabilities when the main host has never been initialized yet, preserving any runtime probes.
          const initCapsRaw = isRec(initReply?.['agentCapabilities'])
            ? initReply!['agentCapabilities']
            : isRec(initReply?.['agent_capabilities'])
              ? initReply!['agent_capabilities']
              : undefined
          const sessCaps = isRec(initCapsRaw?.['sessionCapabilities'])
            ? initCapsRaw!['sessionCapabilities']
            : isRec(initCapsRaw?.['session_capabilities'])
              ? initCapsRaw!['session_capabilities']
              : undefined
          if (!this.isPeerAlive() && this.initCapabilities === undefined) {
            this.applyInitializeCapabilities(initReply, { preserveRuntimeProbes: true })
          }
          this.rememberModels(initReply)

          const authMethodsRaw = initReply?.['authMethods']
          const advertisedAuth = Array.isArray(authMethodsRaw)
            ? authMethodsRaw.map((a) => (isRec(a) && typeof a['id'] === 'string' ? a['id'] : '')).filter(Boolean)
            : []
          const triedAuth = new Set<string>()
          const preferredAuth = this.opts.dialect?.pickAuthMethod?.(advertisedAuth, env)
          if (preferredAuth) {
            triedAuth.add(preferredAuth)
            await rpc.request('authenticate', { methodId: preferredAuth }, { timeoutMs: 15_000 }).catch(() => undefined)
          }

          let reply: Record<string, unknown> | undefined
          try {
            reply = (await rpc.request('session/new', { cwd: probeCwd, mcpServers: [] }, { timeoutMs: newSessionTimeoutMs })) as Record<string, unknown> | undefined
          } catch (newErr) {
            if (
              newErr instanceof AcpRpcError
              && newErr.code === -32000
              && this.opts.dialect?.nonAuthServerError?.({ code: newErr.code, message: newErr.message, data: newErr.data }) !== true
            ) {
              const nextAuth = advertisedAuth.find((id) => !triedAuth.has(id))
              if (nextAuth) {
                triedAuth.add(nextAuth)
                await rpc.request('authenticate', { methodId: nextAuth }, { timeoutMs: 15_000 })
                reply = (await rpc.request('session/new', { cwd: probeCwd, mcpServers: [] }, { timeoutMs: newSessionTimeoutMs })) as Record<string, unknown> | undefined
              } else {
                throw newErr
              }
            } else {
              throw newErr
            }
          }

          this.rememberModels(reply)
          const config = configOptionsOf(reply?.['configOptions'])
          const { availableModes } = parseAcpModes(reply, config)
          if (availableModes.length > 0) this.cachedModes = appendDialectFullAccessMode(availableModes, this.opts.dialect)
          isolatedProbeId = typeof reply?.['sessionId'] === 'string' && reply['sessionId'] ? reply['sessionId'] : undefined
          if (!capturedCmds) {
            await new Promise<void>((resolve) => {
              resolveCmds = resolve
              timer = setTimeout(resolve, 800)
              timer.unref()
            })
            clearTimeout(timer)
          }
          if (capturedCmds && capturedCmds.length > 0) this.cachedCommands = capturedCmds
          if (isolatedProbeId) {
            if (sessCaps?.['delete']) {
              await rpc.request('session/delete', { sessionId: isolatedProbeId }, { timeoutMs: 5_000 }).catch(() => undefined)
            } else if (sessCaps?.['close']) {
              await rpc.request('session/close', { sessionId: isolatedProbeId }, { timeoutMs: 5_000 }).catch(() => undefined)
            }
          }
          return this.listed.models.length > 0
            || (agentSpec.modelDiscovery === 'none' && (this.cachedCommands.length > 0 || this.cachedModes.length > 0))
        } catch (err) {
          clearTimeout(timer)
          const errText = `${probeStderr}\n${err instanceof Error ? err.message : String(err)}`
          if (!initCompleted && attempt === 0 && !this.useFallbackArgs && isUnknownCliFlagOrSubcommand(errText) && fallbackBaseArgs) {
            if (JSON.stringify(fallbackBaseArgs) !== JSON.stringify(attemptBaseArgs)) {
              attemptBaseArgs = fallbackBaseArgs
              usedFallbackAttempt = true
              fallbackErrText = errText
              continue
            }
          }
          return false
        } finally {
          rpc?.close()
          if (proc) await proc.stop({ immediate: true }).catch(() => undefined)
          if (isolatedProbeId && agentSpec.discardProbeSession) {
            await agentSpec.discardProbeSession({
              sessionId: isolatedProbeId,
              homeDir: this.opts.remote ? (this.opts.defaultCwd ?? '/') : this.resolveHomeDir(),
              ...(bin ? { commandBin: bin } : {}),
              env,
              ...(this.opts.remote ? { remote: this.opts.remote } : {}),
            }).catch(() => undefined)
          }
        }
      }
      return false
    } finally {
      if (tempSessionDir) rmSync(tempSessionDir, { recursive: true, force: true })
    }
  }

  /**
   * Non-destructive catalog/modes/commands probe via an existing session (`session/list` + `session/resume` + `session/close`).
   * Creates zero new conversations, adds zero summary DB rows, and reuses the configured authenticated ACP host
   * (essential on headless Linux / SSH hosts where `~/.gemini/antigravity` is signed in while `antigravity-cli` is not).
   */
  private async probeExistingSession(): Promise<boolean> {
    if (this.retired) return false
    let resumedId: string | undefined
    let timer: NodeJS.Timeout | undefined
    try {
      const rpc = await this.ensure()
      if (!this.listAdvertised || !this.resumeAdvertised) return false
      const listReply = (await rpc.request('session/list', {}, { timeoutMs: 15_000 })) as { sessions?: unknown[] } | undefined
      const rawItems = Array.isArray(listReply?.sessions) ? listReply.sessions : []
      const activeIds = new Set([...this.sessions].filter((s) => !s.dead && s.acpId).map((s) => s.acpId!))
      const candidates: Array<{ id: string; cwd?: string }> = []
      for (const raw of rawItems) {
        if (!isRec(raw)) continue
        const id = typeof raw['sessionId'] === 'string' ? raw['sessionId'] : typeof raw['id'] === 'string' ? raw['id'] : undefined
        if (!id || activeIds.has(id)) continue
        const itemCwd = normalizeImportedCwd(raw['cwd'])
        candidates.push({ id, ...(itemCwd ? { cwd: itemCwd } : {}) })
        if (candidates.length >= 2) break
      }
      if (candidates.length === 0) return false

      for (const cand of candidates) {
        let reply: Record<string, unknown> | undefined
        try {
          const resumeCwd = cand.cwd ?? this.opts.defaultCwd ?? (this.opts.remote ? '/' : process.cwd())
          reply = (await rpc.request(
            'session/resume',
            { sessionId: cand.id, cwd: resumeCwd, mcpServers: [] },
            { timeoutMs: 20_000 },
          )) as Record<string, unknown> | undefined
          resumedId = typeof reply?.['sessionId'] === 'string' && reply['sessionId'] ? reply['sessionId'] : cand.id
        } catch {
          continue
        }
        try {
          this.rememberModels(reply)
          const config = configOptionsOf(reply?.['configOptions'])
          const { availableModes } = parseAcpModes(reply, config)
          if (availableModes.length > 0) this.cachedModes = appendDialectFullAccessMode(availableModes, this.opts.dialect)
          if (resumedId) {
            const early = this.earlySessionCommands.get(resumedId)
            this.earlySessionCommands.delete(resumedId)
            if (early && early.length > 0) {
              this.cachedCommands = early
            } else {
              const cap: { commands?: SlashCommandDecl[]; resolve?: () => void } = {}
              const arrived = new Promise<void>((resolve) => {
                cap.resolve = resolve
                timer = setTimeout(resolve, 800)
                timer.unref()
              })
              this.commandProbeCaptures.set(resumedId, cap)
              await arrived
              clearTimeout(timer)
              this.commandProbeCaptures.delete(resumedId)
              if (cap.commands && cap.commands.length > 0) {
                this.cachedCommands = cap.commands
              }
            }
          }
          if (this.listed.models.length > 0) return true
        } finally {
          clearTimeout(timer)
          if (resumedId) {
            this.commandProbeCaptures.delete(resumedId)
            if (this.closeAdvertised && ![...this.sessions].some((s) => s.acpId === resumedId && !s.dead)) {
              await rpc.request('session/close', { sessionId: resumedId }, { timeoutMs: 5_000 }).catch(() => undefined)
            }
            resumedId = undefined
          }
        }
      }
      return this.listed.models.length > 0
    } catch (err) {
      if (!this.hasActiveWork() && isAcpAuthError(err, this.opts.dialect)) {
        await this.close().catch(() => undefined)
      }
      return false
    } finally {
      clearTimeout(timer)
      if (resumedId) this.commandProbeCaptures.delete(resumedId)
      this.scheduleIdleReclaim()
    }
  }

  private async runMainDisposableSession(cwd?: string): Promise<void> {
    if (this.retired) return
    const agentSpec = this.opts.agentSpec
    let probeId: string | undefined
    let tempCwd: string | undefined
    let timer: NodeJS.Timeout | undefined
    try {
      const rpc = await this.ensure()
      let effectiveCwd = cwd ?? this.opts.defaultCwd
      if (!effectiveCwd) {
        if (this.opts.remote) {
          effectiveCwd = '/'
        } else {
          tempCwd = mkdtempSync(join(tmpdir(), 'aa-acp-probe-'))
          effectiveCwd = tempCwd
        }
      }
      const reply = (await rpc.request(
        'session/new',
        { cwd: effectiveCwd, mcpServers: [] },
        { timeoutMs: 25_000 },
      )) as Record<string, unknown> | undefined
      this.rememberModels(reply)
      const config = configOptionsOf(reply?.['configOptions'])
      const { availableModes } = parseAcpModes(reply, config)
      if (availableModes.length > 0) this.cachedModes = appendDialectFullAccessMode(availableModes, this.opts.dialect)
      probeId = typeof reply?.['sessionId'] === 'string' && reply['sessionId'] ? reply['sessionId'] : undefined
      if (probeId) {
        const early = this.earlySessionCommands.get(probeId)
        this.earlySessionCommands.delete(probeId)
        if (early && early.length > 0) {
          this.cachedCommands = early
        } else {
          const cap: { commands?: SlashCommandDecl[]; resolve?: () => void } = {}
          const arrived = new Promise<void>((resolve) => {
            cap.resolve = resolve
            timer = setTimeout(resolve, 800)
            timer.unref()
          })
          this.commandProbeCaptures.set(probeId, cap)
          await arrived
          clearTimeout(timer)
          this.commandProbeCaptures.delete(probeId)
          if (cap.commands && cap.commands.length > 0) {
            this.cachedCommands = cap.commands
          }
        }
        if (this.deleteAdvertised) {
          await rpc.request('session/delete', { sessionId: probeId }, { timeoutMs: 10_000 }).catch(() => undefined)
        } else if (this.closeAdvertised) {
          await rpc.request('session/close', { sessionId: probeId }, { timeoutMs: 10_000 }).catch(() => undefined)
        }
        if (agentSpec?.discardProbeSession) {
          const bin = this.opts.remote ? this.lastRemoteBin : this.lastLocalBin
          await agentSpec.discardProbeSession({
            sessionId: probeId,
            homeDir: this.opts.remote ? (this.opts.defaultCwd ?? '/') : this.resolveHomeDir(),
            ...(bin ? { commandBin: bin } : {}),
            env: this.effectiveEnv(),
            ...(this.opts.remote ? { remote: this.opts.remote } : {}),
          }).catch(() => undefined)
        }
      }
    } catch (err) {
      clearTimeout(timer)
      if (probeId) this.commandProbeCaptures.delete(probeId)
      if (!this.hasActiveWork() && isAcpAuthError(err, this.opts.dialect)) {
        await this.close().catch(() => undefined)
      }
    } finally {
      if (tempCwd) rmSync(tempCwd, { recursive: true, force: true })
      this.scheduleIdleReclaim()
    }
  }

  private async doProbeDisposableSession(cwd?: string): Promise<void> {
    if (this.retired) return
    const agentSpec = this.opts.agentSpec
    const launchSpec = this.effectiveLaunchSpec()
    const probeOverridesAppData = Boolean(
      agentSpec?.probeSessionArgs
      && agentSpec.probeSessionArgs('__AA_PROBE__').some((a) => a === '--app-data-dir' || a.startsWith('--app-data-dir=')),
    )
    const baseHasExplicitAppData = (launchSpec.args ?? []).some((a) => a === '--app-data-dir' || a.startsWith('--app-data-dir='))
    const preferExistingFirst = Boolean(this.opts.remote && probeOverridesAppData && baseHasExplicitAppData)

    // 1. On remote hosts where an isolated probe would switch away from the configured `--app-data-dir`,
    //    try a zero-pollution `session/list` + `session/resume` + `session/close` on the configured ACP host first.
    if (preferExistingFirst) {
      if (await this.probeExistingSession()) return
    }

    // 2. Try isolated probe args when available (`--no-session-persistence`, `--session-dir <tmp>`, `--app-data-dir antigravity-cli`).
    if (agentSpec?.probeSessionArgs) {
      if (await this.runIsolatedProbeSession(cwd)) return
    }

    // 3. If the isolated probe did not yield models (e.g. headless Linux where only `~/.gemini/antigravity` is signed in,
    //    or remote host without isolated probe), try zero-pollution `session/list` + `session/resume` + `session/close`
    //    on the main configured ACP host before creating a disposable session.
    if (!preferExistingFirst) {
      if (await this.probeExistingSession()) return
    }

    // 4. Final fallback: disposable `session/new` on the main configured ACP host, cleaned up via
    //    `session/delete` / `session/close` + `discardProbeSession` (both local and remote).
    if (agentSpec?.keepsEverySession && !agentSpec.discardProbeSession) {
      return
    }
    await this.runMainDisposableSession(cwd)
  }

  private async computeCurrentCatalogStamp(): Promise<string> {
    const launchSpec = this.effectiveLaunchSpec()
    const activeSpec = this.opts.agentSpec ?? this.baseAgentSpec
    const binPath = this.opts.remote
      ? undefined
      : (this.spawnedBinPath ?? this.detectedBinPath ?? this.lastLocalBin ?? resolveLocalAcpBinary(launchSpec.command, this.opts, launchSpec.env))
    return computeCatalogInputStamp({
      ...(binPath ? { binPath } : {}),
      ...(launchSpec.env ? { env: launchSpec.env } : {}),
      extra: `${this.effectiveVersion() ?? ''}|${activeSpec?.modelDiscovery ?? ''}|${(activeSpec?.modelListArgs ?? []).join('\0')}`,
    })
  }

  async probeCatalogIfNeeded(opts?: { bypassCache?: boolean }): Promise<void> {
    const bypass = opts?.bypassCache === true
    const nextStamp = await this.computeCurrentCatalogStamp().catch(() => undefined)
    const stampChanged = Boolean(this.catalogInputStamp && nextStamp && nextStamp !== this.catalogInputStamp)
    if (bypass || stampChanged) {
      this.catalogProbedAt = 0
      this.sessionProbedAt = 0
    }
    if (!bypass && !stampChanged && this.listed.models.length > 0 && Date.now() - this.catalogProbedAt < CATALOG_CACHE_TTL_MS) {
      if (nextStamp && !this.catalogInputStamp) this.catalogInputStamp = nextStamp
      return
    }
    if (!bypass && !stampChanged && this.listed.models.length > 0) {
      // Stale-while-revalidate: serve already-discovered runtime models immediately and refresh in the background
      // so a slow/transient re-probe never blocks the UI or causes DeviceNode's 25 s timeout to degrade to `[]`.
      if (!this.catalogProbing) {
        this.catalogProbing = this.doProbeCatalog({ bypassCache: false })
          .catch(() => undefined)
          .finally(() => {
            this.catalogProbing = undefined
            this.catalogProbedAt = Date.now()
            if (nextStamp) this.catalogInputStamp = nextStamp
          })
      }
      return
    }
    if (this.catalogProbing && !bypass) return this.catalogProbing
    const run = this.doProbeCatalog({ bypassCache: bypass || stampChanged }).finally(() => {
      if (this.catalogProbing === run) this.catalogProbing = undefined
      this.catalogProbedAt = Date.now()
      if (nextStamp) this.catalogInputStamp = nextStamp
    })
    this.catalogProbing = run
    return run
  }

  private async doProbeCatalog(opts?: { bypassCache?: boolean }): Promise<void> {
    if (this.retired) return
    const bypass = opts?.bypassCache === true
    const agentSpec = this.opts.agentSpec
    // Generic disposable probes may touch a personal app-data directory or session history.
    // An isolated Bot may only list models under its own environment and app-data directory.
    if (this.opts.isolatedBotRuntime && this.isAntigravity()) {
      await this.probeCommandModels()
      return
    }
    const strategy = agentSpec?.modelDiscovery ?? 'initialize'
    if (strategy === 'none') return

    if (strategy === 'command') {
      const ok = await this.probeCommandModels()
      if (ok) return
      if (agentSpec?.fallbackSessionDiscovery && this.canProbeDisposableSession()) {
        await this.probeDisposableSession(undefined, { bypassCache: bypass })
      }
      return
    }

    if (strategy === 'initialize') {
      let refreshedViaInitRpc = false
      try {
        if (bypass && !this.hasActiveWork() && this.isPeerAlive() && !this.opts.dialect?.probeInitializeCatalog) {
          await this.close().catch(() => undefined)
        }
        const rpc = await this.ensure()
        if (bypass && this.opts.dialect?.probeInitializeCatalog) {
          const initCat = await this.opts.dialect.probeInitializeCatalog(this.initCapabilities, rpc).catch((err) => {
            const msg = (err instanceof Error ? err.message : String(err)).slice(0, 160)
            this.recordDiagnostic(
              'acp_init_catalog_failed',
              'warn',
              `${this.displayName()} initialize catalog refresh failed: ${msg}`,
              { phase: 'refresh', reason: msg },
            )
            return undefined
          })
          if (initCat && initCat.models.length > 0) {
            this.hasPerModelEfforts = initCat.models.some((m) => Array.isArray(m.efforts) && m.efforts.length > 0)
            this.listed = {
              ...this.listed,
              models: initCat.models,
              rawModels: initCat.models,
              ...(initCat.model ? { currentModel: initCat.model } : {}),
              ...(initCat.effort ? { currentEffort: initCat.effort } : {}),
            }
            refreshedViaInitRpc = true
          }
        }
        this.scheduleIdleReclaim()
      } catch (err) {
        const msg = (err instanceof Error ? err.message : String(err)).slice(0, 160)
        this.recordDiagnostic(
          'acp_catalog_probe_failed',
          'warn',
          `${this.displayName()} catalog ensure() failed: ${msg}`,
          { strategy: 'initialize', reason: msg },
        )
      }
      if ((this.listed.models.length === 0 || (bypass && !refreshedViaInitRpc)) && agentSpec?.modelListArgs && agentSpec.modelListArgs.length > 0) {
        const ok = await this.probeCommandModels()
        if (ok) refreshedViaInitRpc = true
      }
      if ((this.listed.models.length === 0 || (bypass && !refreshedViaInitRpc)) && agentSpec?.fallbackSessionDiscovery && this.canProbeDisposableSession()) {
        await this.probeDisposableSession(undefined, { bypassCache: bypass })
      }
      // If an initialize-only CLI (e.g. Cursor) returned no models (such as before `cursor-agent login`) and
      // no session is open, release the unauthenticated child process immediately so signing in takes effect right away.
      if (this.listed.models.length === 0 && !this.hasActiveWork() && this.opts.dialect?.probeInitializeCatalog) {
        await this.close().catch(() => undefined)
      }
      return
    }

    if (strategy === 'session') {
      const prevProbedAt = this.sessionProbedAt
      if (this.canProbeDisposableSession()) {
        await this.probeDisposableSession(undefined, { bypassCache: bypass })
      }
      if ((this.listed.models.length === 0 || (bypass && this.sessionProbedAt === prevProbedAt)) && agentSpec?.modelListArgs && agentSpec.modelListArgs.length > 0) {
        await this.probeCommandModels()
      }
    }
  }

  private byAcpId(id: unknown): AcpSession | undefined {
    for (const s of this.sessions) if (s.acpId === id) return s
    return undefined
  }

  async setOption(s: AcpSession, category: string, value: string): Promise<void> {
    const rpc = this.peer()
    const isEffort = EFFORT_OPTION_KEY_SET.has(category)
    const option = isEffort
      ? (findEffortOption(s.config) ?? (s.config.length === 0 ? findEffortOption(this.listed.config) : undefined))
      : findOption(s.config, category)
    const setConfigOption = async (configId: string, val: string): Promise<void> => {
      const reply = (await rpc.request(
        'session/set_config_option',
        { sessionId: s.acpId, configId, value: val },
        { timeoutMs: 15_000 },
      )) as Record<string, unknown> | undefined
      const next = configOptionsOf(reply?.['configOptions'])
      if (next.length > 0) {
        s.config = next
        this.listed.config = next
      }
    }
    if (option === undefined && category === 'model') {
      try {
        await rpc.request('session/set_model', { sessionId: s.acpId, modelId: value }, { timeoutMs: 15_000 })
      } catch (err) {
        if (!isAcpMethodOrParamUnsupported(err) || isAcpTransportOrAuthError(err, this.opts.dialect)) throw err
        try {
          await setConfigOption('model', value)
        } catch {
          throw err
        }
      }
      return
    }
    if (option === undefined && category === 'mode') {
      try {
        await rpc.request('session/set_mode', { sessionId: s.acpId, modeId: value }, { timeoutMs: 15_000 })
      } catch (err) {
        if (!isAcpMethodOrParamUnsupported(err) || isAcpTransportOrAuthError(err, this.opts.dialect)) throw err
        try {
          await setConfigOption('mode', value)
        } catch {
          throw err
        }
      }
      return
    }
    let effectiveValue = value
    if (category === 'model' && option !== undefined && !this.opts.dialect?.resolveWireModel) {
      const split = parseCompositeModelEffort(value, s.config)
      if (split && (!option.options || option.options.length === 0 || option.options.some((o) => o.value === split.baseModel))) {
        effectiveValue = split.baseModel
      }
    }
    const configId = option?.id ?? (isEffort ? (this.opts.dialect?.effortConfigId ?? category) : category)
    try {
      await setConfigOption(configId, effectiveValue)
    } catch (err) {
      if (!isAcpMethodOrParamUnsupported(err) || isAcpTransportOrAuthError(err, this.opts.dialect)) throw err
      if (category === 'model') {
        try {
          await rpc.request('session/set_model', { sessionId: s.acpId, modelId: effectiveValue }, { timeoutMs: 15_000 })
          return
        } catch {
          throw err
        }
      }
      if (category === 'mode') {
        try {
          await rpc.request('session/set_mode', { sessionId: s.acpId, modeId: effectiveValue }, { timeoutMs: 15_000 })
          return
        } catch {
          throw err
        }
      }
      throw err
    }
  }

  modeConfigId(): string {
    return this.opts.dialect?.permissionModes?.configId?.trim() || 'mode'
  }

  usesSeparatePermissionConfig(): boolean {
    const id = this.modeConfigId()
    return Boolean(id && id !== 'mode')
  }

  private advertisedWireModeIds(s: AcpSession): Set<string> {
    const out = new Set<string>()
    const fullMode = this.opts.dialect?.fullAccessMode
    const syntheticFullId = fullMode && fullMode.wireModeId !== fullMode.id ? fullMode.id : undefined
    for (const m of s.availableModes) {
      if (m.id && m.id !== syntheticFullId) out.add(m.id)
    }
    const modeOpt = findOption(s.config, this.modeConfigId())
    for (const opt of modeOpt?.options ?? []) {
      const id = opt.value.trim()
      if (id && id !== syntheticFullId) out.add(id)
    }
    return out
  }

  private orderWireModeCandidates(s: AcpSession, rawCandidates: readonly (string | undefined)[]): string[] {
    const unique: string[] = []
    for (const raw of rawCandidates) {
      const clean = typeof raw === 'string' ? raw.trim() : ''
      if (clean && !unique.includes(clean)) unique.push(clean)
    }
    if (unique.length <= 1) return unique
    const advertised = this.advertisedWireModeIds(s)
    if (advertised.size === 0) return unique
    const matching = unique.filter((id) => advertised.has(id))
    return matching.length > 0 ? matching : unique
  }

  private resolveFullAccessWireCandidates(s: AcpSession): string[] {
    const fullMode = this.opts.dialect?.fullAccessMode
    const mapping = this.opts.dialect?.permissionModes
    const ordered = this.orderWireModeCandidates(s, [
      fullMode?.wireModeId,
      mapping?.full,
      ...(fullMode?.fallbackWireModeIds ?? []),
    ])
    return ordered.length > 0 ? ordered : ['default']
  }

  private resolvePermissionWireCandidates(s: AcpSession, tier: PermissionTier): string[] {
    const mapping = this.opts.dialect?.permissionModes
    const fullMode = this.opts.dialect?.fullAccessMode
    if (tier === 'full' && fullMode) {
      return this.resolveFullAccessWireCandidates(s)
    }
    // For Antigravity `write`: isolated Bots prefer `accept-edits` so shell commands still traverse
    // `session/request_permission` (falling back to `auto`/`default`); ordinary sessions prefer `auto`
    // and fall back to `accept-edits`/`default` when `auto` is unavailable (no OS terminal sandbox / rollout).
    if (this.isAntigravity() && tier === 'write') {
      const raw = s.botRuntime
        ? ['accept-edits', mapping?.write, 'default']
        : [mapping?.write, 'accept-edits', 'default']
      return this.orderWireModeCandidates(s, raw)
    }
    const mapped = mapping?.[tier]
    return mapped ? [mapped] : []
  }

  private async sendModeIdWire(
    s: AcpSession,
    wireModeId: string,
    opts?: { preferConfigOption?: boolean; isInteractionMode?: boolean },
  ): Promise<void> {
    const rpc = this.peer()
    const configId = this.modeConfigId()
    const modeOpt = findOption(s.config, configId)
    const setConfigOption = async (targetConfigId: string): Promise<void> => {
      const opt = targetConfigId === configId ? modeOpt : findOption(s.config, targetConfigId)
      const reply = (await rpc.request(
        'session/set_config_option',
        { sessionId: s.acpId, configId: opt?.id ?? targetConfigId, value: wireModeId },
        { timeoutMs: 15_000 },
      )) as Record<string, unknown> | undefined
      const next = configOptionsOf(reply?.['configOptions'])
      if (next.length > 0) {
        s.config = next
        this.listed.config = next
      }
    }
    const setMode = async (): Promise<void> => {
      await rpc.request('session/set_mode', { sessionId: s.acpId, modeId: wireModeId }, { timeoutMs: 15_000 })
    }
    const canFallback = (err: unknown): boolean =>
      isAcpMethodOrParamUnsupported(err) && !isAcpTransportOrAuthError(err, this.opts.dialect)

    // Dialects with a separate permission config option (`configId !== 'mode'`, e.g. Copilot `allow_all`
    // or MiniMax Code `permissionMode`) keep interaction modes (`plan`/`default`/`code`) on `session/set_mode`,
    // NEVER writing interaction modes into the permission config option.
    if (opts?.isInteractionMode === true && (this.opts.dialect?.useSetModeForInteraction === true || configId !== 'mode')) {
      try {
        await setMode()
      } catch (err) {
        if (!canFallback(err)) throw err
        try {
          await setConfigOption('mode')
        } catch {
          throw err
        }
      }
      return
    }

    if (configId !== 'mode') {
      // Non-'mode' permission config options (e.g. Copilot `allow_all: 'on'|'off'`, MiniMax `permissionMode`)
      // carry config values, NOT interaction mode IDs — NEVER fall back to `session/set_mode`.
      await setConfigOption(configId)
      return
    }

    const preferConfig = Boolean(opts?.preferConfigOption && modeOpt !== undefined)
      || (!opts?.preferConfigOption && s.availableModes.length === 0 && modeOpt !== undefined)
    if (preferConfig) {
      try {
        await setConfigOption('mode')
      } catch (err) {
        if (!canFallback(err)) throw err
        try {
          await setMode()
        } catch {
          throw err
        }
      }
      return
    }
    try {
      await setMode()
    } catch (err) {
      if (!canFallback(err)) throw err
      try {
        await setConfigOption('mode')
      } catch {
        throw err
      }
    }
  }

  async applyPermissionMode(s: AcpSession, tier: PermissionTier): Promise<{ deferred: boolean }> {
    const prevMode = s.mode
    s.mode = tier
    const mapping = this.opts.dialect?.permissionModes
    const fullMode = this.opts.dialect?.fullAccessMode
    const separatePermConfig = this.modeConfigId() !== 'mode'
    if (!mapping && !(tier === 'full' && fullMode)) {
      s.deferredTier = undefined
      s.fullAccessWireModeId = undefined
      if (tier === 'full' && this.opts.dialect?.autoApproveInFullMode !== true) {
        s.fullModeWarned = true
        s.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_ACP_FULL_MODE_UNSUPPORTED', text: 'This ACP agent has no permission-mode mapping: full access cannot be forwarded, so approval cards keep appearing. Pick a mode the agent advertises.' })
      }
      return { deferred: false }
    }
    const isFullWithSynthetic = Boolean(tier === 'full' && fullMode)
    const wireCandidates = this.resolvePermissionWireCandidates(s, tier)
    const primaryWireMode = wireCandidates[0]
    if (!primaryWireMode) {
      s.deferredTier = undefined
      if (!separatePermConfig) s.deferredModeId = undefined
      const leavingSyntheticFull = Boolean(!isFullWithSynthetic && fullMode && s.modeId === fullMode.id)
      if (leavingSyntheticFull) {
        const fallbackRealWire = s.fullAccessWireModeId && s.fullAccessWireModeId !== fullMode!.id ? s.fullAccessWireModeId : undefined
        s.modeId = tier === 'read' && s.botRuntime ? undefined : fallbackRealWire
        s.planMode = isPlanModeId(s.modeId)
        s.fullAccessWireModeId = undefined
      } else if (!isFullWithSynthetic) {
        s.fullAccessWireModeId = undefined
      }
      s.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_ACP_MODE_UNSUPPORTED', text: `This ACP agent has no native mode for the "${tier}" tier; the session keeps its current mode and the platform still applies the tier where it can.` })
      s.emitter.emit({
        kind: 'mode_changed',
        ...(leavingSyntheticFull && s.modeId !== undefined ? { modeId: s.modeId } : {}),
        ...(leavingSyntheticFull ? { planMode: s.planMode } : {}),
        permissionMode: tier,
      })
      return { deferred: false }
    }
    const prevModeId = s.modeId
    const prevPlan = s.planMode
    const prevFullWireModeId = s.fullAccessWireModeId
    for (const wireModeId of wireCandidates) {
      const logicalModeId = isFullWithSynthetic ? fullMode!.id : wireModeId
      if (isFullWithSynthetic && !separatePermConfig) {
        s.modeId = logicalModeId
        s.planMode = isPlanModeId(logicalModeId)
        s.fullAccessWireModeId = wireModeId
      } else if (isFullWithSynthetic) {
        s.fullAccessWireModeId = wireModeId
      }
      try {
        await this.sendModeIdWire(s, wireModeId, { preferConfigOption: true })
        s.deferredTier = undefined
        if (!separatePermConfig) {
          s.deferredModeId = undefined
          s.modeId = logicalModeId
          s.planMode = isPlanModeId(logicalModeId)
          s.fullAccessWireModeId = isFullWithSynthetic ? wireModeId : undefined
          s.emitter.emit({ kind: 'mode_changed', modeId: logicalModeId, planMode: s.planMode, permissionMode: tier })
        } else {
          // Separate permission config (`allow_all` / `permissionMode`): preserve interaction `modeId` & `planMode`!
          s.fullAccessWireModeId = isFullWithSynthetic ? wireModeId : undefined
          s.emitter.emit({
            kind: 'mode_changed',
            ...(s.modeId !== undefined ? { modeId: s.modeId } : {}),
            planMode: s.planMode,
            permissionMode: tier,
          })
        }
        return { deferred: false }
      } catch (err) {
        const errCode = (err as { code?: unknown } | undefined)?.code
        const errMsg = err instanceof Error ? err.message : String(err)
        if (
          s.running
          && this.opts.dialect?.modeChangeBusy?.({ ...(typeof errCode === 'number' ? { code: errCode } : {}), message: errMsg }) === true
        ) {
          s.deferredTier = tier
          if (!separatePermConfig) s.deferredModeId = undefined
          s.mode = prevMode
          s.modeId = prevModeId
          s.planMode = prevPlan
          s.fullAccessWireModeId = prevFullWireModeId
          s.emitter.emit({
            kind: 'notice',
            tone: 'info',
            code: 'E_ACP_MODE_DEFERRED',
            text: `Permission mode switch to "${tier}" was deferred until the current turn finishes.`,
          })
          return { deferred: true }
        }
        if (isAcpTransportOrAuthError(err, this.opts.dialect)) {
          s.mode = prevMode
          s.modeId = prevModeId
          s.planMode = prevPlan
          s.fullAccessWireModeId = prevFullWireModeId
          throw err
        }
      }
    }
    s.deferredTier = undefined
    // Non-transport rejection on all wire candidates: never retain synthetic fullAccessMode (e.g. `turbo`)
    // when downgrading away from `full`, or isolated Bot permission checks would keep treating the session as full.
    const leavingSyntheticFull = Boolean(!isFullWithSynthetic && fullMode && prevModeId === fullMode.id)
    if (leavingSyntheticFull) {
      const fallbackRealWire = prevFullWireModeId && prevFullWireModeId !== fullMode!.id
        ? prevFullWireModeId
        : (fullMode!.wireModeId && fullMode!.wireModeId !== fullMode!.id ? fullMode!.wireModeId : undefined)
      s.fullAccessWireModeId = undefined
      s.modeId = tier === 'read' && s.botRuntime ? undefined : fallbackRealWire
      s.planMode = isPlanModeId(s.modeId)
    } else {
      s.modeId = prevModeId
      s.planMode = prevPlan
      s.fullAccessWireModeId = prevFullWireModeId
    }
    const stayedInPlan = Boolean(s.planMode)
    if (
      tier === 'full'
      && mapping?.fullAtLaunch === true
      && this.opts.launchMode !== 'full'
      && this.opts.dialect?.autoApproveInFullMode !== true
    ) {
      this.recordDiagnostic(
        'acp_full_at_launch',
        'warn',
        `${this.displayName()} requires a launch-time flag for full access; runtime mode switch to "${primaryWireMode}" was rejected.`,
        { wireModeId: primaryWireMode },
      )
    }
    // Older clients may not advertise mode switching: keep the native mode, but say so instead of pretending.
    s.emitter.emit({
      kind: 'notice',
      tone: 'warn',
      code: 'E_ACP_MODE_REJECTED',
      text: stayedInPlan
        ? `The agent rejected permission mode "${primaryWireMode}"; it remains in plan mode.`
        : `The agent rejected permission mode "${primaryWireMode}"; it keeps its current native mode. Platform-side approvals for the "${tier}" tier still apply.`,
    })
    s.emitter.emit({
      kind: 'mode_changed',
      ...(leavingSyntheticFull && s.modeId !== undefined ? { modeId: s.modeId } : {}),
      ...(leavingSyntheticFull ? { planMode: s.planMode } : {}),
      permissionMode: tier,
    })
    return { deferred: false }
  }

  resolvePlanModeId(s: AcpSession): string {
    const separatePermConfig = this.modeConfigId() !== 'mode'
    const modes = s.availableModes.length > 0 ? s.availableModes : this.cachedModes
    const byId = modes.find((m) => isPlanModeId(m.id))
    if (byId) return byId.id
    const byLabel = modes.find((m) => /plan/i.test(m.label))
    if (byLabel) return byLabel.id
    const opt = findOption(s.config, 'mode')?.options?.find((o) => isPlanModeId(o.value))
    if (opt) return opt.value
    if (!separatePermConfig) {
      const dialectRead = this.opts.dialect?.permissionModes?.read
      if (dialectRead) return dialectRead
    }
    return 'plan'
  }

  resolveDefaultModeId(s: AcpSession): string | undefined {
    const separatePermConfig = this.modeConfigId() !== 'mode'
    const modes = s.availableModes.length > 0 ? s.availableModes : this.cachedModes
    const configModeOptions = findOption(s.config, 'mode')?.options ?? []
    const fullMode = this.opts.dialect?.fullAccessMode
    if (s.mode === 'full' && fullMode) return fullMode.id
    if (!separatePermConfig) {
      const dialectMode = this.opts.dialect?.permissionModes?.[s.mode]
      if (dialectMode && !isPlanModeId(dialectMode) && (modes.length === 0 || modes.some((x) => x.id === dialectMode))) {
        return dialectMode
      }
    }
    if (s.mode === 'read' && !separatePermConfig) {
      // Read-tier sessions must NEVER escalate to agent/code/auto/write/acceptEdits/autoEdit/yolo when exiting Plan Mode.
      const readPrefs = ['ask', 'read-only', 'readonly', 'default', 'normal', 'approve'] as const
      const isSafeReadPref = (id: string): boolean => {
        if (isPlanModeId(id)) return false
        const tier = resolveAcpModeTier(this.effectiveDialectId(), this.opts.dialect, id)
        return tier === undefined || tier === 'read'
      }
      const isReadTierMode = (id: string): boolean => {
        if (isPlanModeId(id)) return false
        return resolveAcpModeTier(this.effectiveDialectId(), this.opts.dialect, id) === 'read'
      }
      for (const pref of readPrefs) {
        const m = modes.find((x) => x.id === pref)
        if (m && isSafeReadPref(m.id)) return m.id
      }
      const readMode = modes.find((m) => isReadTierMode(m.id))
      if (readMode) return readMode.id
      for (const pref of readPrefs) {
        const opt = configModeOptions.find((o) => o.value === pref)
        if (opt && isSafeReadPref(opt.value)) return opt.value
      }
      const readOpt = configModeOptions.find((o) => isReadTierMode(o.value))
      if (readOpt) return readOpt.value
      // No non-plan read mode exists: stay in plan (return undefined without escalating!).
      return undefined
    }
    for (const pref of ['default', 'agent', 'code', 'auto', 'write', 'acceptEdits', 'accept-edits', 'autoEdit', 'yolo']) {
      const m = modes.find((x) => x.id === pref)
      if (m) return m.id
    }
    const nonPlan = modes.find((m) => !isPlanModeId(m.id))
    if (nonPlan) return nonPlan.id
    const opt = configModeOptions.find((o) => !isPlanModeId(o.value))
    if (opt) return opt.value
    if (!separatePermConfig) {
      return this.opts.dialect?.permissionModes?.[s.mode] ?? 'default'
    }
    return 'default'
  }

  /** Switch to the default non-plan mode for `s.mode`, retrying tier fallback wire modes on non-transport rejections (e.g. `agy` rejecting `auto`). */
  async applyDefaultMode(s: AcpSession, opts?: { updateTier?: boolean }): Promise<{ deferred: boolean }> {
    const primaryTarget = this.resolveDefaultModeId(s)
    if (primaryTarget === undefined) {
      return { deferred: false }
    }
    const fullMode = this.opts.dialect?.fullAccessMode
    if (fullMode && primaryTarget === fullMode.id) {
      return this.applyModeId(s, primaryTarget, opts)
    }
    const candidates: string[] = [primaryTarget]
    if (this.modeConfigId() === 'mode') {
      for (const cand of this.resolvePermissionWireCandidates(s, s.mode)) {
        if (!isPlanModeId(cand) && !candidates.includes(cand)) {
          candidates.push(cand)
        }
      }
    }
    let lastErr: unknown
    for (const cand of candidates) {
      try {
        return await this.applyModeId(s, cand, opts)
      } catch (err) {
        lastErr = err
        if (isAcpTransportOrAuthError(err, this.opts.dialect)) throw err
      }
    }
    if (lastErr !== undefined) throw lastErr
    return { deferred: false }
  }

  async applyModeId(s: AcpSession, modeId: string, opts?: { updateTier?: boolean }): Promise<{ deferred: boolean; blocked?: boolean }> {
    if (!s.acpId || s.dead) return { deferred: false }
    const fullMode = this.opts.dialect?.fullAccessMode
    const mapping = this.opts.dialect?.permissionModes
    const separatePermConfig = this.modeConfigId() !== 'mode'
    const isFullAccess = Boolean(fullMode && modeId === fullMode.id)
    const targetTier = resolveAcpModeTier(this.effectiveDialectId(), this.opts.dialect, modeId)
    const currentTier = s.deferredTier ?? s.mode
    if (
      !separatePermConfig
      && opts?.updateTier === false
      && (
        (isFullAccess && currentTier !== 'full')
        || (targetTier !== undefined && permissionTierRank(targetTier) > permissionTierRank(currentTier))
      )
    ) {
      this.recordDiagnostic(
        'acp_mode_escalation_blocked',
        'warn',
        `Refused to escalate ${this.displayName()} session from "${currentTier}" to mode "${modeId}" while updateTier is false`,
        { currentMode: currentTier, requestedModeId: modeId, ...(targetTier !== undefined ? { targetTier } : {}) },
      )
      return { deferred: false, blocked: true }
    }
    const wireCandidates = isFullAccess ? this.resolveFullAccessWireCandidates(s) : [modeId]
    const isInteractionMode = separatePermConfig
      || isPlanModeId(modeId)
      || (this.opts.dialect?.useSetModeForInteraction === true && (modeId === 'default' || modeId === 'plan' || modeId === 'code'))
    const prevMode = s.mode
    const prevModeId = s.modeId
    const prevPlan = s.planMode
    const prevFullWireModeId = s.fullAccessWireModeId
    let appliedWireMode: string | undefined
    let lastErr: unknown
    try {
      for (const wireModeId of wireCandidates) {
        if (isFullAccess) {
          if (opts?.updateTier !== false) s.mode = 'full'
          s.modeId = modeId
          s.planMode = false
          s.fullAccessWireModeId = wireModeId
        }
        try {
          await this.sendModeIdWire(s, wireModeId, { preferConfigOption: false, isInteractionMode })
          appliedWireMode = wireModeId
          break
        } catch (err) {
          lastErr = err
          const errCode = (err as { code?: unknown } | undefined)?.code
          const errMsg = err instanceof Error ? err.message : String(err)
          if (
            s.running
            && this.opts.dialect?.modeChangeBusy?.({ ...(typeof errCode === 'number' ? { code: errCode } : {}), message: errMsg }) === true
          ) {
            s.deferredModeId = {
              modeId,
              ...(opts?.updateTier !== undefined ? { updateTier: opts.updateTier } : {}),
            }
            if (!separatePermConfig && (opts?.updateTier || (isFullAccess && opts?.updateTier !== false))) {
              s.deferredTier = undefined
            }
            s.mode = prevMode
            s.modeId = prevModeId
            s.planMode = prevPlan
            s.fullAccessWireModeId = prevFullWireModeId
            s.emitter.emit({
              kind: 'notice',
              tone: 'info',
              code: 'E_ACP_MODE_DEFERRED',
              text: `Mode switch to "${modeId}" was deferred until the current turn finishes.`,
            })
            return { deferred: true }
          }
          if (!isFullAccess || isAcpTransportOrAuthError(err, this.opts.dialect)) {
            throw err
          }
        }
      }
      if (appliedWireMode === undefined) {
        throw lastErr ?? new Error(`ACP agent rejected mode "${modeId}"`)
      }
    } catch (err) {
      s.mode = prevMode
      s.modeId = prevModeId
      s.planMode = prevPlan
      s.fullAccessWireModeId = prevFullWireModeId
      throw err
    }
    s.deferredModeId = undefined
    if (!separatePermConfig && (opts?.updateTier || (isFullAccess && opts?.updateTier !== false))) {
      s.deferredTier = undefined
    }
    if (!isFullAccess) {
      s.fullAccessWireModeId = undefined
    }
    const nextPlan = isPlanModeId(modeId)
    let nextTier: PermissionTier | undefined
    if (isFullAccess && opts?.updateTier !== false) {
      nextTier = 'full'
    } else if (opts?.updateTier && !separatePermConfig) {
      if (nextPlan || targetTier === 'read' || (mapping?.read && modeId === mapping.read)) {
        nextTier = 'read'
      } else if (!fullMode && mapping?.full && modeId === mapping.full) {
        nextTier = 'full'
      } else if (fullMode && prevMode === 'full') {
        nextTier = 'write'
      } else if (mapping?.write && modeId === mapping.write) {
        nextTier = 'write'
      } else {
        const inferred = resolveTierForNativeMode(this.effectiveDialectId(), modeId)
        if (inferred && !(fullMode && inferred === 'full')) {
          nextTier = inferred
        }
      }
    }
    const tierChanged = nextTier !== undefined && prevMode !== nextTier
    if (nextTier !== undefined) s.mode = nextTier
    if (prevModeId !== modeId || prevPlan !== nextPlan || tierChanged) {
      s.modeId = modeId
      s.planMode = nextPlan
      s.emitter.emit({
        kind: 'mode_changed',
        modeId,
        planMode: nextPlan,
        ...(nextTier !== undefined ? { permissionMode: nextTier } : {}),
      })
    }
    return { deferred: false }
  }

  async applyModelAndEffort(
    s: AcpSession,
    requestedModel: string | undefined,
    requestedEffort: string | undefined,
  ): Promise<void> {
    const wantModel = requestedModel !== undefined && requestedModel !== 'default' ? requestedModel : undefined
    const wantEffort = requestedEffort
    if (wantModel === undefined && wantEffort === undefined) return

    const resolveWire = this.opts.dialect?.resolveWireModel
    if (resolveWire) {
      if (s.botRuntime && this.isAntigravity() && !this.listed.rawModels.length) {
        await this.probeCatalogIfNeeded()
        // session/load can report just the current wire ID, without availableModels.
        if (s.model && this.listed.rawModels.length && this.opts.dialect?.transformModels) {
          const current = this.opts.dialect.transformModels(this.listed.rawModels, s.model)
          s.model = current.model ?? s.model
          s.effort = current.effort ?? s.effort
        }
      }
      const targetModel = wantModel ?? s.model ?? this.listed.currentModel
      const targetEffort = wantEffort ?? s.effort ?? this.listed.currentEffort
      if (targetModel && (targetModel !== s.model || targetEffort !== s.effort)) {
        const resolved = resolveWire(targetModel, targetEffort, this.listed.rawModels)
        const wireModelId = resolved?.modelId ?? targetModel
        try {
          await this.setOption(s, 'model', wireModelId)
          s.model = targetModel
          if (targetEffort !== undefined) s.effort = targetEffort
        } catch (e) {
          if (isAcpTransportOrAuthError(e, this.opts.dialect)) throw e
          throw Object.assign(
            new Error(`ACP agent did not switch to model ${wireModelId}: ${e instanceof Error ? e.message : String(e)}`),
            { code: 'E_MODEL_UNSUPPORTED', details: { model: wireModelId } },
          )
        }
        if (resolved?.separateEffort && targetEffort !== undefined) {
          try {
            await this.setOption(s, 'thought_level', targetEffort)
            s.effort = targetEffort
          } catch (e) {
            if (isAcpTransportOrAuthError(e, this.opts.dialect)) throw e
            throw Object.assign(
              new Error(`ACP agent did not accept effort ${targetEffort}: ${e instanceof Error ? e.message : String(e)}`),
              { code: 'E_EFFORT_UNSUPPORTED', details: { effort: targetEffort, ...(s.model ? { model: s.model } : {}) } },
            )
          }
        }
      }
      return
    }

    const activeConfig = s.config.length > 0 ? s.config : this.listed.config
    const knownBaseIds = new Set<string>(this.listed.models.map((m) => m.id))
    const activeModelOpt = findOption(activeConfig, 'model')
    if (activeModelOpt?.options?.length) {
      for (const b of collectCompositeSlashBases(activeModelOpt.options.map((o) => o.value), findEffortOption(activeConfig))) {
        knownBaseIds.add(b)
      }
    }
    const composite = wantModel !== undefined
      ? parseCompositeModelEffort(wantModel, activeConfig, { knownBaseIds })
      : undefined
    let effectiveModel = composite ? composite.baseModel : wantModel
    let effectiveEffort = wantEffort ?? composite?.effort
    const normalizeReportedModel = (reported: string | undefined, sentModel: string): string => {
      if (!reported) return sentModel
      if (reported === sentModel) return reported
      const parsed = parseCompositeModelEffort(reported, s.config, {
        allowWithoutConfig: true,
        ignoreExactModelOption: true,
        knownBaseIds: new Set([sentModel, ...knownBaseIds]),
      })
      return parsed?.baseModel === sentModel ? sentModel : reported
    }

    if (effectiveModel !== undefined && effectiveModel !== s.model) {
      try {
        await this.setOption(s, 'model', effectiveModel)
        const updatedModel = findOption(s.config, 'model')?.currentValue
        s.model = normalizeReportedModel(updatedModel, effectiveModel)
        const updatedEffort = findEffortOption(s.config)?.currentValue
        if (updatedEffort !== undefined) s.effort = updatedEffort
      } catch (e) {
        if (isAcpTransportOrAuthError(e, this.opts.dialect)) throw e
        // Fallback: if the agent advertised a composite ID (`model[effort]` / `model/effort`) in options
        // yet rejected it on `session/set_config_option` (`Invalid params`), split into base model + effort and retry once.
        const fallbackConfig = s.config.length > 0 ? s.config : this.listed.config
        const fallbackSplit = composite === undefined
          ? parseCompositeModelEffort(effectiveModel, fallbackConfig, {
              allowWithoutConfig: true,
              ignoreExactModelOption: true,
              knownBaseIds,
            })
          : undefined
        if (fallbackSplit && fallbackSplit.baseModel !== effectiveModel) {
          effectiveModel = fallbackSplit.baseModel
          effectiveEffort = wantEffort ?? fallbackSplit.effort
          if (effectiveModel !== s.model) {
            try {
              await this.setOption(s, 'model', effectiveModel)
              const updatedModel = findOption(s.config, 'model')?.currentValue
              s.model = normalizeReportedModel(updatedModel, effectiveModel)
              const updatedEffort = findEffortOption(s.config)?.currentValue
              if (updatedEffort !== undefined) s.effort = updatedEffort
            } catch (retryErr) {
              if (isAcpTransportOrAuthError(retryErr, this.opts.dialect)) throw retryErr
              throw Object.assign(
                new Error(`ACP agent did not switch to model ${effectiveModel}: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`),
                { code: 'E_MODEL_UNSUPPORTED', details: { model: effectiveModel } },
              )
            }
          }
        } else {
          throw Object.assign(
            new Error(`ACP agent did not switch to model ${effectiveModel}: ${e instanceof Error ? e.message : String(e)}`),
            { code: 'E_MODEL_UNSUPPORTED', details: { model: effectiveModel } },
          )
        }
      }
    }
    if (effectiveEffort !== undefined && effectiveEffort !== s.effort) {
      try {
        await this.setOption(s, 'thought_level', effectiveEffort)
        const updatedEffort = findEffortOption(s.config)?.currentValue
        s.effort = updatedEffort ?? effectiveEffort
      } catch (e) {
        if (isAcpTransportOrAuthError(e, this.opts.dialect)) throw e
        throw Object.assign(
          new Error(`ACP agent did not accept effort ${effectiveEffort}: ${e instanceof Error ? e.message : String(e)}`),
          { code: 'E_EFFORT_UNSUPPORTED', details: { effort: effectiveEffort, ...(s.model ? { model: s.model } : {}) } },
        )
      }
    }
  }

  async probeCommandsIfNeeded(cwd?: string): Promise<void> {
    for (const s of this.sessions) {
      if (!s.dead && (s.commands.length > 0 || s.availableModes.length > 0)) {
        if (s.commands.length > 0) this.cachedCommands = s.commands
        if (s.availableModes.length > 0) this.cachedModes = s.availableModes
        return
      }
    }
    if (this.cachedCommands.length > 0) return
    if (this.canProbeDisposableSession()) {
      await this.probeDisposableSession(cwd)
    }
    if (this.cachedModes.length === 0) {
      this.cachedModes = modesFromDialect(this.opts.dialect)
    }
  }

  private handleSessionMetaUpdate(s: AcpSession | undefined, sid: string, u: Record<string, unknown>): boolean {
    const kind = u['sessionUpdate']
    if (kind === 'available_commands_update') {
      const cmds = normalizeAcpCommands(u['availableCommands'], this.opts.dialect?.withheldCommands)
      const probe = this.commandProbeCaptures.get(sid)
      if (probe) {
        probe.commands = cmds
        probe.resolve?.()
        return true
      }
      if (s) {
        s.commands = cmds
        if (s.suppressReplay) {
          s.pendingCommandsUpdate = true
        } else {
          this.cachedCommands = cmds
          s.emitter.emit({
            kind: 'commands_updated',
            commands: cmds,
            ...(s.availableModes.length > 0 ? { modes: s.availableModes } : {}),
          })
        }
        return true
      }
      this.earlySessionCommands.set(sid, cmds)
      if (this.earlySessionCommands.size > 32) {
        const oldest = this.earlySessionCommands.keys().next().value
        if (oldest !== undefined) this.earlySessionCommands.delete(oldest)
      }
      this.cachedCommands = cmds
      return true
    }
    if (kind === 'current_mode_update') {
      const currentModeId = typeof u['currentModeId'] === 'string' && u['currentModeId'].trim() !== ''
        ? u['currentModeId'].trim().slice(0, 120)
        : undefined
      if (s && currentModeId) {
        const fullMode = this.opts.dialect?.fullAccessMode
        const wireFull = s.fullAccessWireModeId ?? fullMode?.wireModeId ?? this.opts.dialect?.permissionModes?.full
        const inSyntheticFull = Boolean(
          fullMode
          && s.mode === 'full'
          && (s.modeId === fullMode.id || (s.planMode && s.fullAccessWireModeId !== undefined)),
        )
        const effectiveModeId = inSyntheticFull && wireFull !== undefined && currentModeId === wireFull
          ? fullMode!.id
          : currentModeId
        if (s.suppressReplay || s.applyingInitialMode) {
          s.pendingModeId = effectiveModeId
          s.pendingModeEvent = true
        } else {
          const nextPlan = isPlanModeId(effectiveModeId)
          if (!nextPlan && effectiveModeId !== fullMode?.id) {
            s.fullAccessWireModeId = undefined
          }
          if (s.modeId !== effectiveModeId || s.planMode !== nextPlan) {
            s.modeId = effectiveModeId
            s.planMode = nextPlan
            s.emitter.emit({ kind: 'mode_changed', modeId: effectiveModeId, planMode: nextPlan })
          }
        }
      } else if (currentModeId) {
        this.earlySessionModes.set(sid, currentModeId)
        if (this.earlySessionModes.size > 32) {
          const oldest = this.earlySessionModes.keys().next().value
          if (oldest !== undefined) this.earlySessionModes.delete(oldest)
        }
      }
      return true
    }
    return false
  }

  runSerializedHistoryLoad<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.historyLoadChain.then(fn, fn)
    this.historyLoadChain = next.then(() => undefined, () => undefined)
    return next
  }

  flushPendingUserChunks(cap: HistoryCapture, at?: number): void {
    if (cap.pendingUserChunks.length === 0) return
    const merged = cap.pendingUserChunks.join('').trim()
    cap.pendingUserChunks.length = 0
    if (!merged) return
    const ts = at ?? cap.lastAt ?? Date.now()
    cap.lastAt = Math.max(cap.lastAt ?? 0, ts)
    if (cap.hasOpenTurn) {
      cap.events.push({
        kind: 'turn_ended',
        outcome: { kind: 'completed' },
        sessionId: cap.sessionId,
        agentPath: [],
        receivedAt: ts,
        source: { streamId: cap.streamId, seq: cap.seq++, index: 0 },
      } as unknown as SessionEventDraft)
      cap.hasOpenTurn = false
    }
    cap.events.push({
      kind: 'user_message',
      input: clampLongText(merged),
      evidence: 'conversation',
      sessionId: cap.sessionId,
      agentPath: [],
      receivedAt: ts,
      source: { streamId: cap.streamId, seq: cap.seq++, index: 0 },
    } as unknown as SessionEventDraft)
    cap.events.push({
      kind: 'turn_started',
      sessionId: cap.sessionId,
      agentPath: [],
      receivedAt: ts,
      source: { streamId: cap.streamId, seq: cap.seq++, index: 0 },
    } as unknown as SessionEventDraft)
    cap.hasOpenTurn = true
  }

  private resolveAcpUpdateRoute(
    sid: string,
    u: Record<string, unknown>,
    directSession: AcpSession | undefined,
  ): { session: AcpSession | undefined; path: string[] } {
    let s = directSession
    let basePath: string[] = []
    if (s === undefined) {
      for (const cand of this.sessions) {
        const linked = cand.linkedChildSessions.get(sid)
        if (linked) {
          s = cand
          basePath = linked.path
          break
        }
      }
    }
    if (s === undefined) return { session: undefined, path: [] }

    const explicitPath = extractAcpExplicitAgentPath(u)
    if (explicitPath !== undefined) {
      const topId = explicitPath[0]!
      if (!s.subagentCatalog.has(topId)) {
        s.registerSubagent(topId, [], { status: 'running', emitTask: false })
      }
      return { session: s, path: explicitPath }
    }

    const parentCallId = extractAcpParentCallId(u)
    if (parentCallId !== undefined) {
      const mappedChild = s.subagentCallToChild.get(parentCallId) ?? parentCallId
      const parentPrefix = s.toolParents.get(parentCallId) ?? basePath
      if (!s.subagentCatalog.has(mappedChild)) {
        const pending = s.pendingSubagentSpawns.get(parentCallId)
        s.registerSubagent(mappedChild, parentPrefix, {
          toolCallId: parentCallId,
          ...(pending?.label ? { label: pending.label } : {}),
          status: 'running',
          emitTask: true,
        })
      }
      return { session: s, path: [...parentPrefix, mappedChild] }
    }

    return { session: s, path: basePath }
  }

  private startAntigravitySubagentTailer(s: AcpSession, convId: string, childPath: readonly string[]): void {
    if (!this.isAntigravity() || this.opts.remote !== undefined || s.dead) return
    if (childPath.length === 0 || childPath.length > 3) return
    if (!isSafePathSegment(convId) || convId.length < 3) return
    const existing = s.subagentTailers.get(convId)
    if (existing) {
      existing.bump()
      return
    }
    if (s.subagentTailers.size >= 16) return

    const home = (process.env['AA_ANTIGRAVITY_HOME']?.trim() || '') || this.resolveHomeDir()
    const appDataDir = this.antigravityAppDataDir()
    const parentPath = childPath.slice(0, -1)
    const lanePath = [...childPath]
    let cursor = s.subagentTailerCursors.get(convId)
    if (!cursor) {
      if (s.subagentTailerCursors.size >= 64) {
        const oldest = s.subagentTailerCursors.keys().next().value
        if (oldest !== undefined) s.subagentTailerCursors.delete(oldest)
      }
      cursor = { byteOffset: 0, partialLine: '', lineCount: 0, totalBytesRead: 0, pendingCalls: [] }
      s.subagentTailerCursors.set(convId, cursor)
    }
    const state = cursor
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let missingTicks = 0
    let idleTicks = 0
    let completedQuietTicks = 0
    let sawFinalReply = false
    let emittedEnded = false
    const startedAt = Date.now()
    const MAX_TAIL_LINES = 2_000
    const MAX_TAIL_BYTES = 8 * 1024 * 1024 // 8 MiB hard read ceiling per child transcript
    const MAX_CHUNK_BYTES = 256 * 1024
    const MAX_TAIL_AGE_MS = 30 * 60_000

    const stop = (): void => {
      if (stopped) return
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      s.subagentTailers.delete(convId)
    }

    const finish = (status: 'done' | 'failed' = 'done'): void => {
      if (!emittedEnded && !s.dead) {
        emittedEnded = true
        s.markSubagentStatus(convId, status, { emitTaskEnd: true, parentPath, stopTailer: false })
      }
      stop()
    }

    const schedule = (delayMs: number): void => {
      if (stopped || s.dead) { stop(); return }
      timer = setTimeout(poll, delayMs)
      timer.unref?.()
    }

    const processLine = (rawLine: string): void => {
      const trimmed = rawLine.trim()
      if (!trimmed) return
      let rec: unknown
      try { rec = JSON.parse(trimmed) } catch { return }
      if (!isRec(rec)) return

      const lineIdx = state.lineCount++
      const source = typeof rec['source'] === 'string' ? rec['source'] : ''
      const type = typeof rec['type'] === 'string' ? rec['type'] : ''
      const recStatus = typeof rec['status'] === 'string' ? rec['status'].toUpperCase() : ''

      if (source === 'MODEL' && type === 'PLANNER_RESPONSE') {
        const recModel = typeof rec['model'] === 'string' && rec['model'].trim() ? rec['model'].trim() : undefined
        if (recModel) s.emitter.emit({ kind: 'model', model: recModel }, lanePath)
        const thinking = typeof rec['thinking'] === 'string' && rec['thinking'].trim() ? rec['thinking'] : undefined
        if (thinking) s.emitter.emit({ kind: 'reasoning', content: { kind: 'text', text: clampLongText(thinking) } }, lanePath)
        const content = typeof rec['content'] === 'string' && rec['content'] ? rec['content'] : typeof rec['response'] === 'string' ? rec['response'] : ''
        if (content) s.emitter.emit({ kind: 'text_delta', text: clampLongText(content) }, lanePath)

        const toolCalls = Array.isArray(rec['tool_calls']) ? rec['tool_calls'].filter(isRec) : []
        for (let j = 0; j < toolCalls.length; j++) {
          const rawCall = toolCalls[j]!
          const toolName = typeof rawCall['name'] === 'string' && rawCall['name'].trim() ? rawCall['name'].trim() : 'tool'
          const callId = typeof rawCall['id'] === 'string' && rawCall['id'].trim() ? rawCall['id'].trim().slice(0, 200) : `agy-sub-${lineIdx}-${j}`
          const argsObj = rawCall['args']
          const canon = canonicalizeToolStart(toolName, argsObj)
          const inputStr = serializeAcpRawInput(argsObj)
          state.pendingCalls.push({ callId, toolName, argsObj })
          s.recordToolParent(callId, lanePath)
          s.emitter.emit({
            kind: 'tool_call_started',
            callId,
            tool: toolName,
            toolKind: canon.toolKind,
            ...(canon.title ? { title: canon.title } : {}),
            ...(inputStr !== undefined ? { input: inputStr } : {}),
            ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
          }, lanePath)
        }
        if (toolCalls.length > 0 || recStatus === 'RUNNING') {
          sawFinalReply = false
        } else if (content.trim().length > 0) {
          sawFinalReply = true
        }
      } else if (source === 'MODEL' && type === 'GENERIC') {
        sawFinalReply = false
        if (state.pendingCalls.length > 0) {
          const pending = state.pendingCalls.shift()!
          const rawOut = typeof rec['content'] === 'string' ? rec['content'] : ''
          const bounded = rawOut ? boundText(rawOut, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : ''
          const diffs = compactAndBoundAcpDiffs(deriveDiffs(pending.toolName, pending.argsObj).map((d) => ({ path: d.path.slice(0, 4_096), oldText: d.oldText, newText: d.newText })))
          const result = recStatus === 'ERROR' ? 'failed' : 'ok'
          s.emitter.emit({
            kind: 'tool_call_ended',
            callId: pending.callId,
            result,
            ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
            ...(diffs.length > 0 ? { diff: diffs } : {}),
          }, lanePath)
          const nestedCall = subagentCallOf(pending.toolName, pending.argsObj)
          if (nestedCall?.action === 'spawn' && result === 'ok' && lanePath.length < 3) {
            const nestedId = nestedCall.receivers[0] ?? extractSubagentIdsFromOutput(rawOut)[0]
            if (nestedId && isSafePathSegment(nestedId) && nestedId.length >= 3 && !lanePath.includes(nestedId)) {
              s.registerSubagent(nestedId, lanePath, {
                toolCallId: pending.callId,
                label: nestedCall.role ?? nestedCall.prompt,
                status: 'running',
                background: true,
                emitTask: true,
              })
              this.startAntigravitySubagentTailer(s, nestedId, [...lanePath, nestedId])
            }
          }
        }
      }
    }

    const poll = (): void => {
      if (stopped || s.dead) { stop(); return }
      if (Date.now() - startedAt > MAX_TAIL_AGE_MS) { finish('done'); return }

      if (!state.filePath) {
        state.filePath = findAntigravityTranscriptFile(home, convId, appDataDir)
        if (!state.filePath) {
          missingTicks++
          if (missingTicks >= 40) { stop(); return } // ~24s grace for file creation
          schedule(600)
          return
        }
      }

      let st: { size: number }
      try {
        st = statSync(state.filePath)
      } catch {
        missingTicks++
        if (missingTicks >= 40) { stop(); return }
        schedule(600)
        return
      }

      if (st.size < state.byteOffset) {
        // File was truncated or recreated: reset incremental offset cleanly.
        state.byteOffset = 0
        state.partialLine = ''
        state.pendingCalls.length = 0
      }

      if (st.size === state.byteOffset) {
        idleTicks++
        if (sawFinalReply && state.pendingCalls.length === 0) {
          completedQuietTicks++
          if (completedQuietTicks >= 3) { finish('done'); return }
        }
        if (idleTicks >= 180) { finish('done'); return } // ~2 min quiet
        schedule(700)
        return
      }

      const remainingBudget = MAX_TAIL_BYTES - state.totalBytesRead
      if (remainingBudget <= 0 || state.lineCount >= MAX_TAIL_LINES) {
        finish('done')
        return
      }

      const toRead = Math.min(st.size - state.byteOffset, MAX_CHUNK_BYTES, remainingBudget)
      let chunkText = ''
      let fd: number | undefined
      try {
        fd = openSync(state.filePath, 'r')
        const buf = Buffer.allocUnsafe(toRead)
        const bytesRead = readSync(fd, buf, 0, toRead, state.byteOffset)
        if (bytesRead <= 0) {
          schedule(700)
          return
        }
        state.byteOffset += bytesRead
        state.totalBytesRead += bytesRead
        chunkText = buf.subarray(0, bytesRead).toString('utf8')
      } catch {
        schedule(700)
        return
      } finally {
        if (fd !== undefined) {
          try { closeSync(fd) } catch { /* ignore */ }
        }
      }

      idleTicks = 0
      completedQuietTicks = 0
      const combined = state.partialLine + chunkText
      const parts = combined.split('\n')
      const trailing = parts.pop() ?? ''
      for (const line of parts) {
        if (state.lineCount >= MAX_TAIL_LINES) break
        processLine(line)
      }
      const trimmedTail = trailing.trim()
      if (trimmedTail.startsWith('{') && trimmedTail.endsWith('}') && state.lineCount < MAX_TAIL_LINES) {
        try {
          JSON.parse(trimmedTail)
          processLine(trimmedTail)
          state.partialLine = ''
        } catch {
          state.partialLine = trailing.length <= 262_144 ? trailing : ''
        }
      } else {
        state.partialLine = trailing.length <= 262_144 ? trailing : ''
      }

      if (state.lineCount >= MAX_TAIL_LINES || state.totalBytesRead >= MAX_TAIL_BYTES) {
        finish('done')
        return
      }
      // If more bytes remain unread beyond MAX_CHUNK_BYTES, drain promptly on the next tick.
      schedule(state.byteOffset < st.size ? 100 : 600)
    }

    s.subagentTailers.set(convId, {
      stop,
      bump: () => {
        idleTicks = 0
        completedQuietTicks = 0
        sawFinalReply = false
        emittedEnded = false
        s.markSubagentStatus(convId, 'running')
      },
    })
    schedule(250)
  }

  private captureHistoryUpdate(cap: HistoryCapture, u: Record<string, unknown>): void {
    const rawTs = parseEpochMs(u['timestamp'] ?? u['createdAt'] ?? u['created_at'])
    const evAt = rawTs ?? cap.lastAt ?? Date.now()
    if (rawTs !== undefined) cap.lastAt = Math.max(cap.lastAt ?? 0, rawTs)
    cap.toolParents ??= new Map()
    cap.subagentSpawns ??= new Map()
    cap.linkedSubagents ??= new Set()

    const explicitPath = extractAcpExplicitAgentPath(u)
    const parentCallId = extractAcpParentCallId(u)
    const evPath: string[] = explicitPath
      ? explicitPath
      : parentCallId
        ? [...(cap.toolParents.get(parentCallId) ?? []), cap.subagentSpawns.get(parentCallId)?.childId ?? parentCallId]
        : []

    const push = (body: Record<string, unknown>, pathOverride?: readonly string[]): void => {
      cap.events.push({
        ...body,
        sessionId: cap.sessionId,
        agentPath: [...(pathOverride ?? evPath)],
        receivedAt: evAt,
        source: { streamId: cap.streamId, seq: cap.seq++, index: 0 },
      } as unknown as SessionEventDraft)
    }
    const kind = u['sessionUpdate']
    if (kind !== 'user_message_chunk') {
      this.flushPendingUserChunks(cap, evAt)
    }
    switch (kind) {
      case 'user_message_chunk': {
        const txt = textOf(u['content'])
        if (txt) cap.pendingUserChunks.push(txt)
        break
      }
      case 'agent_message_chunk': {
        const txt = textOf(u['content'])
        if (!txt) return
        if (evPath.length === 0 && !cap.hasOpenTurn) {
          push({ kind: 'turn_started' }, [])
          cap.hasOpenTurn = true
        }
        push({ kind: 'text_delta', text: clampLongText(txt) })
        break
      }
      case 'agent_thought_chunk': {
        const txt = textOf(u['content'])
        if (!txt) return
        if (evPath.length === 0 && !cap.hasOpenTurn) {
          push({ kind: 'turn_started' }, [])
          cap.hasOpenTurn = true
        }
        push({ kind: 'reasoning', content: { kind: 'text', text: clampLongText(txt) } })
        break
      }
      case 'tool_call': {
        if (evPath.length === 0 && !cap.hasOpenTurn) {
          push({ kind: 'turn_started' }, [])
          cap.hasOpenTurn = true
        }
        const tc = sanitizeAcpToolStart(u, `tc-${cap.seq}`)
        cap.toolParents.set(tc.callId, evPath)
        push({
          kind: 'tool_call_started',
          callId: tc.callId,
          tool: tc.tool,
          toolKind: tc.toolKind,
          ...(tc.title ? { title: tc.title } : {}),
          ...(tc.input !== undefined ? { input: tc.input } : {}),
          ...(tc.locations ? { locations: tc.locations } : {}),
          ...(tc.server ? { server: tc.server } : {}),
          ...(tc.toolName ? { toolName: tc.toolName } : {}),
        })
        const subCall = subagentCallOf(tc.tool, tc.raw ?? tc.input)
        const subLabel = subCall?.role ?? subCall?.prompt ?? (tc.title && tc.title !== tc.tool ? tc.title : undefined)
        const terminal = isTerminalAcpToolStatus(u['status'])
        let endedText: string | undefined
        if (terminal) {
          const dialectNorm = this.opts.dialect?.normalizeToolOutput?.(u) ?? {}
          const ended = buildAcpToolEnded(tc.callId, u, dialectNorm, tc.raw)
          push(ended)
          const contentArr = Array.isArray(ended['content']) ? ended['content'] : []
          endedText = contentArr.map((c) => (isRec(c) && typeof c['text'] === 'string' ? c['text'] : '')).join('\n')
        }
        if (subCall?.action === 'spawn') {
          const resolvedChild = subCall.receivers[0] ?? extractAcpChildSessionId(u, endedText) ?? (isAsyncSubagentLauncherTool(tc.tool) && !terminal ? undefined : tc.callId)
          cap.subagentSpawns.set(tc.callId, { path: evPath, ...(subLabel ? { label: subLabel } : {}), ...(resolvedChild ? { childId: resolvedChild } : {}) })
          if (resolvedChild && !cap.linkedSubagents.has(resolvedChild)) {
            cap.linkedSubagents.add(resolvedChild)
            const parentOwnerId = evPath.length > 0 ? evPath[evPath.length - 1]! : cap.sessionId
            push({ kind: 'session_linked', parent: parentOwnerId, child: resolvedChild, via: 'tool_call' })
            push({
              kind: 'task_started',
              taskId: resolvedChild,
              taskType: 'agent',
              toolCallId: tc.callId,
              childSessionId: resolvedChild,
              ...(subLabel ? { description: subLabel.slice(0, 2_000) } : {}),
              background: isAsyncSubagentLauncherTool(tc.tool),
              stoppable: false,
            })
            if (terminal && !isAsyncSubagentLauncherTool(tc.tool)) {
              push({ kind: 'task_ended', taskId: resolvedChild, status: acpToolResultOf(u['status']) === 'failed' ? 'failed' : 'completed' })
            }
          }
        }
        break
      }
      case 'tool_call_update': {
        const id = clampId(u['toolCallId'], `tc-${cap.seq}`)
        const serializedInput = serializeAcpRawInput(u['rawInput'])
        if (serializedInput !== undefined) {
          push({ kind: 'tool_call_input', callId: id, input: serializedInput })
        }
        if (!isTerminalAcpToolStatus(u['status'])) return
        const dialectNorm = this.opts.dialect?.normalizeToolOutput?.(u) ?? {}
        const ended = buildAcpToolEnded(id, u, dialectNorm, u['rawInput'])
        push(ended)
        const spawn = cap.subagentSpawns.get(id)
        if (spawn) {
          const contentArr = Array.isArray(ended['content']) ? ended['content'] : []
          const endedText = contentArr.map((c) => (isRec(c) && typeof c['text'] === 'string' ? c['text'] : '')).join('\n')
          const resolvedChild = spawn.childId ?? extractAcpChildSessionId(u, endedText) ?? id
          spawn.childId = resolvedChild
          if (!cap.linkedSubagents.has(resolvedChild)) {
            cap.linkedSubagents.add(resolvedChild)
            const parentOwnerId = spawn.path.length > 0 ? spawn.path[spawn.path.length - 1]! : cap.sessionId
            push({ kind: 'session_linked', parent: parentOwnerId, child: resolvedChild, via: 'tool_call' }, spawn.path)
            push({
              kind: 'task_started',
              taskId: resolvedChild,
              taskType: 'agent',
              toolCallId: id,
              childSessionId: resolvedChild,
              ...(spawn.label ? { description: spawn.label.slice(0, 2_000) } : {}),
              background: false,
              stoppable: false,
            }, spawn.path)
          }
          push({
            kind: 'task_ended',
            taskId: resolvedChild,
            status: acpToolResultOf(u['status']) === 'failed' ? 'failed' : 'completed',
          }, spawn.path)
        }
        break
      }
      case 'task_started': {
        const taskId = typeof u['taskId'] === 'string' ? u['taskId'] : typeof u['task_id'] === 'string' ? u['task_id'] : undefined
        if (taskId) {
          const toolCallId = typeof u['toolCallId'] === 'string' ? u['toolCallId'] : typeof u['tool_use_id'] === 'string' ? u['tool_use_id'] : undefined
          const rawType = typeof u['taskType'] === 'string' ? u['taskType'] : typeof u['task_type'] === 'string' ? u['task_type'] : 'other'
          const taskType = rawType === 'agent' || rawType === 'shell' || rawType === 'tool' || rawType === 'workflow' ? rawType : 'other'
          const desc = typeof u['description'] === 'string' && u['description'].trim() !== '' ? u['description'].slice(0, 2_000) : undefined
          const childSessionId = taskType === 'agent' ? (extractAcpChildSessionId(u) ?? toolCallId ?? taskId) : undefined
          if (taskType === 'agent' && childSessionId && !cap.linkedSubagents.has(childSessionId)) {
            cap.linkedSubagents.add(childSessionId)
            const parentOwnerId = evPath.length > 0 ? evPath[evPath.length - 1]! : cap.sessionId
            push({ kind: 'session_linked', parent: parentOwnerId, child: childSessionId, via: 'tool_call' })
          }
          push({
            kind: 'task_started',
            taskId,
            taskType,
            ...(desc ? { description: desc } : {}),
            ...(toolCallId ? { toolCallId } : {}),
            ...(childSessionId ? { childSessionId } : {}),
            background: u['background'] !== false,
            stoppable: false,
          })
        }
        break
      }
      case 'task_updated': {
        const taskId = typeof u['taskId'] === 'string' ? u['taskId'] : typeof u['task_id'] === 'string' ? u['task_id'] : undefined
        if (taskId) {
          const st = typeof u['status'] === 'string' ? u['status'].toLowerCase() : undefined
          if (st === 'completed' || st === 'done' || st === 'failed' || st === 'error' || st === 'stopped' || st === 'killed' || st === 'cancelled' || st === 'canceled') {
            const finalStatus = st === 'completed' || st === 'done' ? 'completed' : st === 'failed' || st === 'error' ? 'failed' : 'stopped'
            push({ kind: 'task_ended', taskId, status: finalStatus })
          } else {
            const desc = typeof u['description'] === 'string' ? u['description'].slice(0, 2_000) : typeof u['summary'] === 'string' ? u['summary'].slice(0, 2_000) : undefined
            push({
              kind: 'task_updated',
              taskId,
              ...(st === 'running' || st === 'pending' || st === 'paused' ? { status: st } : {}),
              ...(desc ? { description: desc } : {}),
            })
          }
        }
        break
      }
      case 'task_ended': {
        const taskId = typeof u['taskId'] === 'string' ? u['taskId'] : typeof u['task_id'] === 'string' ? u['task_id'] : undefined
        if (taskId) {
          const st = u['status'] === 'failed' ? 'failed' : u['status'] === 'stopped' ? 'stopped' : 'completed'
          push({ kind: 'task_ended', taskId, status: st, ...(typeof u['summary'] === 'string' ? { summary: u['summary'].slice(0, 4_000) } : {}) })
        }
        break
      }
      case 'plan': {
        const rawEntries = Array.isArray(u['entries']) ? u['entries'] : []
        const entries = rawEntries.filter(isRec).slice(0, 200).map((e) => ({
          text: String(e['content'] ?? '').slice(0, 2_000),
          status: e['status'] === 'completed' ? 'done' as const : e['status'] === 'in_progress' ? 'running' as const : 'pending' as const,
        }))
        push({ kind: 'plan', entries })
        break
      }
      case 'usage_update': {
        const nonNeg = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined)
        const used = nonNeg(u['used']) ?? nonNeg(u['tokens'])
        const size = nonNeg(u['size']) ?? nonNeg(u['contextWindow'])
        const embeddedTokens = extractAcpTokenUsage(
          u['usage'] ?? (isRec(u['_meta']) ? u['_meta']['usage'] : undefined) ?? u,
        )
        if (used !== undefined || size !== undefined || embeddedTokens !== undefined) {
          push({
            kind: 'usage',
            usage: {
              ...(used !== undefined || size !== undefined ? {
                context: {
                  tokens: used ?? null,
                  contextWindow: size ?? null,
                  percent: used !== undefined && size !== undefined && size > 0 ? Math.min(100, Math.round((used / size) * 1000) / 10) : null,
                },
              } : {}),
              ...(embeddedTokens !== undefined ? { tokens: embeddedTokens } : {}),
            },
          })
        }
        break
      }
      case 'session_info_update': {
        if (typeof u['title'] === 'string' && u['title'].trim()) {
          cap.title = u['title'].trim().slice(0, 500)
        }
        break
      }
      default:
        break
    }
  }

  private onNotice(method: string, p: Record<string, unknown> | undefined): void {
    if (method !== 'session/update' || p === undefined) return
    const sid = typeof p['sessionId'] === 'string' ? p['sessionId'] : undefined
    const u = isRec(p['update']) ? p['update'] : undefined
    if (!sid || u === undefined) return

    // Ephemeral read-only fork ask capture
    const sideAsk = this.sideAskCaptures.get(sid)
    if (sideAsk) {
      if (u['sessionUpdate'] === 'agent_message_chunk') {
        const txt = textOf(u['content'])
        if (txt) {
          const curLen = sideAsk.chunks.reduce((n, c) => n + c.length, 0)
          if (curLen < sideAsk.maxChars) {
            sideAsk.chunks.push(txt.slice(0, sideAsk.maxChars - curLen))
          }
        }
      }
      return
    }

    // Fork/rewind replay capture via session/load on a forked session
    const forkReplay = this.forkReplayCaptures.get(sid)
    if (forkReplay) {
      forkReplay.onUpdate(u)
      return
    }

    // History import capture via session/load
    const cap = this.historyCaptures.get(sid)
    if (cap) {
      this.captureHistoryUpdate(cap, u)
      return
    }

    let direct: AcpSession | undefined
    for (const cand of this.sessions) {
      if (cand.acpId === sid && cand.suppressReplay) {
        direct = cand
        break
      }
    }
    direct ??= this.byAcpId(sid)
    if (direct !== undefined && this.handleSessionMetaUpdate(direct, sid, u)) return
    const route = this.resolveAcpUpdateRoute(sid, u, direct)
    const s = route.session
    const path = route.path
    const isRoot = path.length === 0
    if (direct === undefined && s === undefined) {
      this.handleSessionMetaUpdate(undefined, sid, u)
      return
    }
    if (s === undefined) return

    // Suppress historical replay frames while `session/load` attaches an already-imported live session,
    // while still recording turn boundaries, messageIds, and session cursors for middle-node forks.
    if (s.suppressReplay) {
      s.activeReplayCapture?.onUpdate(u)
      if (u['sessionUpdate'] === 'config_option_update') {
        const next = configOptionsOf(u['configOptions'])
        if (next.length > 0) {
          s.config = next
          const modeVal = findOption(next, 'mode')?.currentValue?.trim()
          if (modeVal) {
            s.pendingModeId = modeVal.slice(0, 120)
          }
        }
      }
      return
    }

    switch (u['sessionUpdate']) {
      case 'user_message_chunk': {
        if (!isRoot) break
        const msgId = extractAcpMessageId(u)
        if (msgId) {
          if (!s.turnUserMessageId) s.turnUserMessageId = msgId
          s.turnEntityIds.add(msgId)
        }
        break
      }
      case 'agent_message_chunk': {
        const txt = textOf(u['content'])
        if (!isRoot) {
          if (txt) s.emitter.emit({ kind: 'text_delta', text: txt }, path)
          break
        }
        const msgId = extractAcpMessageId(u)
        if (msgId) {
          s.turnAgentMessageId = msgId
          s.turnEntityIds.add(msgId)
        }
        if (txt) {
          const isCandidateAgyBanner =
            s.running
            && this.isAntigravity()
            && s.turnTailText === ''
            && s.pendingErrorBanner === ''
            && detectAntigravityErrorText(txt) !== undefined
          if (s.running && s.turnTailText.length < 2048) {
            s.turnTailText += txt.slice(0, 2048 - s.turnTailText.length)
          }
          if (isCandidateAgyBanner) {
            s.pendingErrorBanner = txt
          } else {
            s.flushPendingErrorBanner()
            s.turnHadActivity = true
            if (txt.trim().length > 0) s.producedTextSinceBotDenial = true
            if (s.turnAssistantText.length < 65_536) {
              s.turnAssistantText += txt.slice(0, 65_536 - s.turnAssistantText.length)
            }
            s.emitter.emit({ kind: 'text_delta', text: txt })
          }
        }
        break
      }
      case 'agent_thought_chunk': {
        const txt = textOf(u['content'])
        if (!isRoot) {
          if (txt) s.emitter.emit({ kind: 'reasoning', content: { kind: 'text', text: txt } }, path)
          break
        }
        const msgId = extractAcpMessageId(u)
        if (msgId) {
          s.turnThoughtMessageId = msgId
          s.turnEntityIds.add(msgId)
        }
        if (txt) {
          s.flushPendingErrorBanner()
          s.turnHadActivity = true
          s.emitter.emit({ kind: 'reasoning', content: { kind: 'text', text: txt } })
        }
        break
      }
      case 'tool_call': {
        if (isRoot) {
          s.flushPendingErrorBanner()
          s.turnTailText = ''
          s.turnHadActivity = true
        }
        const tc = sanitizeAcpToolStart(u, `tc-${randomUUID().slice(0, 8)}`)
        if (isRoot) {
          s.turnEntityIds.add(tc.callId)
          if (!tc.server) {
            const rawToolName = typeof u['name'] === 'string' && u['name'].trim() ? u['name'].trim() : tc.tool
            this.recordObservedNativeTool(s, rawToolName)
          }
          s.calls.add(tc.callId)
        }
        s.recordToolParent(tc.callId, path)
        const desc = extractToolCallDescription(u['rawInput'] ?? tc.input)
        if (desc) {
          if (s.toolCallDescriptions.size >= 256) s.toolCallDescriptions.delete(s.toolCallDescriptions.keys().next().value!)
          s.toolCallDescriptions.set(tc.callId, desc)
        }
        s.emitter.emit({
          kind: 'tool_call_started',
          callId: tc.callId,
          tool: tc.tool,
          toolKind: tc.toolKind,
          ...(tc.title ? { title: tc.title } : {}),
          ...(tc.input !== undefined ? { input: tc.input } : {}),
          ...(tc.locations ? { locations: tc.locations } : {}),
          ...(tc.server ? { server: tc.server } : {}),
          ...(tc.toolName ? { toolName: tc.toolName } : {}),
        }, path)

        const subCall = subagentCallOf(tc.tool, tc.raw ?? tc.input)
        const subLabel = subCall?.role ?? subCall?.prompt ?? (tc.title && tc.title !== tc.tool ? tc.title : undefined)
        const terminal = isTerminalAcpToolStatus(u['status'])
        let endedText: string | undefined
        if (terminal) {
          if (isRoot) s.calls.delete(tc.callId)
          const dialectNorm = this.opts.dialect?.normalizeToolOutput?.(u) ?? {}
          const ended = buildAcpToolEnded(tc.callId, u, dialectNorm, tc.raw)
          s.emitter.emit(ended as never, path)
          const contentArr = Array.isArray(ended['content']) ? ended['content'] : []
          endedText = contentArr.map((c) => (isRec(c) && typeof c['text'] === 'string' ? c['text'] : '')).join('\n')
        }

        if (subCall?.action === 'spawn') {
          const asyncLaunch = isAsyncSubagentLauncherTool(tc.tool)
          const resolvedChild = subCall.receivers[0] ?? extractAcpChildSessionId(u, endedText)
          if (resolvedChild) {
            s.pendingSubagentSpawns.set(tc.callId, { path: [...path], ...(subLabel ? { label: subLabel } : {}), tool: tc.tool, asyncLaunch, childId: resolvedChild })
            const failed = terminal && acpToolResultOf(u['status']) === 'failed'
            s.registerSubagent(resolvedChild, path, {
              toolCallId: tc.callId,
              ...(subLabel ? { label: subLabel } : {}),
              status: failed ? 'failed' : (terminal && !asyncLaunch ? 'done' : 'running'),
              background: asyncLaunch,
              emitTask: true,
            })
            if (terminal && !asyncLaunch) {
              s.markSubagentStatus(resolvedChild, failed ? 'failed' : 'done', { emitTaskEnd: true, parentPath: path })
            } else if (!failed) {
              this.startAntigravitySubagentTailer(s, resolvedChild, [...path, resolvedChild])
            }
          } else if (asyncLaunch && !terminal) {
            // Defer catalog registration until `tool_call_update` delivers the spawned `conversationId` / `childSessionId`.
            s.pendingSubagentSpawns.set(tc.callId, { path: [...path], ...(subLabel ? { label: subLabel } : {}), tool: tc.tool, asyncLaunch: true })
          } else if (!terminal || acpToolResultOf(u['status']) !== 'failed') {
            s.pendingSubagentSpawns.set(tc.callId, { path: [...path], ...(subLabel ? { label: subLabel } : {}), tool: tc.tool, asyncLaunch: false, childId: tc.callId })
            s.registerSubagent(tc.callId, path, {
              toolCallId: tc.callId,
              ...(subLabel ? { label: subLabel } : {}),
              status: terminal ? 'done' : 'running',
              background: false,
              emitTask: true,
            })
            if (terminal) {
              s.markSubagentStatus(tc.callId, 'done', { emitTaskEnd: true, parentPath: path })
            }
          }
        } else if (subCall?.action === 'send') {
          for (const recId of subCall.receivers) {
            const linked = s.linkedChildSessions.get(recId)
            if (linked) {
              s.markSubagentStatus(recId, 'running')
              this.startAntigravitySubagentTailer(s, recId, linked.path)
            }
          }
        } else if (subCall?.action === 'close' && terminal && acpToolResultOf(u['status']) !== 'failed') {
          for (const recId of subCall.receivers) {
            s.markSubagentStatus(recId, 'stopped', { emitTaskEnd: true })
          }
        }
        break
      }
      case 'tool_call_update': {
        if (isRoot) {
          s.flushPendingErrorBanner()
          s.turnTailText = ''
          s.turnHadActivity = true
        }
        const id = clampId(u['toolCallId'], `tc-${randomUUID().slice(0, 8)}`)
        const toolPath = path.length > 0 ? path : (s.toolParents.get(id) ?? [])
        const raw = u['rawInput']
        const serializedInput = serializeAcpRawInput(raw)
        if (serializedInput !== undefined) {
          s.emitter.emit({ kind: 'tool_call_input', callId: id, input: serializedInput }, toolPath)
          const desc = extractToolCallDescription(raw)
          if (desc) {
            if (s.toolCallDescriptions.size >= 256) s.toolCallDescriptions.delete(s.toolCallDescriptions.keys().next().value!)
            s.toolCallDescriptions.set(id, desc)
          }
          const pendingSpawn = s.pendingSubagentSpawns.get(id)
          if (pendingSpawn) {
            const subFromInput = subagentCallOf(pendingSpawn.tool, raw)
            const nextLabel = subFromInput?.role ?? subFromInput?.prompt ?? desc
            if (nextLabel) {
              pendingSpawn.label = nextLabel
              const cid = pendingSpawn.childId ?? s.subagentCallToChild.get(id)
              if (cid) {
                const rec = s.subagentCatalog.get(cid)
                if (rec && !rec.name) rec.name = nextLabel.slice(0, 200)
              }
            }
          }
        }
        const dialectNorm = this.opts.dialect?.normalizeToolOutput?.(u) ?? {}
        const diffs: DiffFile[] = []
        let contentText = ''
        if (Array.isArray(u['content'])) {
          const parts: string[] = []
          for (const part of u['content']) {
            if (!isRec(part)) continue
            if (part['type'] === 'diff' && typeof part['path'] === 'string' && typeof part['newText'] === 'string') {
              diffs.push({ path: part['path'].slice(0, 4_096), oldText: typeof part['oldText'] === 'string' ? part['oldText'] : null, newText: part['newText'] })
            } else {
              const t = textOf(isRec(part['content']) ? part['content'] : part)
              if (t) parts.push(t)
            }
          }
          contentText = parts.join('\n')
        }
        const mergedOutput = contentText || dialectNorm.text || ''
        const terminal = isTerminalAcpToolStatus(u['status'])
        if (mergedOutput && !terminal) {
          s.emitter.emit({ kind: 'tool_call_progress', callId: id, output: boundText(mergedOutput, DEFAULT_TOOL_OUTPUT_MAX_BYTES).text }, toolPath)
        }
        if (terminal) {
          if (toolPath.length === 0) s.calls.delete(id)
          if (diffs.length === 0 && raw !== undefined && raw !== null) {
            const derived = deriveDiffs(String(u['title'] ?? u['kind'] ?? 'edit').slice(0, 200), raw)
            for (const d of derived) diffs.push({ path: d.path.slice(0, 4_096), oldText: d.oldText, newText: d.newText })
          }
          const bounded = mergedOutput ? boundText(mergedOutput, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : undefined
          const compactedDiffs = compactAndBoundAcpDiffs(diffs)
          const result = acpToolResultOf(u['status'])
          s.emitter.emit({
            kind: 'tool_call_ended',
            callId: id,
            result,
            ...(bounded !== undefined ? { content: [{ type: 'text', text: bounded }] } : {}),
            ...(compactedDiffs.length > 0 ? { diff: compactedDiffs } : {}),
            ...(dialectNorm.exitCode !== undefined ? { exitCode: dialectNorm.exitCode } : {}),
          }, toolPath)

          const pendingSpawn = s.pendingSubagentSpawns.get(id)
          if (pendingSpawn) {
            s.pendingSubagentSpawns.delete(id)
            const discoveredChild = pendingSpawn.asyncLaunch
              ? (extractAcpChildSessionId(u, mergedOutput) ?? pendingSpawn.childId)
              : (pendingSpawn.childId ?? extractAcpChildSessionId(u, mergedOutput))
            if (discoveredChild) {
              const spawnPath = pendingSpawn.path
              const keepRunningAsync = pendingSpawn.asyncLaunch && result === 'ok' && discoveredChild !== id
              s.registerSubagent(discoveredChild, spawnPath, {
                toolCallId: id,
                ...(pendingSpawn.label ? { label: pendingSpawn.label } : {}),
                status: result === 'failed' ? 'failed' : (keepRunningAsync ? 'running' : 'done'),
                background: keepRunningAsync,
                emitTask: true,
              })
              if (keepRunningAsync) {
                this.startAntigravitySubagentTailer(s, discoveredChild, [...spawnPath, discoveredChild])
              } else {
                s.markSubagentStatus(discoveredChild, result === 'failed' ? 'failed' : 'done', {
                  ...(bounded ? { summary: bounded } : {}),
                  emitTaskEnd: true,
                  parentPath: spawnPath,
                })
              }
            } else if (!pendingSpawn.asyncLaunch) {
              s.registerSubagent(id, pendingSpawn.path, {
                toolCallId: id,
                ...(pendingSpawn.label ? { label: pendingSpawn.label } : {}),
                status: result === 'failed' ? 'failed' : 'done',
                background: false,
                emitTask: true,
              })
              s.markSubagentStatus(id, result === 'failed' ? 'failed' : 'done', {
                ...(bounded ? { summary: bounded } : {}),
                emitTaskEnd: true,
                parentPath: pendingSpawn.path,
              })
            }
          } else if (result === 'ok') {
            const updateToolName = typeof u['name'] === 'string' ? u['name'] : typeof u['title'] === 'string' ? u['title'] : ''
            const updateSub = updateToolName ? subagentCallOf(updateToolName, raw) : undefined
            if (updateSub?.action === 'close') {
              for (const recId of updateSub.receivers) {
                s.markSubagentStatus(recId, 'stopped', { emitTaskEnd: true })
              }
            }
          }
        }
        break
      }
      case 'task_started': {
        const taskId = typeof u['taskId'] === 'string' ? u['taskId'] : typeof u['task_id'] === 'string' ? u['task_id'] : undefined
        if (taskId) {
          const toolCallId = typeof u['toolCallId'] === 'string' ? u['toolCallId'] : typeof u['tool_use_id'] === 'string' ? u['tool_use_id'] : undefined
          const fallbackDesc = toolCallId ? s.toolCallDescriptions.get(toolCallId) : undefined
          const isBg = u['background'] !== false
          if (isBg) s.bgTasks.add(taskId)
          const rawType = typeof u['taskType'] === 'string' ? u['taskType'] : typeof u['task_type'] === 'string' ? u['task_type'] : 'other'
          const taskType = rawType === 'agent' || rawType === 'shell' || rawType === 'tool' || rawType === 'workflow' ? rawType : 'other'
          const desc = typeof u['description'] === 'string' && u['description'].trim() !== '' ? u['description'].slice(0, 2_000) : fallbackDesc
          const nativeType = typeof u['nativeType'] === 'string' ? u['nativeType'].slice(0, 100) : undefined
          const persistent = u['persistent'] === true
          const childSessionId = taskType === 'agent'
            ? (extractAcpChildSessionId(u) ?? (toolCallId ? s.subagentCallToChild.get(toolCallId) : undefined) ?? toolCallId ?? taskId)
            : undefined
          if (taskType === 'agent' && childSessionId) {
            s.registerSubagent(childSessionId, path, {
              taskId,
              ...(toolCallId ? { toolCallId } : {}),
              ...(desc ? { label: desc } : {}),
              status: 'running',
              background: isBg,
              emitTask: false,
            })
          }
          s.emittedAgentTaskIds.add(taskId)
          s.emitter.emit({
            kind: 'task_started',
            taskId,
            taskType,
            ...(nativeType ? { nativeType } : {}),
            ...(desc ? { description: desc } : {}),
            ...(toolCallId ? { toolCallId } : {}),
            ...(childSessionId ? { childSessionId } : {}),
            background: isBg,
            ...(persistent ? { persistent: true } : {}),
            // ACP does not implement targeted `stopTask`; marking false ensures UI exposes the manual-end fallback directly.
            stoppable: false,
          }, path)
          if (taskType === 'agent' && childSessionId) {
            this.startAntigravitySubagentTailer(s, childSessionId, [...path, childSessionId])
          }
        }
        break
      }
      case 'task_updated': {
        const taskId = typeof u['taskId'] === 'string' ? u['taskId'] : typeof u['task_id'] === 'string' ? u['task_id'] : undefined
        if (taskId) {
          const st = typeof u['status'] === 'string' ? u['status'].toLowerCase() : undefined
          if (st === 'completed' || st === 'done' || st === 'failed' || st === 'error' || st === 'stopped' || st === 'killed' || st === 'cancelled' || st === 'canceled') {
            s.bgTasks.delete(taskId)
            const finalStatus = st === 'completed' || st === 'done' ? 'completed' : st === 'failed' || st === 'error' ? 'failed' : 'stopped'
            s.markSubagentStatus(taskId, finalStatus === 'completed' ? 'done' : finalStatus)
            const endSummary = typeof u['summary'] === 'string' ? u['summary'].slice(0, 16_384) : typeof u['description'] === 'string' ? u['description'].slice(0, 16_384) : undefined
            s.emitter.emit({ kind: 'task_ended', taskId, status: finalStatus, ...(endSummary ? { summary: endSummary } : {}) }, path)
          } else {
            if (u['background'] === true) s.bgTasks.add(taskId)
            const desc = typeof u['description'] === 'string' ? u['description'].slice(0, 2_000) : typeof u['summary'] === 'string' ? u['summary'].slice(0, 2_000) : undefined
            s.emitter.emit({
              kind: 'task_updated',
              taskId,
              ...(st === 'running' || st === 'pending' || st === 'paused' ? { status: st } : {}),
              ...(u['background'] === true ? { background: true } : {}),
              ...(desc ? { description: desc } : {}),
            }, path)
          }
        }
        break
      }
      case 'task_ended': {
        const taskId = typeof u['taskId'] === 'string' ? u['taskId'] : typeof u['task_id'] === 'string' ? u['task_id'] : undefined
        if (taskId) {
          s.bgTasks.delete(taskId)
          const st = u['status'] === 'failed' ? 'failed' : u['status'] === 'stopped' ? 'stopped' : 'completed'
          s.markSubagentStatus(taskId, st === 'completed' ? 'done' : st)
          s.emitter.emit({ kind: 'task_ended', taskId, status: st, ...(typeof u['summary'] === 'string' ? { summary: u['summary'].slice(0, 4_000) } : {}) }, path)
        }
        break
      }
      case 'cursor_update': {
        if (isRoot) s.handleCursorUpdate(u)
        break
      }
      case 'session_rewound': {
        if (isRoot) {
          const cid = typeof u['cursorId'] === 'string' ? u['cursorId'] : typeof u['cursor_id'] === 'string' ? u['cursor_id'] : undefined
          if (cid) s.handleSessionRewound(cid)
        }
        break
      }
      case 'plan': {
        const rawEntries = Array.isArray(u['entries']) ? u['entries'] : []
        const entries = rawEntries.filter(isRec).slice(0, 200).map((e) => ({
          text: String(e['content'] ?? '').slice(0, 2_000),
          status: e['status'] === 'completed' ? 'done' as const : e['status'] === 'in_progress' ? 'running' as const : 'pending' as const,
        }))
        s.emitter.emit({ kind: 'plan', entries }, path)
        break
      }
      case 'usage_update': {
        const nonNeg = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined)
        const used = nonNeg(u['used']) ?? nonNeg(u['tokens'])
        const size = nonNeg(u['size']) ?? nonNeg(u['contextWindow'])
        const embeddedTokens = extractAcpTokenUsage(
          u['usage'] ?? (isRec(u['_meta']) ? u['_meta']['usage'] : undefined) ?? u,
        )
        if (!isRoot) {
          // Subagent `usage_update` must never poison the root attempt's `attemptEmittedTokens` flag
          // or overwrite the root session's context occupancy bar.
          if (embeddedTokens !== undefined) {
            const sig = `${embeddedTokens.input}:${embeddedTokens.output}:${embeddedTokens.cacheRead ?? 0}:${embeddedTokens.cacheWrite ?? 0}:${embeddedTokens.reasoning ?? 0}`
            const laneKey = path.join('\u0000')
            if (s.lastSubagentUsageSig.get(laneKey) !== sig) {
              if (s.lastSubagentUsageSig.size >= 128) s.lastSubagentUsageSig.clear()
              s.lastSubagentUsageSig.set(laneKey, sig)
              s.emitter.emit({ kind: 'usage', usage: { tokens: embeddedTokens } }, path)
            }
          }
          break
        }
        const hasContext = used !== undefined || size !== undefined
        if (s.running) {
          // Buffer root `embeddedTokens` until the active `session/prompt` attempt settles so cumulative/repeated
          // `usage_update` ticks and `PromptResponse.usage` never double-count, while streaming `context` live.
          if (embeddedTokens !== undefined && !s.attemptEmittedTokens) {
            s.pendingAttemptTokens = embeddedTokens
          }
          if (hasContext) {
            s.emitter.emit({
              kind: 'usage',
              usage: {
                context: {
                  tokens: used ?? null,
                  contextWindow: size ?? null,
                  percent: used !== undefined && size !== undefined && size > 0 ? Math.min(100, Math.round((used / size) * 1000) / 10) : null,
                },
              },
            })
          }
        } else {
          // Post-response `usage_update`: only emit `tokens` when `PromptResponse.usage` did not already settle them.
          const includeLateTokens = embeddedTokens !== undefined && !s.attemptEmittedTokens
          if (includeLateTokens) s.attemptEmittedTokens = true
          if (hasContext || includeLateTokens) {
            s.emitter.emit({
              kind: 'usage',
              usage: {
                ...(hasContext ? {
                  context: {
                    tokens: used ?? null,
                    contextWindow: size ?? null,
                    percent: used !== undefined && size !== undefined && size > 0 ? Math.min(100, Math.round((used / size) * 1000) / 10) : null,
                  },
                } : {}),
                ...(includeLateTokens ? { tokens: embeddedTokens! } : {}),
              },
            })
          }
        }
        break
      }
      case 'config_option_update': {
        const next = configOptionsOf(u['configOptions'])
        if (next.length === 0) break
        s.config = next
        this.listed.config = next
        const rawModel = findOption(next, 'model')?.currentValue
        if (rawModel !== undefined) {
          if (this.opts.dialect?.transformModels && this.listed.rawModels.length > 0) {
            const tr = this.opts.dialect.transformModels(this.listed.rawModels, rawModel)
            const nextModel = tr.model ?? rawModel
            if (nextModel !== s.model) { s.model = nextModel; s.emitter.emit({ kind: 'model', model: nextModel }) }
            if (tr.effort !== undefined && tr.effort !== s.effort) { s.effort = tr.effort; s.emitter.emit({ kind: 'effort', effort: tr.effort }) }
          } else {
            const parsedModel = parseCompositeModelEffort(rawModel, next)
            const nextModel = parsedModel?.baseModel ?? rawModel
            if (nextModel !== s.model) {
              s.model = nextModel
              s.emitter.emit({ kind: 'model', model: nextModel })
            }
          }
        }
        const effort = findEffortOption(next)?.currentValue
        if (effort !== undefined && effort !== s.effort) { s.effort = effort; s.emitter.emit({ kind: 'effort', effort }) }
        // Only read the `'mode'` option for interaction `modeId`/`planMode`: permission config options
        // (`allow_all`, `permissionMode`) must NEVER overwrite interaction `modeId` or `planMode`.
        const modeVal = findOption(next, 'mode')?.currentValue?.trim()
        if (modeVal) {
          const cleanRaw = modeVal.slice(0, 120)
          const fullMode = this.opts.dialect?.fullAccessMode
          const wireFull = s.fullAccessWireModeId ?? fullMode?.wireModeId ?? this.opts.dialect?.permissionModes?.full
          const inSyntheticFull = Boolean(
            fullMode
            && s.mode === 'full'
            && (s.modeId === fullMode.id || (s.planMode && s.fullAccessWireModeId !== undefined)),
          )
          const clean = inSyntheticFull && wireFull !== undefined && cleanRaw === wireFull
            ? fullMode!.id
            : cleanRaw
          const nextPlan = isPlanModeId(clean)
          if (!nextPlan && clean !== fullMode?.id) {
            s.fullAccessWireModeId = undefined
          }
          if (clean !== s.modeId || nextPlan !== s.planMode) {
            s.modeId = clean
            s.planMode = nextPlan
            s.emitter.emit({ kind: 'mode_changed', modeId: clean, planMode: nextPlan })
          }
        }
        break
      }
      case 'compaction_update': {
        const status = String(u['status'] ?? '')
        if (status === 'started' || status === 'running' || status === 'in_progress') s.emitter.emit({ kind: 'compaction_started' })
        else if (status === 'completed' || status === 'failed' || status === 'aborted' || status === 'cancelled') {
          s.emitter.emit({ kind: 'compaction_ended', outcome: status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'aborted' })
        }
        break
      }
      case 'session_info_update': {
        if (typeof u['title'] === 'string' && u['title'].trim()) {
          const cleanTitle = cleanSessionTitle(u['title'], { fromModel: true })
          if (cleanTitle) {
            s.emitter.emit({ kind: 'session_title', title: cleanTitle, source: this.opts.dialectId ?? 'acp' })
          }
        }
        const comp = this.opts.dialect?.compactionFromInfo?.(u)
        if (comp === 'started') s.emitter.emit({ kind: 'compaction_started' })
        else if (comp) s.emitter.emit({ kind: 'compaction_ended', outcome: comp })
        const retry = this.opts.dialect?.retryFromInfo?.(u)
        if (retry) s.emitter.emit({ kind: 'retry', attempt: retry.attempt, ...(retry.reason ? { reason: retry.reason } : {}) })
        break
      }
      case 'available_commands_update':
      case 'current_mode_update':
      case 'user_message_chunk':
        break
      default:
        // Forward-compatible handling of unknown future ACP `sessionUpdate` kinds:
        // emit at most one quiet diagnostic notice per session and silently ignore subsequent ones.
        if (typeof u['sessionUpdate'] === 'string' && !s.reportedUnknownUpdate) {
          s.reportedUnknownUpdate = true
          s.emitter.emit({
            kind: 'notice',
            tone: 'info',
            code: 'E_ACP_UNKNOWN_UPDATE',
            text: u['sessionUpdate'].slice(0, 200),
            details: { quiet: true },
          })
        }
        break
    }
  }

  private onRequest(method: string, p: Record<string, unknown> | undefined, ctx: AcpRequestContext): Promise<unknown> {
    const reqSid = typeof p?.['sessionId'] === 'string' ? p['sessionId'] : undefined
    // Read-only side-ask forks ALWAYS decline every tool permission or elicitation request
    if (reqSid && this.sideAskCaptures.has(reqSid)) {
      if (method === 'session/request_permission') {
        const rawOpts = Array.isArray(p?.['options']) ? p['options'].filter(isRec) : []
        const deny = rawOpts.find((o) => kindOf(o['kind']) === 'deny' && typeof o['optionId'] === 'string' && o['optionId'].trim() !== '')
        return Promise.resolve(deny ? { outcome: { outcome: 'selected', optionId: String(deny['optionId']) } } : { outcome: { outcome: 'cancelled' } })
      }
      if (method === 'elicitation/create' || method === 'session/request_form') {
        return Promise.resolve({ action: 'decline' })
      }
    }

    if (method === 'session/request_permission') {
      const s = this.byAcpId(reqSid)
      if (s === undefined) return Promise.reject({ code: -32603, message: 'unknown session' })
      const rawOpts = Array.isArray(p?.['options']) ? p['options'] : []
      const seenOptionIds = new Set<string>()
      const options: Array<{ id: string; kind: 'allow_once' | 'allow_always' | 'deny'; name: string; nativeKind?: string }> = []
      for (const rawOpt of rawOpts) {
        if (!isRec(rawOpt)) continue
        const rawId = typeof rawOpt['optionId'] === 'string' ? rawOpt['optionId'].trim() : ''
        if (!rawId || seenOptionIds.has(rawId)) continue
        seenOptionIds.add(rawId)
        const rawName = typeof rawOpt['name'] === 'string' && rawOpt['name'].trim() ? rawOpt['name'].trim() : rawId
        const nativeKind = typeof rawOpt['kind'] === 'string' && rawOpt['kind'].trim() ? rawOpt['kind'].trim().slice(0, 100) : undefined
        options.push({
          id: rawId.slice(0, 200),
          kind: kindOf(rawOpt['kind']),
          name: clampChars(rawName, 500),
          ...(nativeKind ? { nativeKind } : {}),
        })
        if (options.length >= 20) break
      }
      if (options.length === 0) {
        return Promise.resolve({ outcome: { outcome: 'cancelled' } })
      }
      // Full permission mode auto-approves permission requests when allowed by the dialect,
      // but never auto-approves question-style interaction permissions (e.g. Antigravity `interaction_*`).
      const isQuestion = Boolean(p && this.opts.dialect?.isQuestionPermission?.(p))
      const call = isRec(p?.['toolCall']) ? p!['toolCall'] : {}
      const permToolName = typeof call['name'] === 'string' && call['name'].trim()
        ? call['name'].trim()
        : (typeof call['title'] === 'string' ? call['title'].trim() : '')
      if (permToolName) {
        this.recordObservedNativeTool(s, permToolName)
      }
      // Native-tool-first Bot security boundary:
      //  - Strictly allow authorized MCP servers (`anywhere`, `anywhere-memory`, bound `ext_<slug>`) and block unapproved personal MCPs.
      //  - Allow native executor tools (`read_file`, `write_file`, `edit_file`, `run_command`, `search_web`, `schedule`, etc.)
      //    on non-sensitive paths, while blocking sensitive host credential/config/rc/system paths.
      const isHeadlessWorkerBot = isHeadlessBotRuntime(s.botRuntime)
      let botExplicitAsk = false
      if (s.botRuntime && (!isQuestion || isHeadlessWorkerBot)) {
        const toolName = isQuestion ? 'AskUserQuestion' : permToolName
        const callInput = call['rawInput'] !== undefined ? call['rawInput'] : call['args']
        const permissionKindForBot = typeof call['kind'] === 'string' ? call['kind'] : ''
        const decision = evaluateBotToolPermission(toolName, callInput, {
          allowedMcpServerNames: s.botRuntime.allowedMcpServerNames,
          cwd: s.cwd ?? s.botRuntime.workingDir ?? s.botRuntime.workspaceDir,
          hostHomeDir: s.botRuntime.hostHomeDir,
          botHomeDir: s.botRuntime.homeDir,
          botWorkspaceDir: s.botRuntime.workspaceDir,
          botExtraAllowedDirs: resolveBotSafeRuntimeDirs(s.botRuntime),
          ...(s.sessionAttachmentDir ? { botReadOnlyAttachmentDirs: [s.sessionAttachmentDir] } : {}),
          botKind: s.botRuntime.botKind,
          engine: s.botRuntime.executorEngine,
          permissionMode: s.planMode ? 'read' : s.mode,
          permissionModeId: s.planMode
            ? 'plan'
            : (s.modeId ?? (s.mode === (s.botRuntime.permissionMode ?? 'full') ? s.botRuntime.permissionModeId : undefined)),
          ...(s.botRuntime.executionStance ? { executionStance: s.botRuntime.executionStance } : {}),
          ...(s.botRuntime.nativeToolPolicy ? { nativeToolPolicy: s.botRuntime.nativeToolPolicy } : {}),
          ...(s.botRuntime.headless !== undefined ? { headless: s.botRuntime.headless } : {}),
          ...(s.botRuntime.codeWritePolicy ? { codeWritePolicy: s.botRuntime.codeWritePolicy } : {}),
          ...(s.botRuntime.docsEnabled !== undefined ? { docsEnabled: s.botRuntime.docsEnabled } : {}),
          ...(permissionKindForBot ? { acpToolKind: permissionKindForBot } : {}),
        })
        if (decision.action === 'allow') {
          const allowOpt = options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind === 'allow_always')
          if (allowOpt) return Promise.resolve({ outcome: { outcome: 'selected', optionId: allowOpt.id } })
        }
        if (decision.action === 'deny') {
          const deniedLabel = typeof call['title'] === 'string' && call['title'].trim()
            ? call['title'].trim()
            : (toolName || 'tool')
          s.recordBotSandboxDenial(deniedLabel, decision.category)
          const denyOpt = options.find((o) => o.kind === 'deny')
            ?? options.find((o) => o.nativeKind === 'reject_once' || o.nativeKind === 'reject_always')
          return Promise.resolve(denyOpt ? { outcome: { outcome: 'selected', optionId: denyOpt.id } } : { outcome: { outcome: 'cancelled' } })
        }
        // `action === 'ask'`: must reach interactive user approval card; never auto-approve below!
        botExplicitAsk = true
      }
      // Read-only tool calls never need a human: ACP clients classify them with `kind: read|search|think`.
      // This mirrors what the native "auto" modes do and keeps read/plan sessions from stalling on lookups.
      const requireHuman = this.opts.dialect?.requireHumanApproval?.(p ?? {}) === true
      const permissionKind = typeof call['kind'] === 'string' ? call['kind'] : ''
      const isReadOnlyKind = permissionKind === 'read' || permissionKind === 'search' || permissionKind === 'think'
      if (!isQuestion && !requireHuman && !botExplicitAsk && isReadOnlyKind && this.opts.dialect?.autoApproveReadTools !== false) {
        const allowOpt = options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind === 'allow_always')
        if (allowOpt) {
          if (!s.readAutoApprovedNoticed) {
            s.readAutoApprovedNoticed = true
            s.emitter.emit({
              kind: 'notice',
              tone: 'info',
              code: 'E_ACP_READ_AUTO_APPROVED',
              text: 'Read-only tool calls are approved automatically in every permission tier; edits and commands still follow the session tier.',
            })
          }
          return Promise.resolve({ outcome: { outcome: 'selected', optionId: allowOpt.id } })
        }
      }
      if (!isQuestion && !requireHuman && !botExplicitAsk && s.mode === 'full' && !s.planMode) {
        if (this.opts.dialect?.autoApproveInFullMode) {
          const allowOpt = options.find((o) => o.kind === 'allow_always') ?? options.find((o) => o.kind === 'allow_once')
          if (allowOpt) return Promise.resolve({ outcome: { outcome: 'selected', optionId: allowOpt.id } })
        } else if (!s.fullModeWarned) {
          // Safe fallback: show the card, but say clearly why full mode did not suppress it.
          s.fullModeWarned = true
          s.emitter.emit({
            kind: 'notice',
            tone: 'warn',
            code: 'E_ACP_FULL_MODE_UNSUPPORTED',
            text: 'This ACP agent does not support auto-approval: the session is in full access, but each permission request still needs a click.',
          })
        }
      }
      if (ctx.signal.aborted) {
        return Promise.resolve({ outcome: { outcome: 'cancelled' } })
      }
      const requestId = `acp-${String(call['toolCallId'] ?? randomUUID().slice(0, 8))}-${String(++s.requestSeq)}`
      return new Promise((resolve) => {
        const onAbort = (): void => {
          if (!s.pending.delete(requestId)) return
          s.emitter.emit({ kind: 'app_request_cancelled', requestId })
          resolve({ outcome: { outcome: 'cancelled' } })
        }
        ctx.signal.addEventListener('abort', onAbort, { once: true })
        s.pending.set(requestId, {
          resolve: (input) => {
            ctx.signal.removeEventListener('abort', onAbort)
            if (!input) { resolve({ outcome: { outcome: 'cancelled' } }); return }
            const answerId = isQuestion && input.answers
              ? Object.values(input.answers).find((v) => typeof v === 'string' && v.trim() !== '')
              : undefined
            const chosenId = input.optionId
              ?? (answerId && options.some((o) => o.id === answerId) ? answerId : undefined)
              ?? options.find((o) => o.kind === input.decision)?.id
            resolve(chosenId ? { outcome: { outcome: 'selected', optionId: chosenId } } : { outcome: { outcome: 'cancelled' } })
          },
        })
        const actionText = clampChars(String(call['title'] ?? 'The agent asks for permission'), 2_000)
        const questionOpts = isQuestion
          ? (() => {
              const filtered = options.filter((o) => o.id !== '__ask_question_skip__')
              return (filtered.length > 0 ? filtered : options).map((o) => ({
                id: o.id.slice(0, 200),
                label: clampChars(o.name, 2_000),
              }))
            })()
          : undefined
        s.emitter.emit({
          kind: 'app_request',
          requestId,
          type: method,
          requestKind: isQuestion ? 'question' : 'approval',
          action: actionText,
          ...(typeof call['toolCallId'] === 'string' && call['toolCallId'] !== '' ? { callId: call['toolCallId'].slice(0, 200) } : {}),
          options,
          optionsSource: 'native',
          ...(isQuestion && questionOpts && questionOpts.length > 0
            ? { questions: [{ id: 'q1', text: actionText, options: questionOpts, allowOther: false }] }
            : {}),
        })
      })
    }

    // Declarative vendor-specific incoming JSON-RPC request handling (Orca dialect.settleRequest parity:
    // Cursor `cursor/create_plan`/`cursor/update_todos`/`cursor/task`/`cursor/generate_image`,
    // Qwen `craft/drainMidTurnQueue`/`_qwencode/start_turn`, Devin `cognition.ai/cloudSetup` reject).
    const settledByDialect = this.opts.dialect?.settleRequest?.(method, p)
    if (settledByDialect?.handled) {
      if ('reject' in settledByDialect) {
        return Promise.reject(settledByDialect.reject)
      }
      if (settledByDialect.text) {
        const targetSession = reqSid
          ? this.byAcpId(reqSid)
          : (this.sessions.size === 1 ? this.sessions.values().next().value as AcpSession : undefined)
        targetSession?.emitter.emit({ kind: 'text_delta', text: `\n${settledByDialect.text}\n` })
      }
      return Promise.resolve(settledByDialect.result)
    }

    // Structured ACP user question / elicitation form (Antigravity, OpenCode, Devin, etc.) — NEVER auto-approved
    if (method === 'elicitation/create' || method === 'session/request_form') {
      const s = reqSid
        ? this.byAcpId(reqSid)
        : (this.sessions.size === 1 ? this.sessions.values().next().value as AcpSession : undefined)
      if (!s) return Promise.resolve({ action: 'decline' })
      if (isHeadlessBotRuntime(s.botRuntime)) {
        s.recordBotSandboxDenial('AskUserQuestion', 'headless_worker')
        return Promise.resolve({ action: 'decline' })
      }
      if (ctx.signal.aborted) return Promise.resolve({ action: 'cancel' })
      const requestId = `acp-form-${randomUUID().slice(0, 8)}`
      const parsed = parseAcpElicitationForm(p)
      return new Promise((resolve) => {
        const onAbort = (): void => {
          if (!s.pending.delete(requestId)) return
          s.emitter.emit({ kind: 'app_request_cancelled', requestId })
          resolve({ action: 'cancel' })
        }
        ctx.signal.addEventListener('abort', onAbort, { once: true })
        s.pending.set(requestId, {
          resolve: (input) => {
            ctx.signal.removeEventListener('abort', onAbort)
            if (input === null) { resolve({ action: 'cancel' }); return }
            if (!input.answers) { resolve({ action: 'decline' }); return }
            resolve({ action: 'accept', content: encodeAcpElicitationAnswers(parsed, input.answers) })
          },
        })
        s.emitter.emit({
          kind: 'app_request',
          requestId,
          type: method,
          requestKind: 'question',
          action: parsed.action,
          ...(parsed.callId ? { callId: parsed.callId } : {}),
          questions: parsed.questions,
        })
      })
    }

    // Structured Cursor AskQuestion extension (`cursor/ask_question`) — NEVER auto-approved even in full mode
    if (method === 'cursor/ask_question') {
      if (reqSid && this.sideAskCaptures.has(reqSid)) {
        return Promise.resolve({ outcome: { outcome: 'cancelled' } })
      }
      const s = reqSid
        ? this.byAcpId(reqSid)
        : (this.sessions.size === 1 ? this.sessions.values().next().value as AcpSession : undefined)
      if (!s) return Promise.resolve({ outcome: { outcome: 'cancelled' } })
      if (isHeadlessBotRuntime(s.botRuntime)) {
        s.recordBotSandboxDenial('AskUserQuestion', 'headless_worker')
        return Promise.resolve({ outcome: { outcome: 'skipped', reason: 'Headless worker bot cannot prompt for user input' } })
      }
      if (ctx.signal.aborted) return Promise.resolve({ outcome: { outcome: 'cancelled' } })
      const rawQuestions = Array.isArray(p?.['questions']) ? p!['questions'] : []
      const parsedQuestions = rawQuestions.filter(isRec).slice(0, 50).map((q, idx) => {
        const qId = typeof q['id'] === 'string' && q['id'].trim() ? q['id'].trim().slice(0, 200) : `q_${idx + 1}`
        const prompt = typeof q['prompt'] === 'string' && q['prompt'].trim() ? q['prompt'].trim() : qId
        const rawOpts = Array.isArray(q['options']) ? q['options'] : []
        const opts = rawOpts.filter(isRec).slice(0, 100).map((o, oIdx) => {
          const oid = typeof o['id'] === 'string' && o['id'].trim() ? o['id'].trim().slice(0, 200) : `opt_${oIdx + 1}`
          const label = typeof o['label'] === 'string' && o['label'].trim() ? o['label'].trim() : oid
          return { id: oid, label: clampChars(label, 2_000) }
        })
        const allowMultiple = q['allowMultiple'] === true
        return {
          id: qId,
          text: clampChars(prompt, 10_000),
          options: opts,
          ...(allowMultiple ? { multi: true } : {}),
          allowOther: opts.length === 0,
        }
      })
      if (parsedQuestions.length === 0) {
        return Promise.resolve({ outcome: { outcome: 'skipped', reason: 'No questions provided' } })
      }
      const toolCallId = typeof p?.['toolCallId'] === 'string' && p['toolCallId'].trim() ? p['toolCallId'].trim() : undefined
      const title = typeof p?.['title'] === 'string' && p['title'].trim() ? p['title'].trim() : parsedQuestions[0]!.text
      const requestId = `acp-cursor-q-${toolCallId ?? randomUUID().slice(0, 8)}-${String(++s.requestSeq)}`
      return new Promise((resolve) => {
        const onAbort = (): void => {
          if (!s.pending.delete(requestId)) return
          s.emitter.emit({ kind: 'app_request_cancelled', requestId })
          resolve({ outcome: { outcome: 'cancelled' } })
        }
        ctx.signal.addEventListener('abort', onAbort, { once: true })
        s.pending.set(requestId, {
          resolve: (input) => {
            ctx.signal.removeEventListener('abort', onAbort)
            if (!input?.answers) {
              resolve(input?.decision === 'deny'
                ? { outcome: { outcome: 'skipped', reason: input.message?.trim() || 'User declined to answer' } }
                : { outcome: { outcome: 'cancelled' } })
              return
            }
            const answers: Array<{ questionId: string; selectedOptionIds: string[] }> = []
            for (const q of parsedQuestions) {
              const rawVal = input.answers[q.id]
              if (typeof rawVal !== 'string' || !rawVal.trim()) continue
              let selectedOptionIds: string[] = [rawVal]
              if (q.multi) {
                try {
                  const decoded: unknown = JSON.parse(rawVal)
                  if (Array.isArray(decoded) && decoded.every((v) => typeof v === 'string')) {
                    selectedOptionIds = decoded.filter((v) => v.trim().length > 0)
                  }
                } catch {
                  // Single value fallback
                }
              }
              if (selectedOptionIds.length > 0) {
                answers.push({ questionId: q.id, selectedOptionIds })
              }
            }
            if (answers.length === 0) {
              resolve({ outcome: { outcome: 'skipped', reason: 'User skipped questions' } })
              return
            }
            resolve({ outcome: { outcome: 'answered', answers } })
          },
        })
        s.emitter.emit({
          kind: 'app_request',
          requestId,
          type: method,
          requestKind: 'question',
          action: clampChars(title, 2_000),
          ...(toolCallId ? { callId: toolCallId.slice(0, 200) } : {}),
          questions: parsedQuestions,
        })
      })
    }

    return Promise.reject({ code: -32601, message: `method not found: ${method}` })
  }

  catalog(): CatalogInfo {
    const models = this.listed.models.map((m) => ({ ...m, ...(m.efforts !== undefined ? { efforts: [...m.efforts] } : {}) }))
    const model = this.listed.currentModel ?? findOption(this.listed.config, 'model')?.currentValue
    const effort = this.listed.currentEffort ?? findEffortOption(this.listed.config)?.currentValue
    return {
      models,
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      canSwitch: true,
      source: models.length > 0 || this.listed.config.length > 0 ? 'runtime' : 'static',
    }
  }

  /**
   * Orca `K$l` parity: wrap `session/new`, `session/load`, and `session/resume` so `-32000`
   * authentication challenges try the next advertised `authMethods[]` entry and retry once.
   */
  async withAcpAuthRetry<T>(rpc: AcpJsonRpcPeer, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (err) {
      if (
        err instanceof AcpRpcError
        && err.code === -32000
        && !rpc.closed
        && this.opts.dialect?.nonAuthServerError?.({ code: err.code, message: err.message, data: err.data }) !== true
      ) {
        const nextAuth = this.advertisedAuth.find((id) => !this.triedAuth.has(id))
        if (nextAuth) {
          this.triedAuth.add(nextAuth)
          await rpc.request('authenticate', { methodId: nextAuth }, { timeoutMs: 15_000 })
          return await fn()
        }
      }
      throw err
    }
  }

  async close(): Promise<void> {
    this.closeGeneration++
    if (this.retired) this.retiredClosed = true
    this.starting = undefined
    this.advertisedAuth = []
    this.triedAuth.clear()
    this.cancelIdleReclaim()
    const beforeCaps = this.capabilityFingerprint()
    const markExplicit = this.markActiveExplicitClose
    this.markActiveExplicitClose = undefined
    markExplicit?.()
    const proc = this.proc
    this.proc = undefined
    const rpc = this.rpc
    this.rpc = undefined
    this.serverVersion = undefined
    this.steerSupported = false
    this.steerMethodActive = undefined
    this.retireWhenIdle = false
    this.recomputeVersionedSpec()
    const capsChanged = this.capabilityFingerprint() !== beforeCaps
    rpc?.close()
    for (const s of [...this.sessions]) {
      s.cancelIdle()
      s.clearRetryTimer()
      s.initializing = false
      s.applyingInitialMode = false
      s.deferredTier = undefined
      s.deferredModeId = undefined
      s.deferredFlushPromise = undefined
      const wasRunning = s.running
      s.dead = true
      s.running = false
      s.turnEpoch++
      for (const [reqId, p] of s.pending) {
        s.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId })
        p.resolve(null)
      }
      s.pending.clear()
      s.calls.clear()
      s.bgTasks.clear()
      s.toolCallDescriptions.clear()
      s.stopSubagentTailers({ clearCursors: true, settleRunning: 'stopped' })
      if (wasRunning) {
        s.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
      }
    }
    this.sessions.clear()
    this.historyCaptures.clear()
    this.sideAskCaptures.clear()
    this.forkReplayCaptures.clear()
    this.commandProbeCaptures.clear()
    this.earlySessionCommands.clear()
    this.earlySessionModes.clear()
    try {
      if (proc) await proc.stop().catch(() => undefined)
      this.ownershipHandle?.remove()
      this.ownershipHandle = undefined
    } finally {
      if (this.retired) this.retiredClosed = true
      if (capsChanged) {
        this.notifyCapabilitiesChanged()
      }
      this.fireClosedCallbacks()
    }
  }
}

function extractAcpLocations(raw: unknown): Array<{ path: string; line?: number }> {
  if (!Array.isArray(raw)) return []
  const out: Array<{ path: string; line?: number }> = []
  for (const item of raw) {
    if (!isRec(item) || typeof item['path'] !== 'string' || !item['path']) continue
    out.push({ path: item['path'], ...(typeof item['line'] === 'number' ? { line: item['line'] } : {}) })
  }
  return out
}

function parseEpochMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000)
  if (typeof raw === 'string' && raw.trim()) {
    const n = Date.parse(raw)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

export function createAcpAdapter(spec: LaunchSpec, options: AcpAdapterOptions = {}): AgentAdapter {
  const diagnostics = new CliDiagnosticsCollector()
  let host = new AcpHost(spec, options, diagnostics)
  const botHosts = new Map<string, AcpHost>()
  const drainingHosts = new Set<AcpHost>()
  const hostCapDetachers = new WeakMap<AcpHost, () => void>()
  const adapterCapListeners = new Set<() => void>()
  const notifyAdapterCapChanged = (): void => {
    for (const cb of [...adapterCapListeners]) {
      try { cb() } catch { /* listener errors must not disrupt ACP lifecycle */ }
    }
  }
  const attachHostCaps = (target: AcpHost): void => {
    if (hostCapDetachers.has(target)) return
    hostCapDetachers.set(target, target.onCapabilitiesChanged(notifyAdapterCapChanged))
  }
  const detachHostCaps = (target: AcpHost): void => {
    const off = hostCapDetachers.get(target)
    if (off) {
      off()
      hostCapDetachers.delete(target)
    }
  }
  attachHostCaps(host)

  const retireToDraining = (targetHost: AcpHost, replaceFn: (next: AcpHost) => void): AcpHost => {
    drainingHosts.add(targetHost)
    detachHostCaps(targetHost)
    targetHost.markRetireWhenIdle(() => {
      drainingHosts.delete(targetHost)
    })
    const fresh = targetHost.cloneFreshHost()
    attachHostCaps(fresh)
    replaceFn(fresh)
    return fresh
  }

  const rotateHostIfBinaryUpgraded = async (
    getCurrent: () => AcpHost | undefined,
    replaceFn: (next: AcpHost) => void,
    checkOpts: { bypassStatCache?: boolean; candidateBinPath?: string; forceRotate?: boolean } = {},
  ): Promise<{ host: AcpHost; upgraded: boolean }> => {
    const targetHost = getCurrent()
    if (!targetHost) throw new Error('ACP host missing')
    const upgraded = checkOpts.forceRotate === true
      ? true
      : await targetHost.isBinaryUpgraded({
          bypassStatCache: checkOpts.bypassStatCache === true,
          ...(checkOpts.candidateBinPath ? { candidateBinPath: checkOpts.candidateBinPath } : {}),
        })
    if (!upgraded) return { host: getCurrent() ?? targetHost, upgraded: false }
    // Re-check after await in case a concurrent caller already rotated this host.
    const latest = getCurrent()
    if (latest && latest !== targetHost) {
      return { host: latest, upgraded: true }
    }
    if (!targetHost.hasActiveWork()) {
      targetHost.invalidateForBinaryUpgrade({ resetDetectedVersion: true })
      await targetHost.close().catch(() => undefined)
      return { host: targetHost, upgraded: true }
    }
    const fresh = retireToDraining(targetHost, replaceFn)
    return { host: fresh, upgraded: true }
  }

  const refreshOneHost = async (
    getCurrent: () => AcpHost | undefined,
    replaceFn: (next: AcpHost) => void,
  ): Promise<void> => {
    const currentHost = getCurrent()
    if (!currentHost) return
    if (options.remote) {
      const probed = await currentHost.probeRemoteVersionFresh()
      if (!probed?.nextVer) return
      const prevVer = currentHost.effectiveVersion()
      if (prevVer && probed.nextVer !== prevVer) {
        const rotated = await rotateHostIfBinaryUpgraded(getCurrent, replaceFn, { forceRotate: true })
        rotated.host.applyDetectedVersion(probed.nextVer, { source: 'detect', rawVersion: probed.rawVer })
        return
      }
      currentHost.applyDetectedVersion(probed.nextVer, { source: 'detect', rawVersion: probed.rawVer })
      return
    }
    const bin = await currentHost.resolveLocalBinaryForRefresh()
    if (!bin) return
    const rotated = await rotateHostIfBinaryUpgraded(getCurrent, replaceFn, {
      bypassStatCache: true,
      candidateBinPath: bin,
    })
    const target = rotated.host
    const probed = await target.probeLocalVersionFresh(bin)
    if (!probed) return
    const nextCanonical = probed.parsedVersion ?? probed.rawVersion
    if (!rotated.upgraded && nextCanonical && target.effectiveVersion() && nextCanonical !== target.effectiveVersion()) {
      const dynRotated = await rotateHostIfBinaryUpgraded(getCurrent, replaceFn, { forceRotate: true })
      dynRotated.host.recordDetectedBinary(bin, probed.fingerprint)
      dynRotated.host.applyDetectedVersion(nextCanonical, { source: 'detect', rawVersion: probed.rawVersion })
      return
    }
    target.recordDetectedBinary(bin, probed.fingerprint)
    if (nextCanonical) {
      target.applyDetectedVersion(nextCanonical, { source: 'detect', rawVersion: probed.rawVersion })
    }
  }

  const engineId = options.dialectId ?? 'acp'
  const findSessionHost = (sessionId: string): { targetHost: AcpHost; session: AcpSession } | undefined => {
    const main = [...host.sessions].find((x) => x.sessionId === sessionId)
    if (main) return { targetHost: host, session: main }
    for (const bh of botHosts.values()) {
      const found = [...bh.sessions].find((x) => x.sessionId === sessionId)
      if (found) return { targetHost: bh, session: found }
    }
    for (const dh of drainingHosts) {
      const found = [...dh.sessions].find((x) => x.sessionId === sessionId)
      if (found) return { targetHost: dh, session: found }
    }
    return undefined
  }
  return {
    kind: options.dialectId ? `acp:${options.dialectId}` : 'acp',
    async detect(): Promise<DetectResult> {
      const baseSpec = host.currentAgentSpec()
      const hasVersionRules = Boolean(baseSpec?.versionRules?.length)
      const agentId = host.effectiveDialectId() ?? baseSpec?.id ?? 'acp'
      if (options.remote) {
        const path = await resolveRemoteAcpBinary(spec.command, options)
        if (!path) {
          host.setLastProbeStatus('missing')
          const diags = diagnostics.snapshot()
          return {
            found: false,
            signedIn: 'unknown',
            probeStatus: 'missing',
            ...(baseSpec?.installHint ? { upgradeHint: baseSpec.installHint } : {}),
            ...(diags.length > 0 ? { diagnostics: diags } : {}),
          }
        }
        const remoteBaseEnv = host.effectiveEnv()
        let probeStatus: CliProbeStatus = 'unprobed'
        const runRemoteVersion = async (): Promise<string | undefined> => {
          const probed = await probeRemoteCliVersion({
            remote: options.remote!,
            agentId,
            executable: path,
            ...(baseSpec?.versionArgs ? { versionArgs: baseSpec.versionArgs } : {}),
            ...(Object.keys(remoteBaseEnv).length > 0 ? { env: remoteBaseEnv } : {}),
            timeoutMs: 10_000,
            ...(baseSpec?.parseVersion ? { customParser: baseSpec.parseVersion } : {}),
          })
          probeStatus = probed.status
          host.setLastProbeStatus(probeStatus)
          if (!probed.ok) return undefined
          const displayVer = probed.parsedVersion ?? probed.rawVersion
          if (displayVer) {
            const prevVer = host.effectiveVersion()
            if (prevVer && displayVer !== prevVer) {
              await rotateHostIfBinaryUpgraded(() => host, (next) => { host = next }, { forceRotate: true })
            }
            host.applyDetectedVersion(displayVer, { source: 'detect', rawVersion: displayVer })
          }
          return displayVer
        }
        let version: string | undefined
        let signedIn: 'yes' | 'no' | 'unknown'
        if (hasVersionRules) {
          version = await runRemoteVersion()
          const activeSpec = host.currentAgentSpec()
          const authEnv = sanitizeAcpSpawnEnv(
            { ...(spec.env ?? {}), ...(activeSpec?.env ?? {}), ...(options.launchEnvOverrides ?? {}) },
            {
              stripKeys: activeSpec?.stripEnv,
              launchEnvOverrides: options.launchEnvOverrides,
              dialectId: agentId,
              scrubWindowsShell: activeSpec?.scrubWindowsShell,
            },
          )
          signedIn = await probeAcpAuthStatus(activeSpec, path, { ...(Object.keys(authEnv).length > 0 ? { env: authEnv } : {}), remote: options.remote })
        } else {
          const [probedVersion, auth] = await Promise.all([
            runRemoteVersion(),
            probeAcpAuthStatus(baseSpec, path, { ...(Object.keys(remoteBaseEnv).length > 0 ? { env: remoteBaseEnv } : {}), remote: options.remote }),
          ])
          version = probedVersion
          signedIn = auth
        }
        const compat = host.compatibility()
        const diags = diagnostics.snapshot()
        return {
          found: true,
          path,
          signedIn,
          ...(version ? { version } : {}),
          compatStatus: compat.status,
          ...(compat.minimumVersion ? { minimumVersion: compat.minimumVersion } : {}),
          ...(compat.warning ? { compatWarning: compat.warning } : {}),
          ...(compat.upgradeHint ? { upgradeHint: compat.upgradeHint } : {}),
          probeStatus,
          ...(diags.length > 0 ? { diagnostics: diags } : {}),
        }
      }
      const path = await resolveLocalAcpBinaryAsync(spec.command, options, spec.env)
      if (path === undefined) {
        host.setLastProbeStatus('missing')
        const diags = diagnostics.snapshot()
        return {
          found: false,
          signedIn: 'unknown',
          probeStatus: 'missing',
          ...(baseSpec?.installHint ? { upgradeHint: baseSpec.installHint } : {}),
          ...(diags.length > 0 ? { diagnostics: diags } : {}),
        }
      }
      const rotated = await rotateHostIfBinaryUpgraded(
        () => host,
        (next) => { host = next },
        { bypassStatCache: true, candidateBinPath: path },
      )
      const localSpec = host.currentAgentSpec()
      const localHasVersionRules = Boolean(localSpec?.versionRules?.length)
      let probeStatus: CliProbeStatus = 'unprobed'
      const runLocalVersion = async (): Promise<string | undefined> => {
        if (spec.command === process.execPath) {
          const fp = await statExecutableFingerprint(path, { bypassCache: true })
          host.recordDetectedBinary(path, fp)
          probeStatus = 'unprobed'
          host.setLastProbeStatus('unprobed')
          return undefined
        }
        const sanitizedOverride = sanitizeAcpSpawnEnv(
          { ...(localSpec?.env ?? {}), ...(spec.env ?? {}), ...(options.launchEnvOverrides ?? {}) },
          {
            stripKeys: localSpec?.stripEnv,
            launchEnvOverrides: options.launchEnvOverrides,
            dialectId: agentId,
            scrubWindowsShell: localSpec?.scrubWindowsShell,
          },
        )
        const probed = await probeCliVersion({
          agentId,
          executable: path,
          ...(localSpec?.versionArgs ? { versionArgs: localSpec.versionArgs } : {}),
          ...(Object.keys(sanitizedOverride).length > 0 ? { env: sanitizedOverride } : {}),
          ...(localSpec?.stripEnv && localSpec.stripEnv.length > 0 ? { stripEnv: localSpec.stripEnv } : {}),
          ...(localSpec?.scrubWindowsShell ? { scrubWindowsShell: true } : {}),
          ...(localSpec?.parseVersion ? { customParser: localSpec.parseVersion } : {}),
          bypassCache: rotated.upgraded,
        })
        probeStatus = probed.status
        host.setLastProbeStatus(probed.status)
        const fp = probed.fingerprint ?? (await statExecutableFingerprint(path, { bypassCache: true }))
        if (!probed.ok) {
          host.recordDetectedBinary(path, fp)
          return undefined
        }
        const displayVer = probed.parsedVersion ?? probed.rawVersion
        if (displayVer) {
          if (!rotated.upgraded && host.effectiveVersion() && displayVer !== host.effectiveVersion()) {
            await rotateHostIfBinaryUpgraded(() => host, (next) => { host = next }, { forceRotate: true })
          }
          host.recordDetectedBinary(path, fp)
          host.applyDetectedVersion(displayVer, {
            source: 'detect',
            rawVersion: displayVer,
          })
        } else {
          host.recordDetectedBinary(path, fp)
        }
        return displayVer
      }
      let version: string | undefined
      let signedIn: 'yes' | 'no' | 'unknown'
      if (localHasVersionRules) {
        version = await runLocalVersion()
        const activeSpec = host.currentAgentSpec()
        const authEnv = sanitizeAcpSpawnEnv(
          { ...(spec.env ?? {}), ...(activeSpec?.env ?? {}), ...(options.launchEnvOverrides ?? {}) },
          {
            stripKeys: activeSpec?.stripEnv,
            launchEnvOverrides: options.launchEnvOverrides,
            dialectId: agentId,
            scrubWindowsShell: activeSpec?.scrubWindowsShell,
          },
        )
        signedIn = await probeAcpAuthStatus(activeSpec, path, { ...(Object.keys(authEnv).length > 0 ? { env: authEnv } : {}) })
      } else {
        const localAuthEnv = sanitizeAcpSpawnEnv(
          { ...(localSpec?.env ?? {}), ...(spec.env ?? {}), ...(options.launchEnvOverrides ?? {}) },
          {
            stripKeys: localSpec?.stripEnv,
            launchEnvOverrides: options.launchEnvOverrides,
            dialectId: agentId,
            scrubWindowsShell: localSpec?.scrubWindowsShell,
          },
        )
        const [probedVersion, auth] = await Promise.all([
          runLocalVersion(),
          probeAcpAuthStatus(localSpec, path, { ...(Object.keys(localAuthEnv).length > 0 ? { env: localAuthEnv } : {}) }),
        ])
        version = probedVersion
        signedIn = auth
      }
      const compat = host.compatibility()
      const diags = diagnostics.snapshot()
      return {
        found: true,
        path,
        signedIn,
        ...(version ? { version } : {}),
        compatStatus: compat.status,
        ...(compat.minimumVersion ? { minimumVersion: compat.minimumVersion } : {}),
        ...(compat.warning ? { compatWarning: compat.warning } : {}),
        ...(compat.upgradeHint ? { upgradeHint: compat.upgradeHint } : {}),
        probeStatus,
        ...(diags.length > 0 ? { diagnostics: diags } : {}),
      }
    },
    version(): string | undefined {
      return host.displayVersion()
    },
    compatibility(): CliCompatibilityInfo {
      return host.compatibility()
    },
    diagnostics(): readonly CliDiagnostic[] {
      return diagnostics.snapshot()
    },
    async refreshVersion(): Promise<void> {
      options.remote?.invalidateWhichCache?.()
      host.reloadBaseSpec()
      for (const bh of botHosts.values()) bh.reloadBaseSpec()
      await refreshOneHost(() => host, (next) => { host = next })
      for (const [k] of [...botHosts.entries()]) {
        await refreshOneHost(
          () => botHosts.get(k),
          (next) => {
            if (botHosts.has(k)) botHosts.set(k, next)
          },
        )
      }
    },
    async listModels(): Promise<ModelInfo[]> {
      const rotated = await rotateHostIfBinaryUpgraded(() => host, (next) => { host = next }, { bypassStatCache: false })
      const targetHost = rotated.host
      await targetHost.probeCatalogIfNeeded({ bypassCache: rotated.upgraded })
      return targetHost.catalog().models
    },
    async catalog(opts?: { background?: boolean; bypassCache?: boolean }): Promise<CatalogInfo> {
      const bypass = opts?.bypassCache === true
      const rotated = await rotateHostIfBinaryUpgraded(() => host, (next) => { host = next }, { bypassStatCache: bypass })
      const targetHost = rotated.host
      await targetHost.probeCatalogIfNeeded({ bypassCache: bypass || rotated.upgraded })
      return targetHost.catalog()
    },
    defaultModel(): string | undefined { return host.catalog().model },
    async probeCapabilities(): Promise<void> {
      const rotated = await rotateHostIfBinaryUpgraded(() => host, (next) => { host = next }, { bypassStatCache: true })
      const targetHost = rotated.host
      targetHost.activeOpsCount++
      try {
        await targetHost.ensure()
      } finally {
        targetHost.activeOpsCount = Math.max(0, targetHost.activeOpsCount - 1)
        targetHost.scheduleIdleReclaim()
      }
    },
    onCapabilitiesChanged(cb: () => void): () => void {
      adapterCapListeners.add(cb)
      return () => { adapterCapListeners.delete(cb) }
    },
    metadata() {
      const activeSpec = host.currentAgentSpec()
      const activeDialect = host.currentDialect()
      const defaultModes = activeDialect ? modesFromDialect(activeDialect) : []
      return {
        ...(activeSpec?.loginHint ? { loginHint: activeSpec.loginHint } : {}),
        ...(activeSpec?.loginCommand ? { loginCommand: activeSpec.loginCommand } : {}),
        ...(activeSpec?.resumeCommand ? { resumeCommand: activeSpec.resumeCommand } : {}),
        ...(defaultModes.length > 0 ? { defaultModes } : {}),
      }
    },
    capabilities(): AgentCapabilities {
      const activeSpec = host.currentAgentSpec()
      const activeDialect = host.currentDialect()
      const forkSupported = host.isForkAllowed()
      const resumeSupported = host.resumeAdvertised || host.loadAdvertised || activeDialect?.supportsResume === true
      const specNative = activeSpec?.nativeCapabilities
      const isAgy = host.isAntigravity()
      const liveNative = new Set<string>()
      for (const h of [host, ...botHosts.values()]) {
        for (const tn of h.probedNativeTools) liveNative.add(tn)
        for (const s of h.sessions) {
          for (const tn of s.observedNativeTools) liveNative.add(tn)
        }
      }
      const probedNativeTools = [...liveNative]
      const lowerProbed = new Set(probedNativeTools.map((t) => t.toLowerCase()))
      const probedHasBrowser = [...lowerProbed].some((t) => t === 'browser_subagent' || t === 'browser_use' || t.startsWith('browser_') || t.startsWith('playwright_'))
      const probedHasSchedule = lowerProbed.has('schedule') || lowerProbed.has('cron') || lowerProbed.has('cron_create') || lowerProbed.has('schedule_task')
      const probedHasReminder = lowerProbed.has('reminder') || lowerProbed.has('create_reminder')
      const probedHasMonitor = lowerProbed.has('watcher') || lowerProbed.has('monitor') || lowerProbed.has('create_watcher')
      const probedHasWeb = lowerProbed.has('search_web') || lowerProbed.has('web_search') || lowerProbed.has('web_fetch') || lowerProbed.has('read_url_content')

      const base: AgentCapabilities = {
        fork: forkSupported ? 'native' : 'none',
        ask: forkSupported ? ['fork'] : [],
        forkProbe: activeSpec?.capabilityOverrides?.fork !== undefined
          ? 'profile_override'
          : host.forkAdvertised === undefined
            ? 'unverified'
            : host.forkAdvertised
              ? 'verified'
              : 'not_advertised',
        steer: host.isSteerSupported(),
        queue: { supported: true, durable: false },
        withdraw: false,
        discover: host.listAdvertised,
        resume: resumeSupported,
        transport: 'acp',
        contextUsage: true,
        approvalEnforcement: true,
        commands: true,
        planMode: true,
        ...(activeDialect?.botToolsOff !== true && (host.allowsHttpMcp() || isAgy) ? { mcpServers: true } : {}),
        ...(Boolean(activeDialect?.compactCommand) || host.cachedCommands.some((c) => c.name === 'compact' || c.modeAction === 'compact') ? { compact: true } : {}),
        ...(activeDialect?.dropsPromptImages === true
          ? { imagePrompts: false }
          : host.imageAdvertised !== undefined
            ? { imagePrompts: host.imageAdvertised }
            : {}),
        ...((host.effectiveDialectId() ?? options.dialectId) ? { dialect: host.effectiveDialectId() ?? options.dialectId } : {}),
        nativeFs: specNative?.nativeFs ?? true,
        nativeExec: specNative?.nativeExec ?? true,
        nativeWeb: specNative?.nativeWeb ?? (isAgy || probedHasWeb),
        nativeBrowser: (specNative?.nativeBrowser ?? false) || probedHasBrowser,
        nativeSchedule: (specNative?.nativeSchedule ?? false) || probedHasSchedule,
        nativeReminder: (specNative?.nativeReminder ?? false) || probedHasReminder,
        nativeMonitor: (specNative?.nativeMonitor ?? false) || probedHasMonitor,
        ...(probedNativeTools.length > 0 ? { probedNativeTools } : {}),
      }
      return mergeAgentCapabilities(base, activeSpec?.capabilityOverrides)
    },
    async listCommands(opts?: { cwd?: string | undefined; sessionId?: string | undefined }): Promise<CommandListResult> {
      if (opts?.sessionId) {
        const active = findSessionHost(opts.sessionId)?.session
        if (active && !active.dead && !active.initializing) return active.listCommands()
      }
      const targetHost = host
      await targetHost.probeCommandsIfNeeded(opts?.cwd)
      const modes = targetHost.cachedModes.length > 0 ? targetHost.cachedModes : modesFromDialect(targetHost.currentDialect())
      return {
        commands: targetHost.cachedCommands,
        ...(modes.length > 0 ? { modes } : {}),
        source: 'runtime',
      }
    },
    async listSessions(cwd?: string): Promise<EngineSessionMeta[]> {
      const targetHost = host
      targetHost.activeOpsCount++
      try {
        const rpc = await targetHost.ensure()
        if (!targetHost.listAdvertised) return []
        const out: EngineSessionMeta[] = []
        let cursor: string | undefined
        for (let page = 0; page < 3 && out.length < 200; page++) {
          const params: Record<string, unknown> = { ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) }
          const reply = (await rpc.request('session/list', params, { timeoutMs: 20_000 })) as {
            sessions?: unknown[]
            nextCursor?: unknown
          } | undefined
          const items = Array.isArray(reply?.sessions) ? reply.sessions : []
          for (const raw of items) {
            if (!isRec(raw)) continue
            const id = typeof raw['sessionId'] === 'string' ? raw['sessionId'] : typeof raw['id'] === 'string' ? raw['id'] : undefined
            if (!id) continue
            const itemCwd = normalizeImportedCwd(raw['cwd'])
            const title = cleanSessionTitle(raw['title'], { fromModel: false }) ?? '(untitled)'
            const lastAt = parseEpochMs(raw['updatedAt'] ?? raw['lastAt'] ?? raw['updated_at'])
            const createdAt = parseEpochMs(raw['createdAt'] ?? raw['created_at'])
            out.push({
              engineRef: id,
              ...(itemCwd ? { cwd: itemCwd } : {}),
              title,
              ...(lastAt !== undefined ? { lastAt } : {}),
              ...(createdAt !== undefined ? { createdAt } : {}),
              startedBy: 'device',
              engine: engineId,
              sourceStore: 'acp-rpc',
              sourceLabel: options.agentSpec?.interop?.storeLabel ?? options.agentSpec?.name ?? engineId,
              canImportHistory: targetHost.loadAdvertised,
            })
          }
          const nextCursor = typeof reply?.nextCursor === 'string' && reply.nextCursor ? reply.nextCursor : undefined
          if (!nextCursor || nextCursor === cursor || items.length === 0) break
          cursor = nextCursor
        }
        return out
      } finally {
        targetHost.activeOpsCount = Math.max(0, targetHost.activeOpsCount - 1)
        targetHost.scheduleIdleReclaim()
      }
    },
    async loadHistory(
      engineRef: string,
      opts: { sessionId: string; cwd?: string; afterSourceSeq?: number; maxEvents?: number; maxBytes?: number },
    ): Promise<ImportedHistoryBatch | undefined> {
      const targetHost = host
      const paginate = (events: SessionEventDraft[], title?: string): ImportedHistoryBatch => {
        const after = opts.afterSourceSeq ?? -1
        const maxEvents = opts.maxEvents ?? 300
        const maxBytes = Math.min(opts.maxBytes ?? 550_000, 700_000)
        const filtered = events.filter((e) => (e.source?.seq ?? 0) > after)
        const page: SessionEventDraft[] = []
        let bytes = 0
        let truncated = false
        for (const ev of filtered) {
          const boundEv = sanitizeImportedEvent(ev.sessionId === opts.sessionId ? ev : { ...ev, sessionId: opts.sessionId })
          const sz = utf8ByteLength(JSON.stringify(boundEv)) + 2
          if (page.length >= maxEvents || (page.length > 0 && bytes + sz > maxBytes)) {
            truncated = true
            break
          }
          page.push(boundEv)
          bytes += sz
        }
        const nextSourceSeq = page.length > 0 ? (page[page.length - 1]!.source?.seq ?? after) : Math.max(0, after)
        const normCwd = normalizeImportedCwd(opts.cwd)
        return {
          ...(title ? { title } : {}),
          ...(normCwd ? { cwd: normCwd } : {}),
          events: page,
          nextSourceSeq,
          hasMore: truncated,
          truncated,
          totalMessages: events.filter((e) => e.kind === 'user_message').length,
        }
      }

      // Fast pagination path: pages 2..N of an active import reuse the just-captured event list (<1ms vs re-running session/load).
      if (opts.afterSourceSeq !== undefined) {
        const cached = targetHost.historyCache.get(engineRef)
        if (cached && Date.now() - cached.at < HISTORY_CACHE_TTL_MS) {
          const lastSeq = cached.events.length > 0 ? (cached.events[cached.events.length - 1]!.source?.seq ?? -1) : -1
          if (opts.afterSourceSeq < lastSeq) {
            return paginate(cached.events, cached.title)
          }
        }
      }

      targetHost.activeOpsCount++
      try {
        return await targetHost.runSerializedHistoryLoad(async () => {
          // Never run `session/load` on top of an actively running live session for the same engineRef,
          // which would hijack its live `session/update` notifications into `historyCaptures`.
          if ([...targetHost.sessions].some((s) => s.acpId === engineRef && !s.dead && s.running)) {
            return undefined
          }
          const rpc = await targetHost.ensure()
          if (!targetHost.loadAdvertised) return undefined
          const capture: HistoryCapture = {
            sessionId: opts.sessionId,
            streamId: `import:${engineRef}`,
            seq: 0,
            events: [],
            hasOpenTurn: false,
            pendingUserChunks: [],
          }
          targetHost.historyCaptures.set(engineRef, capture)
          try {
            await rpc.request(
              'session/load',
              { sessionId: engineRef, cwd: opts.cwd ?? options.defaultCwd ?? process.cwd(), mcpServers: [] },
              { timeoutMs: 60_000 },
            )
          } finally {
            targetHost.historyCaptures.delete(engineRef)
            if (targetHost.closeAdvertised && ![...targetHost.sessions].some((s) => s.acpId === engineRef && !s.dead)) {
              void rpc.request('session/close', { sessionId: engineRef }, { timeoutMs: 5_000 }).catch(() => undefined)
            }
          }
          targetHost.flushPendingUserChunks(capture)
          const finalized = finalizeImportedEvents(capture.events, {
            sessionId: capture.sessionId,
            streamId: capture.streamId,
            fallbackAt: capture.lastAt,
          })
          if (targetHost.historyCache.size >= 10) {
            const oldest = targetHost.historyCache.keys().next().value
            if (oldest !== undefined) targetHost.historyCache.delete(oldest)
          }
          targetHost.historyCache.set(engineRef, {
            at: Date.now(),
            ...(capture.title ? { title: capture.title } : {}),
            events: finalized,
          })
          return paginate(finalized, capture.title)
        })
      } finally {
        targetHost.activeOpsCount = Math.max(0, targetHost.activeOpsCount - 1)
        targetHost.scheduleIdleReclaim()
      }
    },
    async askSide(opts: SideAskOptions): Promise<SideAskResult> {
      if (opts.mode !== 'fork' || !opts.engineRef) {
        throw Object.assign(new Error('ACP askSide only supports fork mode with an engineRef'), { code: 'E_FORK_UNSUPPORTED' })
      }
      const targetHost = host
      targetHost.activeOpsCount++
      try {
        const rpc = await targetHost.ensure()
        if (!targetHost.isForkAllowed()) {
          throw Object.assign(new Error('ACP agent does not advertise session/fork'), { code: 'E_FORK_UNSUPPORTED' })
        }
        const forked = (await rpc.request('session/fork', { sessionId: opts.engineRef, cwd: opts.cwd }, { timeoutMs: 30_000 })) as { sessionId?: unknown } | undefined
        const forkRef = typeof forked?.sessionId === 'string' && forked.sessionId ? forked.sessionId : undefined
        if (!forkRef) {
          throw Object.assign(new Error('ACP session/fork returned no sessionId'), { code: 'E_FORK_UNSUPPORTED' })
        }
        const capture: SideAskCapture = { acpId: forkRef, chunks: [], maxChars: opts.maxReplyChars }
        targetHost.sideAskCaptures.set(forkRef, capture)
        const promptText = [
          'Answer the following question using ONLY your existing context from this conversation.',
          'Do NOT run tools, shell commands, or modify any files. Keep the answer concise.',
          '',
          opts.question,
        ].join('\n')
        try {
          await rpc.request(
            'session/prompt',
            { sessionId: forkRef, prompt: [{ type: 'text', text: promptText }] },
            { timeoutMs: opts.timeoutMs },
          )
          return { text: capture.chunks.join('').trim().slice(0, opts.maxReplyChars), forkRef }
        } finally {
          targetHost.sideAskCaptures.delete(forkRef)
          try { rpc.notify('session/cancel', { sessionId: forkRef }) } catch { /* ignore */ }
          if (targetHost.deleteAdvertised) {
            void rpc.request('session/delete', { sessionId: forkRef }, { timeoutMs: 5_000 }).catch(() => undefined)
          } else if (targetHost.closeAdvertised) {
            void rpc.request('session/close', { sessionId: forkRef }, { timeoutMs: 5_000 }).catch(() => undefined)
          }
        }
      } finally {
        targetHost.activeOpsCount = Math.max(0, targetHost.activeOpsCount - 1)
        targetHost.scheduleIdleReclaim()
      }
    },
    async configure(opts: ConfigureSessionOptions): Promise<ConfigureSessionResult> {
      const located = findSessionHost(opts.sessionId)
      const s = located?.session
      const targetHost = located?.targetHost
      if (!s || !targetHost || s.dead || s.initializing) return { hotSwitched: false }
      const isBotLockedReadOnly = isBotRuntimeReadOnlyClamped(s.botRuntime) || isBotRuntimeReadOnlyLocked(s.botRuntime)
      const isBotDelegateOnly = s.botRuntime?.executionStance === 'delegate_only'
      const botCeiling: PermissionTier | undefined = s.botRuntime
        ? (isBotLockedReadOnly ? 'read' : (s.botRuntime.permissionMode ?? 'full'))
        : undefined
      if (isBotLockedReadOnly) {
        const reqModeTrimmed = typeof opts.modeId === 'string' ? opts.modeId.trim() : undefined
        const reqModeTier = reqModeTrimmed
          ? resolveAcpModeTier(targetHost.effectiveDialectId(), targetHost.currentDialect(), reqModeTrimmed)
          : undefined
        const invalidReadOnlyModeId =
          opts.modeId === null
          || (typeof opts.modeId === 'string' && reqModeTrimmed === '')
          || (reqModeTrimmed !== undefined && reqModeTier !== 'read' && !isPlanModeId(reqModeTrimmed))
        if (
          (opts.permissionMode !== undefined && opts.permissionMode !== 'read')
          || opts.planMode === false
          || invalidReadOnlyModeId
        ) {
          throw new Error('E_FORBIDDEN: cannot escalate permissions on a read-only locked Bot session')
        }
      } else if (botCeiling !== undefined && opts.permissionMode !== undefined) {
        if (permissionTierRank(opts.permissionMode) > permissionTierRank(botCeiling)) {
          throw new Error(`E_FORBIDDEN: cannot escalate Bot permissionMode to "${opts.permissionMode}" past policy ceiling "${botCeiling}"`)
        }
      }
      let deferred = false
      let blocked = false
      if (opts.permissionMode !== undefined) {
        const res = await targetHost.applyPermissionMode(s, opts.permissionMode)
        if (res.deferred) deferred = true
      }
      if (opts.modeId !== undefined) {
        const reqModeTrimmed = typeof opts.modeId === 'string' ? opts.modeId.trim() : undefined
        const reqModeTier = reqModeTrimmed
          ? resolveAcpModeTier(targetHost.effectiveDialectId(), targetHost.currentDialect(), reqModeTrimmed)
          : undefined
        const exceedsBotCeiling = Boolean(
          botCeiling !== undefined
          && reqModeTrimmed
          && !isPlanModeId(reqModeTrimmed)
          && (
            (targetHost.currentDialect()?.fullAccessMode?.id === reqModeTrimmed && botCeiling !== 'full')
            || (reqModeTier !== undefined && permissionTierRank(reqModeTier) > permissionTierRank(botCeiling))
          ),
        )
        if (
          (isBotDelegateOnly && opts.modeId !== null && opts.modeId !== 'plan' && opts.modeId !== 'default')
          || exceedsBotCeiling
        ) {
          blocked = true
        } else if (opts.modeId === null) {
          const res = await targetHost.applyDefaultMode(s, { updateTier: !s.botRuntime && opts.permissionMode === undefined })
          if (res.deferred) deferred = true
        } else {
          const res = await targetHost.applyModeId(s, opts.modeId, { updateTier: !s.botRuntime && opts.permissionMode === undefined })
          if (res.deferred) deferred = true
          if (res.blocked) blocked = true
        }
      } else if (opts.planMode !== undefined) {
        if (opts.planMode === true) {
          const res = await targetHost.applyModeId(s, targetHost.resolvePlanModeId(s), { updateTier: false })
          if (res.deferred) deferred = true
          if (res.blocked) blocked = true
        } else {
          const res = await targetHost.applyDefaultMode(s, { updateTier: false })
          if (res.deferred) deferred = true
        }
      }
      if (opts.model || opts.effort) {
        await targetHost.applyModelAndEffort(s, opts.model ?? undefined, opts.effort ?? undefined)
      }
      return {
        hotSwitched: true,
        ...(deferred ? { deferred: true } : {}),
        ...(blocked ? { blocked: true } : {}),
        planMode: s.planMode,
        ...(s.model ? { model: s.model } : {}),
        ...(s.effort ? { effort: s.effort } : {}),
        ...(s.modeId ? { modeId: s.modeId } : {}),
        ...(s.availableModes.length > 0 ? { availableModes: s.availableModes } : {}),
      }
    },
    async open(opts: OpenOptions): Promise<AdapterSession> {
      const effectiveCwd = opts.botRuntime ? resolveBotWorkingDir(opts.botRuntime, opts.cwd) : opts.cwd
      let activeHost: AcpHost
      if (opts.botRuntime) {
        const rt = opts.botRuntime
        const authKeyFrag = (rt.providerAuth?.apiKey ?? rt.providerAuth?.authToken ?? '').slice(-6) || (rt.acpAuthMode ?? 'host_oauth')
        const hostKey = `${rt.botId}\u0000${rt.configDir}\u0000${rt.botToken.slice(-8)}\u0000${authKeyFrag}\u0000${rt.executionStance ?? ''}\u0000${rt.nativeToolPolicy ?? ''}\u0000${rt.codeWritePolicy ?? ''}\u0000${String(rt.docsEnabled ?? '')}`
        let bh = botHosts.get(hostKey)
        if (!bh) {
          for (const [k, prevHost] of [...botHosts.entries()]) {
            if (k.startsWith(`${rt.botId}\u0000`) && k !== hostKey) {
              botHosts.delete(k)
              detachHostCaps(prevHost)
              if (prevHost.hasActiveWork()) {
                drainingHosts.add(prevHost)
                prevHost.markRetireWhenIdle(() => {
                  drainingHosts.delete(prevHost)
                })
              } else {
                void prevHost.close().catch(() => undefined)
              }
            }
          }
          // Priority-LRU prune of idle botHosts when pool reaches capacity (`monitor`/`reporter` first, oldest first).
          const maxBotHosts = Math.max(1, options.maxIsolatedBotHosts ?? DEFAULT_MAX_ISOLATED_BOT_HOSTS)
          while (botHosts.size >= maxBotHosts) {
            const evictKey = pickIdleBotHostEvictionKey(
              [...botHosts.entries()].map(([k, prevHost]) => ({
                key: k,
                botKind: prevHost.botKind(),
                lastActivityAt: prevHost.lastActivityAt,
                idle: !prevHost.hasActiveWork(),
              })),
            )
            if (!evictKey) break
            const prevHost = botHosts.get(evictKey)
            botHosts.delete(evictKey)
            if (prevHost) {
              detachHostCaps(prevHost)
              void prevHost.close().catch(() => undefined)
            }
          }
          bh = new AcpHost(spec, {
            ...options,
            defaultCwd: effectiveCwd,
            isolatedBotRuntime: rt,
          }, diagnostics)
          bh.inheritDetectedVersionFrom(host)
          // For shared host OAuth reuse only discovered model IDs and display names, never credentials,
          // config, active selections, sessions or the main host's ACP connection.
          if (rt.acpAuthMode === 'host_oauth' && bh.isAntigravity() && host.listed.rawModels.length) {
            bh.rememberModels({
              availableModels: host.listed.rawModels.map(({ id, name }) => ({
                id,
                ...(name !== undefined ? { name } : {}),
              })),
            })
          }
          attachHostCaps(bh)
          botHosts.set(hostKey, bh)
        } else {
          const rotated = await rotateHostIfBinaryUpgraded(
            () => botHosts.get(hostKey),
            (next) => { botHosts.set(hostKey, next) },
            { bypassStatCache: true },
          )
          bh = rotated.host
        }
        bh.touchActivity()
        activeHost = bh
      } else {
        const rotated = await rotateHostIfBinaryUpgraded(
          () => host,
          (next) => { host = next },
          { bypassStatCache: true },
        )
        activeHost = rotated.host
      }
      const botAcpMcpServers: Array<{ type: 'http'; name: string; url: string; headers: Array<{ name: string; value: string }> }> = opts.botRuntime
        ? [
            {
              type: 'http',
              name: 'anywhere',
              url: opts.botRuntime.mcpUrl,
              headers: [{ name: 'Authorization', value: `Bearer ${opts.botRuntime.botToken}` }],
            },
            {
              type: 'http',
              name: 'anywhere-memory',
              url: opts.botRuntime.memoryMcpUrl,
              headers: [{ name: 'Authorization', value: `Bearer ${opts.botRuntime.botToken}` }],
            },
            ...opts.botRuntime.externalMcpServers.map((ext) => ({
              type: 'http' as const,
              name: ext.name,
              url: ext.url,
              headers: [{ name: 'Authorization', value: `Bearer ${opts.botRuntime!.botToken}` }],
            })),
          ]
        : []
      activeHost.openingCount++
      try {
        const rpc = await activeHost.ensure()
        // Spike S3 gate + Orca multi-version compatibility:
        // Attach incremental HTTP `aa` gateway during `session/new` when `mcpCapabilities.http === true` OR when
        // the dialect explicitly supports unadvertised HTTP MCP (Hermes, Droid) and `botToolsOff` is not set.
        // NEVER pass plugin MCP into `session/load` or replay `session/load` to refresh plugin tools!
        // When `dialect.botToolsOff === true` (Cline, Devin, Auggie), suppress Bot MCP servers completely so
        // capability introspection accurately reports that the CLI ignores ACP `mcpServers`.
        const botToolsOff = activeHost.currentDialect()?.botToolsOff === true
        if (opts.botRuntime && botToolsOff) {
          activeHost.recordDiagnostic(
            'acp_bot_tools_off',
            'warn',
            `${activeHost.displayName()} ignores ACP mcpServers; Bot MCP servers were not mounted.`,
            { dialect: activeHost.effectiveDialectId() ?? activeHost.currentAgentSpec()?.id ?? 'acp' },
          )
        }
        const allowHttpMcp = activeHost.allowsHttpMcp()
        const effectiveBotMcpServers = botToolsOff ? [] : botAcpMcpServers
        const ordinaryNewMcpServers: Array<{ type: 'http'; name: string; url: string; headers: Array<{ name: string; value: string }> }> =
          !opts.botRuntime && opts.pluginMcp && allowHttpMcp
            ? [{
                type: 'http',
                name: opts.pluginMcp.serverName || 'aa',
                url: opts.pluginMcp.url,
                headers: [{ name: 'Authorization', value: `Bearer ${opts.pluginMcp.token}` }],
              }]
            : []
        const mcpNormOpts = {
          absoluteMcpCommands: activeHost.currentDialect()?.absoluteMcpCommands === true,
          remote: Boolean(options.remote),
        }
        const resumeMcpServers = normalizeAcpMcpServers(effectiveBotMcpServers, mcpNormOpts)
        const newSessionMcpServers = normalizeAcpMcpServers(
          opts.botRuntime
            ? [
                ...effectiveBotMcpServers,
                ...(opts.pluginMcp && allowHttpMcp
                  ? [{
                      type: 'http' as const,
                      name: opts.pluginMcp.serverName || 'aa',
                      url: opts.pluginMcp.url,
                      headers: [{ name: 'Authorization', value: `Bearer ${opts.pluginMcp.token}` }],
                    }]
                  : []),
              ]
            : ordinaryNewMcpServers,
          mcpNormOpts,
        )
        const effectiveSystem = opts.botRuntime ? (opts.botRuntime.systemContract ?? opts.system) : opts.system
        const s = new AcpSession(opts.sessionId, activeHost, activeHost.currentProc())
        s.initializing = true
        s.botRuntime = opts.botRuntime
        s.sessionAttachmentDir = opts.sessionAttachmentDir
        s.cwd = effectiveCwd
        s.mode = opts.botRuntime ? (opts.botRuntime.permissionMode ?? 'full') : (opts.mode ?? 'full')
        let reply: Record<string, unknown> | undefined
        let loadedExisting = false
        let resumeErr: string | undefined
        if (opts.engineRef && (activeHost.resumeAdvertised || activeHost.loadAdvertised)) {
          const methods: Array<'session/resume' | 'session/load'> = []
          if (activeHost.resumeAdvertised) methods.push('session/resume')
          if (activeHost.loadAdvertised) methods.push('session/load')
          const reopenMeta = activeHost.buildSessionMeta(effectiveSystem, false)
          for (const method of methods) {
            const tryReopenInCwd = async (targetCwd: string): Promise<Record<string, unknown> | undefined> => {
              if (method === 'session/load') {
                s.acpId = opts.engineRef
                s.suppressReplay = true
                s.beginReplayTracking()
                activeHost.sessions.add(s)
              }
              try {
                const params: Record<string, unknown> = {
                  sessionId: opts.engineRef,
                  cwd: targetCwd,
                  mcpServers: resumeMcpServers,
                  ...(reopenMeta ? { _meta: reopenMeta } : {}),
                }
                const res = (await activeHost.requestWithTransientRetry(() =>
                  activeHost.withAcpAuthRetry(rpc, () =>
                    rpc.request(method, params, { timeoutMs: 60_000 }),
                  ),
                )) as Record<string, unknown> | undefined
                s.acpId = typeof res?.['sessionId'] === 'string' ? res['sessionId'] : opts.engineRef
                s.cwd = targetCwd
                s.mountedAcpMcpServers = resumeMcpServers.map((m) => m.name)
                if (method === 'session/load') s.finishReplayTracking()
                return res
              } catch (err) {
                if (method === 'session/load') s.resetReplayTracking()
                activeHost.sessions.delete(s)
                s.acpId = undefined
                s.mountedAcpMcpServers = []
                s.commands = []
                s.pendingCommandsUpdate = false
                s.pendingModeId = undefined
                s.pendingModeEvent = false
                s.modeId = undefined
                s.fullAccessWireModeId = undefined
                s.planMode = false
                s.availableModes = []
                s.config = []
                if (opts.engineRef) {
                  activeHost.earlySessionCommands.delete(opts.engineRef)
                  activeHost.earlySessionModes.delete(opts.engineRef)
                }
                throw err
              } finally {
                s.suppressReplay = false
              }
            }
            try {
              reply = await tryReopenInCwd(effectiveCwd)
              loadedExisting = true
              break
            } catch (err) {
              const errCode = (err as { code?: unknown } | undefined)?.code
              const errMsg = err instanceof Error ? err.message : String(err)
              const errData = (err as { data?: unknown } | undefined)?.data
              const movedSession = !opts.botRuntime
                && activeHost.currentDialect()?.sessionInOtherFolder?.({
                  ...(typeof errCode === 'number' ? { code: errCode } : {}),
                  message: errMsg,
                  data: errData,
                }) === true
              if (movedSession && activeHost.listAdvertised) {
                const listedCwd = await activeHost.findListedSessionCwd(opts.engineRef)
                if (listedCwd && listedCwd !== effectiveCwd) {
                  try {
                    reply = await tryReopenInCwd(listedCwd)
                    loadedExisting = true
                    break
                  } catch (retryErr) {
                    resumeErr = retryErr instanceof Error ? retryErr.message : String(retryErr)
                    reply = undefined
                    continue
                  }
                }
              }
              resumeErr = errMsg
              reply = undefined
            }
          }
        }
        if (!s.acpId) {
          const newMeta = activeHost.buildSessionMeta(effectiveSystem, true)
          const newParams: Record<string, unknown> = {
            cwd: effectiveCwd,
            mcpServers: newSessionMcpServers,
            ...(newMeta ? { _meta: newMeta } : {}),
          }
          let mountedServers = newSessionMcpServers
          let strippedSessionMeta = false
          let strippedUnadvertisedHttpMcp = false
          try {
            const callSessionNew = (params: Record<string, unknown>) =>
              activeHost.requestWithTransientRetry(() =>
                activeHost.withAcpAuthRetry(rpc, () =>
                  rpc.request('session/new', params, { timeoutMs: 60_000 }),
                ),
              ) as Promise<Record<string, unknown> | undefined>
            try {
              reply = await callSessionNew(newParams)
            } catch (err) {
              const isInvalidParams = err instanceof AcpRpcError && err.code === -32602 && activeHost.isPeerAlive()
              const sentMeta = newMeta !== undefined
              const sentUnadvertisedHttpMcp = !opts.botRuntime
                && activeHost.mcpHttpAdvertised !== true
                && activeHost.currentDialect()?.supportsHttpMcpWhenUnadvertised === true
                && newSessionMcpServers.some((m) => m.type === 'http')
              if (!isInvalidParams || (!sentMeta && !sentUnadvertisedHttpMcp)) {
                throw err
              }
              if (sentMeta) {
                const { _meta: _omitted, ...withoutMeta } = newParams
                try {
                  reply = await callSessionNew(withoutMeta)
                  strippedSessionMeta = true
                } catch (metaRetryErr) {
                  if (
                    sentUnadvertisedHttpMcp
                    && metaRetryErr instanceof AcpRpcError
                    && metaRetryErr.code === -32602
                    && activeHost.isPeerAlive()
                  ) {
                    try {
                      mountedServers = []
                      reply = await callSessionNew({ ...newParams, mcpServers: [] })
                      strippedUnadvertisedHttpMcp = true
                    } catch (mcpRetryErr) {
                      if (mcpRetryErr instanceof AcpRpcError && mcpRetryErr.code === -32602 && activeHost.isPeerAlive()) {
                        mountedServers = []
                        reply = await callSessionNew({ ...withoutMeta, mcpServers: [] })
                        strippedSessionMeta = true
                        strippedUnadvertisedHttpMcp = true
                      } else {
                        throw mcpRetryErr
                      }
                    }
                  } else {
                    throw metaRetryErr
                  }
                }
              } else {
                mountedServers = []
                reply = await callSessionNew({ ...newParams, mcpServers: [] })
                strippedUnadvertisedHttpMcp = true
              }
            }
          } catch (err) {
            // If an idle unauthenticated child rejected `session/new` (e.g. Cursor/Antigravity `-32000 Authentication required`),
            // drop the cached process so a subsequent login takes effect immediately.
            const soleOpening = activeHost.openingCount <= 1
              && activeHost.activeOpsCount === 0
              && activeHost.sessions.size === 0
              && activeHost.historyCaptures.size === 0
              && activeHost.sideAskCaptures.size === 0
              && activeHost.commandProbeCaptures.size === 0
            if (soleOpening && isAcpAuthError(err, activeHost.currentDialect())) {
              await activeHost.close().catch(() => undefined)
            }
            throw err
          }
          if (reply?.['sessionId'] === undefined) throw new Error('session/new returned no sessionId')
          s.acpId = String(reply['sessionId'])
          s.mountedAcpMcpServers = mountedServers.map((m) => m.name)
          if (strippedSessionMeta) {
            activeHost.recordDiagnostic(
              'acp_session_meta_stripped',
              'warn',
              `${activeHost.displayName()} rejected session/new _meta (-32602); retried without _meta.`,
              { dialect: activeHost.effectiveDialectId() ?? activeHost.currentAgentSpec()?.id ?? 'acp' },
            )
          }
          if (strippedUnadvertisedHttpMcp) {
            const strippedNames = newSessionMcpServers.map((m) => m.name)
            activeHost.recordDiagnostic(
              'acp_http_mcp_stripped',
              'warn',
              `${activeHost.displayName()} rejected unadvertised HTTP mcpServers on session/new (-32602); continued without plugin MCP.`,
              { strippedServers: strippedNames },
            )
            s.emitter.emit({
              kind: 'notice',
              tone: 'warn',
              code: 'W_ACP_HTTP_MCP_STRIPPED',
              text: `${activeHost.displayName()} rejected unadvertised HTTP MCP servers (${strippedNames.join(', ')}) on session/new; continuing without plugin MCP tools.`,
            })
          }
          if (opts.engineRef) {
            const detail = resumeErr
              ? `Could not resume ACP session ${opts.engineRef}; started a fresh session instead (${resumeErr.slice(0, 160)})`
              : `ACP agent does not advertise session resume/load for ${opts.engineRef}; started a fresh session instead`
            s.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_ACP_RESUME_FALLBACK', text: detail })
          }
        }
        activeHost.rememberModels(reply)
        const replyConfig = configOptionsOf(reply?.['configOptions'])
        if (replyConfig.length > 0) {
          s.config = replyConfig
        } else if (loadedExisting && s.config.length > 0) {
          activeHost.listed.config = s.config
        }
        const activeDialect = activeHost.currentDialect()
        const modelOptVal = findOption(s.config, 'model')?.currentValue
        const legacySessionModel =
          isRec(reply?.['models']) && typeof reply!['models']['currentModelId'] === 'string'
            ? reply!['models']['currentModelId']
            : undefined
        const rawSessionModel = activeDialect?.transformModels
          ? (legacySessionModel ?? modelOptVal)
          : (modelOptVal ?? legacySessionModel)
        if (rawSessionModel !== undefined && activeDialect?.transformModels && activeHost.listed.rawModels.length > 0) {
          const tr = activeDialect.transformModels(activeHost.listed.rawModels, rawSessionModel)
          s.model = tr.model ?? rawSessionModel
          s.effort = tr.effort ?? findEffortOption(s.config)?.currentValue
        } else {
          const parsedCurrent = rawSessionModel !== undefined
            ? parseCompositeModelEffort(rawSessionModel, s.config)
            : undefined
          s.model = parsedCurrent?.baseModel ?? rawSessionModel ?? activeHost.listed.currentModel
          s.effort = findEffortOption(s.config)?.currentValue ?? parsedCurrent?.effort ?? activeHost.listed.currentEffort
        }
        const { availableModes, currentModeId } = parseAcpModes(reply, s.config)
        if (availableModes.length > 0) {
          const withFull = appendDialectFullAccessMode(availableModes, activeDialect)
          s.availableModes = withFull
          activeHost.cachedModes = withFull
        } else if (activeHost.cachedModes.length === 0) {
          const dModes = modesFromDialect(activeDialect)
          if (dModes.length > 0) activeHost.cachedModes = dModes
        }
        let deferredPendingModeId: string | undefined
        let deferredPendingModeEvent = false
        if (s.pendingModeId) {
          deferredPendingModeId = s.pendingModeId
          deferredPendingModeEvent = s.pendingModeEvent
          s.pendingModeId = undefined
          s.pendingModeEvent = false
          const nextPlan = isPlanModeId(deferredPendingModeId)
          if (s.modeId !== deferredPendingModeId || s.planMode !== nextPlan) {
            s.modeId = deferredPendingModeId
            s.planMode = nextPlan
          }
        }
        if (currentModeId && !s.modeId) {
          s.modeId = currentModeId
          s.planMode = isPlanModeId(currentModeId)
        }
        const earlyMode = activeHost.earlySessionModes.get(s.acpId)
        if (earlyMode) {
          activeHost.earlySessionModes.delete(s.acpId)
          s.modeId = earlyMode
          s.planMode = isPlanModeId(earlyMode)
        }
        const earlyCmds = activeHost.earlySessionCommands.get(s.acpId)
        if (earlyCmds) {
          activeHost.earlySessionCommands.delete(s.acpId)
          s.commands = earlyCmds
          activeHost.cachedCommands = earlyCmds
        }
        if (loadedExisting && s.commands.length > 0) {
          activeHost.cachedCommands = s.commands
        }
        if (s.pendingCommandsUpdate) {
          s.pendingCommandsUpdate = false
          s.emitter.emit({
            kind: 'commands_updated',
            commands: s.commands,
            ...(s.availableModes.length > 0 ? { modes: s.availableModes } : {}),
          })
        }
        activeHost.sessions.add(s)

        try {
          s.applyingInitialMode = true
          try {
          const separatePermConfig = activeHost.usesSeparatePermissionConfig()
          if (opts.botRuntime) {
            // Apply the Bot's configured native permissionModeId (e.g. Antigravity 'turbo' / 'auto' / 'accept-edits' / 'default' / 'plan')
            // or coarse permissionMode ('full' default | 'write' | 'read') while keeping `session/request_permission`
            // security boundary enforcement active on every call.
            // CRITICAL: For `delegate_only` stewards on Antigravity (or ACP dialects with a `'default'` ask-before-edit/exec wire mode),
            // override `'turbo'`/`'auto'` down to `'default'` so native edits and shell commands ALWAYS pass through
            // `session/request_permission` (where `evaluateBotToolPermission` auto-allows authorized MCPs and denies native exec/edits).
            const isDelegateOnly = opts.botRuntime.executionStance === 'delegate_only'
            const isClampedReadOnly = isBotRuntimeReadOnlyClamped(opts.botRuntime) || isBotRuntimeReadOnlyLocked(opts.botRuntime)
            const botTier = isClampedReadOnly ? 'read' : (opts.botRuntime.permissionMode ?? 'full')
            const effectiveBotTier: PermissionTier = (isDelegateOnly || isClampedReadOnly) ? 'read' : botTier
            const rawRequestedBotModeId = isClampedReadOnly
              ? (opts.botRuntime.permissionModeId ?? 'plan')
              : (opts.botRuntime.permissionModeId ?? opts.modeId)
            const requestedBotModeId = (isDelegateOnly || isClampedReadOnly) && activeHost.isAntigravity()
              ? (rawRequestedBotModeId === 'plan' ? 'plan' : 'default')
              : isClampedReadOnly
                ? (rawRequestedBotModeId === 'plan' ? 'plan' : 'default')
                : rawRequestedBotModeId
            if (separatePermConfig) {
              // Permission tier lives on a separate config option (`allow_all` / `permissionMode`) independent of interaction mode.
              await activeHost.applyPermissionMode(s, effectiveBotTier)
              if (requestedBotModeId) {
                try {
                  await activeHost.applyModeId(s, requestedBotModeId, { updateTier: false })
                } catch (err) {
                  if (isAcpTransportOrAuthError(err, activeDialect)) throw err
                }
              }
              if (isDelegateOnly || isClampedReadOnly) s.mode = 'read'
            } else if (requestedBotModeId) {
              s.mode = effectiveBotTier
              try {
                // Keep `s.mode` pinned to authoritative `effectiveBotTier` (`updateTier: false`) so a native mode id
                // can neither widen past `botRuntime.permissionMode` nor accidentally clobber `'full'`/`'write'` -> `'read'`
                // on Antigravity `'default'` (where `botExplicitAsk` must preserve interactive approval cards!).
                const res = await activeHost.applyModeId(s, requestedBotModeId, { updateTier: false })
                if (res.blocked) {
                  await activeHost.applyPermissionMode(s, effectiveBotTier)
                }
              } catch (err) {
                if (isAcpTransportOrAuthError(err, activeDialect)) throw err
                await activeHost.applyPermissionMode(s, effectiveBotTier)
              }
              if (isDelegateOnly || isClampedReadOnly) s.mode = 'read'
            } else {
              await activeHost.applyPermissionMode(s, effectiveBotTier)
            }
          } else {
            // Apply requested modeId / planMode, else dialect permission mode (unless resume/load already populated modeId).
            // For dialects with a platform-synthesized fullAccessMode (e.g. Antigravity `turbo` over wire `accept-edits`),
            // the CLI itself never reports the logical fullAccessMode id on resume, so a resumed `full` session must still apply it.
            // For dialects with a separate permission config option (`configId !== 'mode'`, e.g. Copilot `allow_all` or
            // MiniMax Code `permissionMode`), permission tier is orthogonal to interaction `modeId` / `planMode`, so always
            // apply permission tier first regardless of `opts.modeId`, `opts.planMode`, `loadedExisting`, or `s.modeId`,
            // then independently apply any requested interaction mode via `session/set_mode`.
            const fullAtLaunch = activeDialect?.permissionModes?.fullAtLaunch === true
            const needsDialectFullApply = Boolean(
              s.mode === 'full'
              && (
                (activeDialect?.fullAccessMode && s.modeId !== activeDialect.fullAccessMode.id)
                || (fullAtLaunch && activeHost.launchMode() !== 'full' && s.modeId !== activeDialect?.permissionModes?.full)
              ),
            )
            // When resuming an existing ACP session (`loadedExisting === true`), verify that the CLI's reported
            // `s.modeId` actually matches the requested `s.mode` tier (especially when downgrading `full`/`write` -> `read`
            // or `full` -> `write`). Preserve `plan` mode when resuming at `write`/`full` without explicit `planMode: false`.
            const resumedTier = loadedExisting && s.modeId
              ? resolveAcpModeTier(activeHost.effectiveDialectId(), activeDialect, s.modeId)
              : undefined
            const preserveResumedPlan = Boolean(loadedExisting && s.planMode && opts.planMode !== false && s.mode !== 'read')
            const needsPermissionTierApply = Boolean(
              loadedExisting
              && s.modeId
              && !preserveResumedPlan
              && (
                (resumedTier !== undefined && permissionTierRank(resumedTier) > permissionTierRank(s.mode))
                || (s.mode === 'read' && resumedTier !== 'read')
                || (
                  opts.mode !== undefined
                  && !s.planMode
                  && resumedTier !== undefined
                  && resumedTier !== s.mode
                  && Boolean(activeDialect?.permissionModes?.[s.mode])
                )
              ),
            )
            if (separatePermConfig) {
              await activeHost.applyPermissionMode(s, s.mode)
              if (opts.modeId) {
                const advertised = s.availableModes.length > 0 ? s.availableModes.map((m) => m.id) : (activeHost.cachedModes ?? []).map((m) => m.id)
                const listed = advertised.length > 0 ? advertised : (findOption(s.config, 'mode')?.options ?? []).map((o) => o.value)
                if (listed.length > 0 && !listed.includes(opts.modeId)) {
                  s.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_ACP_MODE_UNKNOWN', text: `The agent does not advertise mode "${opts.modeId}"; the session keeps its current interaction mode.` })
                } else {
                  try {
                    await activeHost.applyModeId(s, opts.modeId, { updateTier: false })
                  } catch (err) {
                    if (isAcpTransportOrAuthError(err, activeDialect)) throw err
                    s.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_ACP_MODE_REJECTED', text: `The agent rejected mode "${opts.modeId}"; the session keeps its current interaction mode.` })
                  }
                }
              } else if (opts.planMode === true) {
                await activeHost.applyModeId(s, activeHost.resolvePlanModeId(s), { updateTier: false }).catch((err) => {
                  if (isAcpTransportOrAuthError(err, activeDialect)) throw err
                })
              } else if (opts.planMode === false && s.planMode) {
                await activeHost.applyDefaultMode(s, { updateTier: false }).catch((err) => {
                  if (isAcpTransportOrAuthError(err, activeDialect)) throw err
                })
              }
            } else if (opts.modeId) {
              // A mode id the agent never advertised cannot be forwarded: fall back to the tier's native mode and say so.
              const advertised = s.availableModes.length > 0 ? s.availableModes.map((m) => m.id) : (activeHost.cachedModes ?? []).map((m) => m.id)
              const listed = advertised.length > 0 ? advertised : (findOption(s.config, 'mode')?.options ?? []).map((o) => o.value)
              const requestedSyntheticFull = Boolean(activeDialect?.fullAccessMode && opts.modeId === activeDialect.fullAccessMode.id)
              const requestedTier = resolveAcpModeTier(activeHost.effectiveDialectId(), activeDialect, opts.modeId)
              const exceedsRequestedTier = opts.mode !== undefined && (
                (requestedSyntheticFull && s.mode !== 'full')
                || (requestedTier !== undefined && permissionTierRank(requestedTier) > permissionTierRank(s.mode))
              )
              if (listed.length > 0 && !listed.includes(opts.modeId)) {
                s.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_ACP_MODE_UNKNOWN', text: `The agent does not advertise mode "${opts.modeId}"; the session opens with the "${s.mode}" tier's native mode instead.` })
                await activeHost.applyPermissionMode(s, s.mode)
              } else if (exceedsRequestedTier) {
                activeHost.recordDiagnostic(
                  'acp_mode_escalation_blocked',
                  'warn',
                  `Refused to escalate ${activeHost.displayName()} session from "${s.mode}" to mode "${opts.modeId}" during open()`,
                  { currentMode: s.mode, requestedModeId: opts.modeId, ...(requestedTier !== undefined ? { targetTier: requestedTier } : {}) },
                )
                await activeHost.applyPermissionMode(s, s.mode)
              } else {
                try {
                  await activeHost.applyModeId(s, opts.modeId, { updateTier: opts.mode === undefined })
                } catch (err) {
                  if (isAcpTransportOrAuthError(err, activeDialect)) throw err
                  s.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_ACP_MODE_REJECTED', text: `The agent rejected mode "${opts.modeId}"; the session opens with the "${s.mode}" tier's native mode instead.` })
                  await activeHost.applyPermissionMode(s, s.mode)
                }
              }
            } else if (opts.planMode === true) {
              await activeHost.applyModeId(s, activeHost.resolvePlanModeId(s)).catch((err) => {
                if (isAcpTransportOrAuthError(err, activeDialect)) throw err
              })
            } else if (opts.planMode === false) {
              if (s.planMode) {
                await activeHost.applyDefaultMode(s).catch((err) => {
                  if (isAcpTransportOrAuthError(err, activeDialect)) throw err
                })
              } else if (!loadedExisting || !s.modeId || needsDialectFullApply || needsPermissionTierApply) {
                await activeHost.applyPermissionMode(s, s.mode)
              }
            } else if (!loadedExisting || !s.modeId || needsDialectFullApply || needsPermissionTierApply) {
              await activeHost.applyPermissionMode(s, s.mode)
            }
          }
          } finally {
            s.applyingInitialMode = false
            s.pendingModeId = undefined
            s.pendingModeEvent = false
          }

          if (deferredPendingModeEvent && deferredPendingModeId !== undefined && s.modeId === deferredPendingModeId) {
            s.emitter.emit({ kind: 'mode_changed', modeId: s.modeId, planMode: s.planMode })
          }

          const effectiveModel = opts.model && opts.model !== 'default'
            ? opts.model
            : opts.botRuntime?.providerAuth?.model
          const effectiveEffort = opts.effort
          if (effectiveModel !== undefined || effectiveEffort !== undefined) {
            await activeHost.applyModelAndEffort(s, effectiveModel, effectiveEffort)
          }
          s.initializing = false
        } catch (e) {
          s.applyingInitialMode = false
          s.initializing = false
          s.close().catch(() => undefined)
          throw e
        }
        s.scheduleIdle()
        return s
      } finally {
        activeHost.openingCount = Math.max(0, activeHost.openingCount - 1)
        if (!activeHost.hasActiveWork()) activeHost.scheduleIdleReclaim()
      }
    },
    ...(host.isAntigravity()
      ? {
          async prepareTerminalHandoff(req: {
            sessionId: string
            engineRef: string
            cwd?: string | undefined
          }): Promise<TerminalHandoffPreparation> {
            if (!isSafeAntigravityConversationId(req.engineRef)) {
              throw Object.assign(new Error('Invalid Antigravity conversation id'), { code: 'E_VALIDATION' })
            }
            const located = findSessionHost(req.sessionId)
            if (located?.session.botRuntime || located?.targetHost.isBotHost()) {
              throw Object.assign(new Error('Isolated Bot sessions cannot be handed off to personal Antigravity CLI'), {
                code: 'E_FORBIDDEN',
              })
            }
            const activeHost = located?.targetHost ?? host
            const configuredDir = activeHost.antigravityAppDataDir() ?? 'antigravity-cli'
            const homeDir = activeHost.resolveHomeDir()
            let forkRef: string | undefined
            let forkedOnLivePeer = false
            activeHost.activeOpsCount++
            try {
              let effectiveSourceDir = configuredDir
              if (!options.remote && !(located?.session && !located.session.dead)) {
                effectiveSourceDir =
                  (await detectAntigravityConversationStore(homeDir, req.engineRef, configuredDir)) ?? configuredDir
              }
              if (effectiveSourceDir === configuredDir && activeHost.isPeerAlive() && activeHost.isForkAllowed()) {
                try {
                  const rpc = activeHost.peer()
                  const reply = (await rpc.request(
                    'session/fork',
                    { sessionId: req.engineRef, ...(req.cwd ? { cwd: req.cwd } : {}) },
                    { timeoutMs: 30_000 },
                  )) as { sessionId?: unknown } | undefined
                  if (typeof reply?.sessionId !== 'string' || !reply.sessionId) {
                    throw Object.assign(new Error('ACP session/fork returned no sessionId'), { code: 'E_FORK_UNSUPPORTED' })
                  }
                  forkRef = reply.sessionId
                  forkedOnLivePeer = true
                  if (activeHost.closeAdvertised) {
                    await rpc.request('session/close', { sessionId: forkRef }, { timeoutMs: 5_000 }).catch(() => undefined)
                  }
                } catch (err) {
                  // If an imported `antigravity-cli` session is not present in Desktop's `antigravity` store,
                  // fall back to an isolated helper pointed directly at `antigravity-cli`.
                  const notFound = err instanceof AcpRpcError && err.code === -32002
                  if (!options.remote && notFound && effectiveSourceDir !== 'antigravity-cli') {
                    const altStore = await detectAntigravityConversationStore(homeDir, req.engineRef, 'antigravity-cli')
                    if (altStore === 'antigravity-cli') {
                      effectiveSourceDir = 'antigravity-cli'
                      forkRef = await activeHost.forkInIsolatedHelper(req.engineRef, req.cwd, {
                        appDataDirOverride: 'antigravity-cli',
                      })
                    } else {
                      throw err
                    }
                  } else {
                    throw err
                  }
                }
              } else {
                forkRef = await activeHost.forkInIsolatedHelper(req.engineRef, req.cwd, {
                  ...(effectiveSourceDir !== configuredDir ? { appDataDirOverride: effectiveSourceDir } : {}),
                })
              }

              if (!isSafeAntigravityConversationId(forkRef) || forkRef === req.engineRef) {
                throw Object.assign(new Error('Antigravity session/fork did not return a distinct valid conversation id'), {
                  code: 'E_FORK_UNSUPPORTED',
                })
              }

              if (effectiveSourceDir !== 'antigravity-cli') {
                try {
                  if (options.remote) {
                    await exportAntigravityConversationRemote({
                      exec: (execReq) => options.remote!.exec(execReq),
                      sourceAppDataDir: effectiveSourceDir,
                      conversationId: forkRef,
                      protectedParentId: req.engineRef,
                      env: activeHost.effectiveEnv(),
                    })
                    if (forkedOnLivePeer && activeHost.isPeerAlive() && activeHost.deleteAdvertised) {
                      await activeHost.peer().request('session/delete', { sessionId: forkRef }, { timeoutMs: 5_000 }).catch(() => undefined)
                    }
                  } else {
                    await exportAntigravityConversationToCliStore({
                      homeDir,
                      sourceAppDataDir: effectiveSourceDir,
                      conversationId: forkRef,
                    })
                    if (forkedOnLivePeer && activeHost.isPeerAlive() && activeHost.deleteAdvertised) {
                      await activeHost.peer().request('session/delete', { sessionId: forkRef }, { timeoutMs: 5_000 }).catch(() => undefined)
                    }
                    await cleanupAntigravitySourceFork({
                      homeDir,
                      sourceAppDataDir: effectiveSourceDir,
                      conversationId: forkRef,
                      protectedParentId: req.engineRef,
                    }).catch(() => undefined)
                  }
                } catch (exportErr) {
                  // Best-effort cleanup of the newly forked orphan in `effectiveSourceDir` on export failure.
                  if (forkedOnLivePeer && activeHost.isPeerAlive() && activeHost.deleteAdvertised) {
                    await activeHost.peer().request('session/delete', { sessionId: forkRef }, { timeoutMs: 5_000 }).catch(() => undefined)
                  }
                  if (!options.remote) {
                    await cleanupAntigravitySourceFork({
                      homeDir,
                      sourceAppDataDir: effectiveSourceDir,
                      conversationId: forkRef,
                      protectedParentId: req.engineRef,
                    }).catch(() => undefined)
                  }
                  throw exportErr
                }
              }

              const command = buildAntigravityForkTerminalCommand({
                forkRef,
                cwd: req.cwd,
                resumeCommand: activeHost.currentAgentSpec()?.resumeCommand,
              })
              return {
                mode: 'fork',
                forkRef,
                command,
                label: `Fork in ${activeHost.displayName()} CLI`,
              }
            } catch (err) {
              if (err instanceof AcpRpcError) {
                if (err.code === -32601) {
                  throw Object.assign(new Error(`Antigravity CLI does not support session/fork (${err.message})`), {
                    code: 'E_FORK_UNSUPPORTED',
                  })
                }
                if (err.code === -32002) {
                  throw Object.assign(new Error(`Antigravity conversation ${req.engineRef} was not found on disk`), {
                    code: 'E_NOT_FOUND',
                  })
                }
                if (
                  err.code === -32000
                  && activeHost.currentDialect()?.nonAuthServerError?.({ code: err.code, message: err.message, data: err.data }) !== true
                ) {
                  throw Object.assign(new Error(`Antigravity CLI authentication required (${err.message})`), {
                    code: 'E_UNAUTHENTICATED',
                  })
                }
              }
              throw err
            } finally {
              activeHost.activeOpsCount = Math.max(0, activeHost.activeOpsCount - 1)
              activeHost.scheduleIdleReclaim()
            }
          },
        }
      : {}),
    async dispose(): Promise<void> {
      const toClose = new Set<AcpHost>([host, ...botHosts.values(), ...drainingHosts])
      botHosts.clear()
      drainingHosts.clear()
      await Promise.all([...toClose].map((h) => h.close().catch(() => undefined)))
    },
  }
}

/** Create an ACP adapter pre-configured with one of the built-in multi-agent dialects, a profile override, or a custom ACP config. */
export function createDialectAcpAdapter(
  agentId: string,
  overrides: {
    command?: string
    env?: Record<string, string>
    mode?: PermissionTier
    ownership?: ProviderOwnershipJournal
    customSpecs?: readonly CustomAcpAgentConfig[]
    profiles?: readonly AgentProfileConfig[]
    reloadProfiles?: (() => readonly AgentProfileConfig[]) | undefined
    remote?: RemoteSpawnTransport
    defaultCwd?: string
    extraSearchDirs?: readonly string[]
    enforceMinimumVersion?: boolean
  } = {},
): AgentAdapter {
  const spec = getAcpAgentSpec(agentId, overrides.customSpecs, overrides.profiles)
  if (!spec) throw new Error(`Unknown ACP agent dialect: ${agentId}`)
  const mergedEnv = { ...(spec.env ?? {}), ...(overrides.env ?? {}) }
  const effectiveHome = mergedEnv['HOME']?.trim() || undefined
  const localExtraDirs = overrides.remote
    ? []
    : [...(overrides.extraSearchDirs ?? []), ...extraSearchDirsForAcp(spec, effectiveHome, { env: { ...process.env, ...mergedEnv } })]
  return createAcpAdapter(
    {
      command: overrides.command ?? spec.command,
      args: spec.args({
        ...(overrides.mode ? { mode: overrides.mode } : {}),
        ...(overrides.remote ? { remote: true } : {}),
        env: mergedEnv,
      }),
      env: mergedEnv,
    },
    {
      dialectId: spec.id,
      agentSpec: spec,
      ...(spec.dialect ? { dialect: spec.dialect } : {}),
      ...(overrides.ownership ? { ownership: overrides.ownership } : {}),
      ...(overrides.remote ? { remote: overrides.remote } : {}),
      ...(overrides.defaultCwd ? { defaultCwd: overrides.defaultCwd } : {}),
      ...(overrides.mode ? { launchMode: overrides.mode } : {}),
      ...(overrides.env ? { launchEnvOverrides: overrides.env } : {}),
      ...(overrides.command ? { launchCommandOverride: overrides.command } : {}),
      ...(overrides.enforceMinimumVersion !== undefined ? { enforceMinimumVersion: overrides.enforceMinimumVersion } : {}),
      ...(overrides.reloadProfiles
        ? { reloadAgentSpec: () => getAcpAgentSpec(agentId, overrides.customSpecs, overrides.reloadProfiles!()) }
        : overrides.profiles === undefined
          ? { reloadAgentSpec: () => getAcpAgentSpec(agentId, overrides.customSpecs, loadAgentProfilesFile()) }
          : {}),
      extraSearchDirs: localExtraDirs,
    },
  )
}

/** Create an ACP adapter directly from a validated user-defined `CustomAcpAgentConfig`. */
export function createCustomAcpAdapter(
  config: CustomAcpAgentConfig,
  overrides: {
    command?: string
    env?: Record<string, string>
    mode?: PermissionTier
    ownership?: ProviderOwnershipJournal
    remote?: RemoteSpawnTransport
    defaultCwd?: string
  } = {},
): AgentAdapter {
  const spec = specFromCustomAcp(config)
  const mergedEnv = { ...(spec.env ?? {}), ...(overrides.env ?? {}) }
  return createAcpAdapter(
    {
      command: overrides.command ?? spec.command,
      args: spec.args({
        ...(overrides.mode ? { mode: overrides.mode } : {}),
        ...(overrides.remote ? { remote: true } : {}),
        env: mergedEnv,
      }),
      ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
    },
    {
      dialectId: spec.id,
      agentSpec: spec,
      ...(spec.dialect ? { dialect: spec.dialect } : {}),
      ...(overrides.ownership ? { ownership: overrides.ownership } : {}),
      ...(overrides.remote ? { remote: overrides.remote } : {}),
      ...(overrides.defaultCwd ? { defaultCwd: overrides.defaultCwd } : {}),
      ...(overrides.mode ? { launchMode: overrides.mode } : {}),
      ...(overrides.env ? { launchEnvOverrides: overrides.env } : {}),
      ...(overrides.command ? { launchCommandOverride: overrides.command } : {}),
      extraSearchDirs: overrides.remote ? [] : extraSearchDirsForAcp(spec, mergedEnv['HOME']?.trim() || undefined, { env: { ...process.env, ...mergedEnv } }),
    },
  )
}

export type { AcpAgentSpec, AcpDialectHooks, CustomAcpAgentConfig } from './acp-dialects.ts'
