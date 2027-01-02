/**
 * Claude Agent SDK structured session engine.
 * Adapted from Orca's `src/main/claude/` (`claude-stream-json-connection.ts`, `claude-agent-sdk-control-requests.ts`,
 * `claude-structured-inbound-control.ts`, `claude-subagent-task-frames.ts`) — stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.
 *
 * Key upgrades over raw `--print` CLI spawning:
 *  - Official `@anthropic-ai/claude-agent-sdk` `query()` streaming transport with `spawnClaudeCodeProcess` routed
 *    through AnywhereAI's POSIX process-group supervisor (`spawnSupervisedProcess`) & optional ownership journal.
 *  - First-class `canUseTool` policy: NEVER auto-approves `AskUserQuestion` or `ExitPlanMode` even in `full` mode;
 *    honors AbortSignal so interrupted turns cleanly cancel pending UI requests.
 *  - Live `supportedModels()`, `setModel()`, `setPermissionMode()`, `interrupt()`, and `getContextUsage()`.
 *  - Full sub-agent task lifecycle (`task_started`, `task_progress`, `task_notification`) + `parent_tool_use_id` lineage.
 *  - Non-blocking async transcript fork (`fs/promises`) and deterministic 128 KiB UTF-8 tool output bounding.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import type * as ClaudeSdkModule from '@anthropic-ai/claude-agent-sdk'
import type {
  CanUseTool,
  Options as ClaudeSdkOptions,
  PermissionMode as ClaudePermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query as ClaudeSdkQuery,
  SDKUserMessage,
  SpawnOptions,
  SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk'
import {
  boundText,
  classifyFailure,
  classifyTool,
  classifyUpstreamMediaError,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  formatAttachmentMediaError,
  isNativePermissionMode,
  ProtocolError,
  subagentCallOf,
  tierForNativeMode,
  type InputOrigin,
  type SessionEventDraft,
  type SlashCommandDecl,
} from '@anywhereai/protocol'
import { cleanEnv } from './env.ts'
import { STRUCTURED_CLI_SPECS, type CliDiagnosticsCollector } from './cli-specs.ts'
import { hasReachedCliVersion, parseClaudeCliVersion } from './cli-version.ts'
import { compileVersionPattern, type ResolvedStructuredProfile } from './agent-profiles.ts'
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
  CLAUDE_READ_TOOLS,
  applyClaudeAutoUpdaterSuppression,
  applyClaudePermissionModeWithLadder,
  createClaudePermissionLadderState,
  extractControlErrorCode,
  filterRefusedOptionalArgs,
  isClaudePermissionMode,
  isTransientControlError,
  isUnsupportedControlError,
  mapClaudeModelEntries,
  mapPermissionTierToClaudeMode,
  onChildClosedAfterExit,
  resetClaudePermissionLadderOnModelChange,
  resolveLaunchWithEffectivePath,
} from './claude-shared.ts'
import { DraftEmitter } from './emitter.ts'
import { ClaudeStreamProjection } from './claude-stream.ts'
import { claudeQuestions, claudeQuestionInput } from './claude-questions.ts'
import { CLAUDE_MODES, discoverClaudeFilesystemCommands, mergeClaudeCommands, parseClaudeCommandsChanged, reconcileClaudeInitSkills, type RawClaudeSdkCommand } from './claude-commands.ts'
import { spawnSupervisedProcess, type SupervisedProcess } from '../runtime/supervisor.ts'
import type { OwnershipHandle, ProviderOwnershipJournal } from '../runtime/ownership-journal.ts'
import type { AdapterSession, AdapterSessionState, AnswerInput, CommandListResult, ExecuteCommandOptions, ExecuteCommandResult, ForkOptions, LaunchSpec, LiveCapabilitySnapshot, LocalAttachment, ModelInfo, OpenOptions, PermissionTier, RemoteSpawnTransport, SubagentListOutcome } from './types.ts'
import { CLAUDE_STEWARD_DISALLOWED_TOOLS, evaluateBotToolPermission, extractNonMcpNativeTools, isBotRuntimeReadOnlyClamped, isBotRuntimeReadOnlyLocked, isHeadlessBotRuntime, resolveBotWorkingDir, type ResolvedBotRuntime } from '../bot-executor-isolation.ts'
import { stripLocalAttachments } from '../attachments.ts'
import { resolveVerifiedBase64ImageMime } from '../image-normalize.ts'
import { clampChars } from '../link/sanitize.ts'
import { extractToolCallDescription } from './background-helpers.ts'

function isRec(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

const CLAUDE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export function buildClaudeUserContent(
  text: string,
  attachments?: readonly LocalAttachment[],
  opts?: { includeAttachmentId?: boolean | undefined },
): Array<Record<string, unknown>> {
  let enriched = text
  const imageBlocks: Array<Record<string, unknown>> = []
  const withId = opts?.includeAttachmentId === true
  for (const att of attachments ?? []) {
    const effectivePath = att.normalizedLocalPath || att.localPath
    const idMeta = withId && att.id ? `attachment_id=${att.id}` : ''
    const mt = att.base64Image && !att.imageError
      ? resolveVerifiedBase64ImageMime(att.base64Image, att.mediaType ?? (att.kind === 'image' ? 'image/png' : undefined))
      : (att.mediaType?.toLowerCase() ?? (att.kind === 'image' ? 'image/png' : undefined))
    if (att.base64Image && !att.imageError && mt && CLAUDE_IMAGE_MIMES.has(mt)) {
      imageBlocks.push({
        type: 'image',
        source: { type: 'base64', media_type: mt, data: att.base64Image },
      })
      if (effectivePath || idMeta) {
        const detail = [idMeta, effectivePath].filter(Boolean).join(', ')
        const note = `[Attachment: ${att.name} (${detail})]`
        enriched = enriched ? `${enriched}\n${note}` : note
      }
    } else {
      const detail = [idMeta, effectivePath].filter(Boolean).join(', ')
      const note = detail ? `[Attachment: ${att.name} (${detail})]` : `[Attachment: ${att.name}]`
      enriched = enriched ? `${enriched}\n${note}` : note
    }
  }
  const blocks: Array<Record<string, unknown>> = []
  if (enriched !== '' || imageBlocks.length === 0) {
    blocks.push({ type: 'text', text: enriched })
  }
  blocks.push(...imageBlocks)
  return blocks
}

export type NormalizedClaudeTaskType = 'agent' | 'shell' | 'workflow' | 'tool' | 'other'

export interface ClaudeTaskClassification {
  taskType: NormalizedClaudeTaskType
  nativeType?: string
  isSubagent: boolean
  suppressed: boolean
}

/**
 * Classify a Claude Code `system` `task_started` frame into a valid protocol `TaskTypeSchema` value
 * and decide whether it represents a genuine subagent (adapted from Orca's `claude-subagent-task-frames.ts`).
 * Background shells (`local_bash`), workflows, monitors, and ambient/skip-transcript housekeeping tasks
 * are NEVER treated as subagents.
 */
export function classifyClaudeTaskFrame(msg: Record<string, unknown>): ClaudeTaskClassification {
  const rawTaskType = typeof msg['task_type'] === 'string' && msg['task_type'].trim() !== '' ? msg['task_type'].trim() : undefined
  const subagentType = typeof msg['subagent_type'] === 'string' && msg['subagent_type'].trim() !== '' ? msg['subagent_type'].trim() : undefined
  const desc = typeof msg['description'] === 'string' ? msg['description'] : undefined
  const isForkedCommand =
    msg['subtype'] === 'task_started' &&
    rawTaskType === 'local_agent' &&
    msg['is_backgrounded'] === false &&
    msg['spawn_depth'] === 1 &&
    typeof msg['tool_use_id'] !== 'string' &&
    desc?.startsWith('/') === true
  const suppressed = !isForkedCommand && (msg['ambient'] === true || msg['skip_transcript'] === true)

  let taskType: NormalizedClaudeTaskType
  switch (rawTaskType) {
    case 'agent':
    case 'local_agent':
    case 'remote_agent':
    case 'local_subagent':
    case 'subagent':
    case 'teammate':
    case 'in_process_teammate':
      taskType = 'agent'
      break
    case 'local_bash':
    case 'bash':
    case 'shell':
    case 'background_shell':
      taskType = 'shell'
      break
    case 'workflow':
    case 'local_workflow':
      taskType = 'workflow'
      break
    case 'monitor':
    case 'tool':
      taskType = 'tool'
      break
    case undefined:
      taskType = subagentType !== undefined ? 'agent' : 'other'
      break
    default:
      taskType = 'other'
      break
  }

  return {
    taskType,
    ...(rawTaskType !== undefined ? { nativeType: rawTaskType } : {}),
    isSubagent: !suppressed && taskType === 'agent',
    suppressed,
  }
}

/** Tools that MUST always reach the user even when permission mode is `full` (Orca safety invariant). */
export const NEVER_AUTO_APPROVE_TOOLS: ReadonlySet<string> = new Set(['AskUserQuestion', 'ExitPlanMode'])

/** Read-only Claude tools that do not mutate files or execute commands (single source of truth in `claude-shared.ts`). */
export const CLAUDE_SDK_READ_TOOLS: ReadonlySet<string> = CLAUDE_READ_TOOLS

let cachedSdkModule: Promise<typeof ClaudeSdkModule> | null = null
export function loadClaudeAgentSdk(): Promise<typeof ClaudeSdkModule> {
  cachedSdkModule ??= import('@anthropic-ai/claude-agent-sdk')
  return cachedSdkModule
}

export { mapPermissionTierToClaudeMode }

interface PendingPermission {
  resolve(res: PermissionResult): void
  toolName: string
  input: Record<string, unknown>
  suggestions?: PermissionUpdate[]
  path: readonly string[]
}

/** Async push-pull queue feeding `SDKUserMessage` into `query({ prompt })`. */
class UserMessageQueue {
  private readonly items: SDKUserMessage[] = []
  private waiter: ((result: IteratorResult<SDKUserMessage>) => void) | undefined
  private closed = false

  push(
    content: string | Array<Record<string, unknown>>,
    opts: { priority?: 'now' | 'next' | 'later'; sessionId?: string } = {},
  ): void {
    if (this.closed) return
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content
    const msg: SDKUserMessage = {
      type: 'user',
      message: { role: 'user', content: blocks as unknown as SDKUserMessage['message']['content'] },
      parent_tool_use_id: null,
      ...(opts.priority ? { priority: opts.priority } : {}),
      ...(opts.sessionId ? { session_id: opts.sessionId } : {}),
    }
    if (this.waiter) {
      const w = this.waiter
      this.waiter = undefined
      w({ value: msg, done: false })
    } else if (opts.priority === 'now') {
      // Preserve FIFO order among multiple 'now' messages while jumping ahead of non-'now' queued messages.
      let insertAt = 0
      while (insertAt < this.items.length && (this.items[insertAt] as { priority?: string }).priority === 'now') {
        insertAt++
      }
      this.items.splice(insertAt, 0, msg)
    } else {
      this.items.push(msg)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.waiter) {
      const w = this.waiter
      this.waiter = undefined
      w({ value: undefined as unknown as SDKUserMessage, done: true })
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage, void> {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift()!
        continue
      }
      if (this.closed) return
      const next = await new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
        this.waiter = resolve
      })
      if (next.done) return
      yield next.value
    }
  }
}

export interface ClaudeSdkSessionDeps {
  spec: LaunchSpec
  idleReclaimMs: number
  claudeRoot?: string
  ownership?: ProviderOwnershipJournal
  queryImpl?: typeof ClaudeSdkModule.query
  onToolsUpdated?: ((tools: readonly string[]) => void) | undefined
  capabilities?: ClaudeCliCapabilities | undefined
  profile?: ResolvedStructuredProfile | undefined
  onVersionObserved?: ((version: string, binKey?: string) => void) | undefined
  extraSearchDirs?: readonly string[] | undefined
  diagnostics?: CliDiagnosticsCollector | undefined
  /** True when `spec.args` already includes `profile.args` (prevents duplicate args in `spawnClaudeCodeProcess`). */
  specIncludesProfileArgs?: boolean | undefined
}

export function claudeConfigDirFor(spec: LaunchSpec, claudeRoot?: string): string {
  if (claudeRoot) return claudeRoot
  const env = cleanEnv(process.env, spec.env ?? {})
  return env['CLAUDE_CONFIG_DIR'] ?? join(env['HOME'] ?? homedir(), '.claude')
}

export function findClaudeTranscriptPath(spec: LaunchSpec, engineRef: string, claudeRoot?: string): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/u.test(engineRef)) return undefined
  const projects = join(claudeConfigDirFor(spec, claudeRoot), 'projects')
  let dirs: string[]
  try {
    dirs = readdirSync(projects, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => join(projects, d.name))
  } catch {
    return undefined
  }
  for (const dir of dirs) {
    const file = join(dir, `${engineRef}.jsonl`)
    if (existsSync(file)) return file
  }
  return undefined
}

const CLAUDE_TERMINAL_STOPS = new Set(['end_turn', 'max_tokens', 'stop_sequence', 'refusal'])
const CLAUDE_FORK_SKIP_TYPES = new Set([
  'file-history-snapshot',
  'custom-title',
  'ai-title',
  'summary',
  'last-prompt',
  'agent-name',
  'pr-link',
  'tag',
])
const CLAUDE_STALE_FORK_FIELDS = ['teamName', 'agentName', 'slug', 'sourceToolAssistantUUID'] as const

function extractClaudePlainText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') parts.push(item)
    else if (isRec(item) && item['type'] === 'text' && typeof item['text'] === 'string') parts.push(item['text'])
  }
  return parts.join('\n')
}

function isClaudeUserTurnStart(obj: Record<string, unknown>): boolean {
  if (obj['type'] !== 'user' || obj['isSidechain'] === true || obj['isMeta'] === true || obj['isCompactSummary'] === true || obj['isSynthetic'] === true) return false
  const msg = isRec(obj['message']) ? obj['message'] : undefined
  const content = msg ? msg['content'] : obj['content']
  if (Array.isArray(content) && content.some((b) => isRec(b) && b['type'] === 'tool_result')) return false
  const text = extractClaudePlainText(content).trim()
  if (text.startsWith('<task-notification')) return false
  return true
}

function isClaudeCompletedAssistant(obj: Record<string, unknown>): boolean {
  if (obj['type'] !== 'assistant' || obj['isSidechain'] === true) return false
  const msg = isRec(obj['message']) ? obj['message'] : undefined
  if (!msg) return true
  const stop = msg['stop_reason']
  return typeof stop === 'string' && CLAUDE_TERMINAL_STOPS.has(stop)
}

export interface RewrittenClaudeTranscript {
  forkRef: string
  rewritten: string
  hasCompletedTurn: boolean
  sliced: boolean
}

/**
 * Rewrite a Claude Code JSONL transcript for a forked session:
 *  - Optionally slices to the completed turn enclosing `upToAt` (message-level fork) or the latest completed turn
 *    (`onlyCompletedTurns`, so an in-flight turn can be forked at `last_turn_end` without waiting or leaking partial state).
 *  - Drops sidechain entries, undo snapshots (`file-history-snapshot`), and old session titles (`custom-title`/`ai-title`).
 *  - Remaps every message `uuid` and repairs `parentUuid` / `logicalParentUuid` chains to fresh UUIDs so the fork has an
 *    independent identity (parity with `@anthropic-ai/claude-agent-sdk`'s `forkSession`).
 */
export function rewriteClaudeTranscriptForFork(
  body: string,
  sourceId: string,
  opts: {
    upToAt?: number | undefined
    upToTurn?: number | undefined
    totalCompletedTurns?: number | undefined
    historicalCut?: boolean | undefined
    onlyCompletedTurns?: boolean | undefined
    forkRef?: string | undefined
  } = {},
): RewrittenClaudeTranscript {
  const forkRef = opts.forkRef ?? randomUUID()
  const rawLines = body.split(/\r?\n/u).filter((l) => l.trim().length > 0)
  type ParsedLine = { raw: string; obj: Record<string, unknown> | null; ts: number | undefined }
  const parsed: ParsedLine[] = rawLines.map((raw) => {
    try {
      const v: unknown = JSON.parse(raw)
      if (isRec(v)) {
        const rawTs = typeof v['timestamp'] === 'string' ? Date.parse(v['timestamp']) : NaN
        return { raw, obj: v, ts: Number.isFinite(rawTs) ? rawTs : undefined }
      }
    } catch { /* preserve unparseable line via raw rewrite */ }
    return { raw, obj: null, ts: undefined }
  })

  const turnStarts: number[] = []
  for (let i = 0; i < parsed.length; i++) {
    const obj = parsed[i]!.obj
    if (obj && isClaudeUserTurnStart(obj)) turnStarts.push(i)
  }

  interface TurnSpan { start: number; rawEnd: number; cleanEnd: number; completedEnd: number; completed: boolean }
  const turns: TurnSpan[] = []
  for (let t = 0; t < turnStarts.length; t++) {
    const start = t === 0 ? 0 : turnStarts[t]!
    const rawEnd = (t + 1 < turnStarts.length ? turnStarts[t + 1]! : parsed.length) - 1
    let cleanEnd = rawEnd
    while (cleanEnd > start && parsed[cleanEnd]!.obj?.['type'] === 'queue-operation') {
      cleanEnd -= 1
    }
    let lastCompletedAssistant = -1
    for (let i = start; i <= cleanEnd; i++) {
      const obj = parsed[i]!.obj
      if (obj && isClaudeCompletedAssistant(obj)) {
        lastCompletedAssistant = i
      }
    }
    const completed = t < turnStarts.length - 1 || lastCompletedAssistant >= 0
    // If the turn completed once, then received a wakeup (e.g. `<task-notification>`) and began
    // an in-flight tool_use continuation that has not reached a completed assistant response yet,
    // `onlyCompletedTurns` must trim back to `lastCompletedAssistant` to avoid leaving a dangling tool_use.
    let completedEnd = cleanEnd
    if (lastCompletedAssistant >= 0 && lastCompletedAssistant < cleanEnd) {
      let hasInflightContinuation = false
      for (let i = lastCompletedAssistant + 1; i <= cleanEnd; i++) {
        const obj = parsed[i]!.obj
        if (!obj) continue
        const typ = obj['type']
        if (typ === 'user' || (typ === 'assistant' && !isClaudeCompletedAssistant(obj))) {
          hasInflightContinuation = true
          break
        }
      }
      if (hasInflightContinuation) completedEnd = lastCompletedAssistant
    }
    turns.push({ start, rawEnd, cleanEnd, completedEnd, completed })
  }

  const hasCompletedTurn = turns.length > 0
    ? turns.some((t) => t.completed)
    : parsed.some((p) => p.obj !== null && isClaudeCompletedAssistant(p.obj))

  let sliceEnd = parsed.length
  const completedTurnIndices: number[] = []
  for (let t = 0; t < turns.length; t++) {
    if (turns[t]!.completed) completedTurnIndices.push(t)
  }

  if (
    opts.upToTurn !== undefined
    && opts.totalCompletedTurns !== undefined
    && opts.totalCompletedTurns === completedTurnIndices.length
    && opts.upToTurn >= 1
    && opts.upToTurn <= completedTurnIndices.length
  ) {
    // Exact completed-turn ordinal match (immune to remote SSH / Hub clock skew and same-ms ties).
    const selectedTurn = completedTurnIndices[opts.upToTurn - 1]!
    sliceEnd = (opts.onlyCompletedTurns ? turns[selectedTurn]!.completedEnd : turns[selectedTurn]!.cleanEnd) + 1
  } else if (opts.upToAt !== undefined || opts.upToTurn !== undefined) {
    if (turns.length > 0) {
      const anyTs = opts.upToAt !== undefined && parsed.some((p) => (
        p.ts !== undefined
        && p.obj?.['type'] !== 'queue-operation'
        && p.obj?.['isSidechain'] !== true
        && !(typeof p.obj?.['type'] === 'string' && CLAUDE_FORK_SKIP_TYPES.has(p.obj['type']))
      ))
      if (anyTs && opts.upToAt !== undefined) {
        let selectedTurn = -1
        for (let t = 0; t < turns.length; t++) {
          const span = turns[t]!
          for (let i = span.start; i <= span.cleanEnd; i++) {
            const p = parsed[i]!
            if (p.obj?.['type'] === 'queue-operation' || p.obj?.['isSidechain'] === true) continue
            if (typeof p.obj?.['type'] === 'string' && CLAUDE_FORK_SKIP_TYPES.has(p.obj['type'])) continue
            if (p.ts !== undefined && p.ts <= opts.upToAt) {
              selectedTurn = t
            }
          }
        }
        if (selectedTurn < 0) {
          selectedTurn = opts.upToTurn !== undefined && opts.upToTurn >= 1 && opts.upToTurn <= completedTurnIndices.length
            ? completedTurnIndices[opts.upToTurn - 1]!
            : 0
        }
        // When performing an explicit historical rewind (`historicalCut: true`) and an earlier completed ordinal
        // `upToTurn` exists, never let Hub/CLI clock skew select a later or uncompleted cancelled turn past it.
        if (
          opts.historicalCut === true
          && opts.upToTurn !== undefined
          && opts.upToTurn >= 1
          && opts.upToTurn <= completedTurnIndices.length
        ) {
          const ordinalTurn = completedTurnIndices[opts.upToTurn - 1]!
          if (selectedTurn > ordinalTurn || !turns[selectedTurn]!.completed) {
            selectedTurn = ordinalTurn
          }
        }
        if (opts.onlyCompletedTurns && !turns[selectedTurn]!.completed) {
          let fallback = -1
          for (let t = selectedTurn - 1; t >= 0; t--) {
            if (turns[t]!.completed) { fallback = t; break }
          }
          if (fallback < 0) return { forkRef, rewritten: '', hasCompletedTurn: false, sliced: true }
          selectedTurn = fallback
        }
        sliceEnd = (opts.onlyCompletedTurns ? turns[selectedTurn]!.completedEnd : turns[selectedTurn]!.cleanEnd) + 1
      } else if (opts.upToTurn !== undefined && opts.upToTurn >= 1 && opts.upToTurn <= completedTurnIndices.length) {
        const selectedTurn = completedTurnIndices[opts.upToTurn - 1]!
        sliceEnd = (opts.onlyCompletedTurns ? turns[selectedTurn]!.completedEnd : turns[selectedTurn]!.cleanEnd) + 1
      } else if (opts.onlyCompletedTurns) {
        const lastCompleted = completedTurnIndices.at(-1) ?? -1
        if (lastCompleted < 0) return { forkRef, rewritten: '', hasCompletedTurn: false, sliced: false }
        sliceEnd = turns[lastCompleted]!.completedEnd + 1
      }
    } else {
      if (opts.onlyCompletedTurns && !hasCompletedTurn) {
        return { forkRef, rewritten: '', hasCompletedTurn: false, sliced: false }
      }
      const anyTs = opts.upToAt !== undefined && parsed.some((p) => p.ts !== undefined)
      if (anyTs && opts.upToAt !== undefined) {
        let lastMatch = -1
        for (let i = 0; i < parsed.length; i++) {
          if (parsed[i]!.ts !== undefined && parsed[i]!.ts! <= opts.upToAt) lastMatch = i
        }
        sliceEnd = lastMatch >= 0 ? lastMatch + 1 : parsed.length
      }
    }
  } else if (opts.onlyCompletedTurns) {
    if (turns.length > 0) {
      const lastCompleted = completedTurnIndices.at(-1) ?? -1
      if (lastCompleted < 0) return { forkRef, rewritten: '', hasCompletedTurn: false, sliced: false }
      sliceEnd = turns[lastCompleted]!.completedEnd + 1
    } else if (!hasCompletedTurn) {
      return { forkRef, rewritten: '', hasCompletedTurn: false, sliced: false }
    }
  }

  const window = parsed.slice(0, sliceEnd)
  const oldField = `"sessionId":${JSON.stringify(sourceId)}`
  const newField = `"sessionId":${JSON.stringify(forkRef)}`
  const hasSessionId = window.some((p) => (
    p.obj !== null
      ? p.obj['sessionId'] === sourceId || p.obj['session_id'] === sourceId
      : p.raw.includes(oldField)
  ))
  if (!hasSessionId) {
    throw Object.assign(new Error('Claude transcript has no session id'), {
      code: 'E_CONFLICT',
      details: { reason: 'fork_transcript_empty' },
    })
  }

  const parentLookup = new Map<string, string | null>()
  for (const p of window) {
    if (p.obj && typeof p.obj['uuid'] === 'string' && p.obj['uuid']) {
      parentLookup.set(p.obj['uuid'], typeof p.obj['parentUuid'] === 'string' ? p.obj['parentUuid'] : null)
    }
  }

  const hasStructuredEntries = window.some((p) => p.obj !== null)
  const kept = window.filter((p) => {
    if (p.obj === null) return !hasStructuredEntries
    if (p.obj['isSidechain'] === true) return false
    const t = typeof p.obj['type'] === 'string' ? p.obj['type'] : ''
    if (CLAUDE_FORK_SKIP_TYPES.has(t)) return false
    return true
  })
  if (kept.length === 0) {
    throw Object.assign(new Error('Claude transcript has no forkable entries'), {
      code: 'E_CONFLICT',
      details: { reason: 'fork_transcript_empty' },
    })
  }

  const uuidMap = new Map<string, string>()
  for (const p of kept) {
    if (p.obj && typeof p.obj['uuid'] === 'string' && p.obj['uuid']) {
      uuidMap.set(p.obj['uuid'], randomUUID())
    }
  }

  const remapParent = (rawParent: unknown): string | null => {
    let cur = typeof rawParent === 'string' && rawParent ? rawParent : null
    const seen = new Set<string>()
    while (cur !== null) {
      const mapped = uuidMap.get(cur)
      if (mapped !== undefined) return mapped
      if (seen.has(cur)) break
      seen.add(cur)
      cur = parentLookup.get(cur) ?? null
    }
    return null
  }

  const outLines: string[] = []
  for (const p of kept) {
    if (p.obj !== null) {
      const next: Record<string, unknown> = { ...p.obj }
      if (next['sessionId'] === sourceId) next['sessionId'] = forkRef
      if (next['session_id'] === sourceId) next['session_id'] = forkRef
      const hasUuid = typeof next['uuid'] === 'string' && uuidMap.has(next['uuid'])
      if (hasUuid) {
        next['uuid'] = uuidMap.get(next['uuid'] as string)
        for (const field of CLAUDE_STALE_FORK_FIELDS) {
          if (field in next) delete next[field]
        }
      }
      if (typeof next['parentUuid'] === 'string') {
        next['parentUuid'] = remapParent(next['parentUuid'])
      }
      if (typeof next['logicalParentUuid'] === 'string') {
        next['logicalParentUuid'] = remapParent(next['logicalParentUuid'])
      }
      outLines.push(JSON.stringify(next))
    } else {
      outLines.push(p.raw.split(oldField).join(newField))
    }
  }

  return {
    forkRef,
    rewritten: `${outLines.join('\n')}\n`,
    hasCompletedTurn,
    sliced: sliceEnd < parsed.length,
  }
}

async function writeForkFileAtomic(sourcePath: string, forkRef: string, rewritten: string): Promise<string> {
  const target = join(dirname(sourcePath), `${forkRef}.jsonl`)
  const pending = `${target}.pending`
  try {
    await writeFile(pending, rewritten, { mode: 0o600 })
    await rename(pending, target)
  } catch (err) {
    await unlink(pending).catch(() => undefined)
    throw err
  }
  return forkRef
}

/** Non-blocking atomic clone of a Claude JSONL transcript to a new session UUID. */
export async function cloneClaudeTranscriptAsync(
  sourcePath: string,
  sourceId: string,
  opts: { upToAt?: number | undefined } = {},
): Promise<string> {
  const body = await readFile(sourcePath, 'utf8')
  const { forkRef, rewritten } = rewriteClaudeTranscriptForFork(body, sourceId, {
    ...(opts.upToAt !== undefined ? { upToAt: opts.upToAt } : {}),
  })
  return writeForkFileAtomic(sourcePath, forkRef, rewritten)
}

const REMOTE_READ_TRANSCRIPT_SH = [
  'root="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"',
  'found=""',
  'for f in "$root"/*/"$1.jsonl"; do',
  '  if [ -f "$f" ]; then found="$f"; break; fi',
  'done',
  'if [ -z "$found" ]; then exit 44; fi',
  'printf "__AA_PATH__:%s\\n" "$found"',
  'cat "$found"',
].join('\n')

const REMOTE_WRITE_TRANSCRIPT_SH = [
  'umask 077',
  'tmp="$1/$2.jsonl.pending"',
  'dst="$1/$2.jsonl"',
  'if cat > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$dst"; then',
  '  exit 0',
  'else',
  '  rm -f "$tmp"',
  '  exit 1',
  'fi',
].join('\n')

async function readRemoteClaudeTranscript(
  remote: RemoteSpawnTransport,
  spec: LaunchSpec,
  sourceId: string,
): Promise<{ path: string; body: string } | undefined> {
  if (!/^[A-Za-z0-9_-]+$/u.test(sourceId)) return undefined
  const res = await remote.exec({
    command: 'sh',
    args: ['-c', REMOTE_READ_TRANSCRIPT_SH, 'aa-claude-fork', sourceId],
    ...(spec.env ? { env: { ...spec.env } } : {}),
    timeoutMs: 15_000,
  })
  if (res.code === 44) return undefined
  if (res.code !== 0) {
    const detail = res.stderr.trim() || `exit ${String(res.code)}`
    throw Object.assign(new Error(`Failed to read remote Claude transcript: ${detail}`), {
      code: 'E_AGENT_UNAVAILABLE',
      details: { reason: 'fork_remote_read_failed' },
    })
  }
  const nl = res.stdout.indexOf('\n')
  const head = nl >= 0 ? res.stdout.slice(0, nl).trim() : res.stdout.trim()
  if (!head.startsWith('__AA_PATH__:')) return undefined
  const remotePath = head.slice('__AA_PATH__:'.length).trim()
  if (!remotePath) return undefined
  const body = nl >= 0 ? res.stdout.slice(nl + 1) : ''
  return { path: remotePath, body }
}

async function writeRemoteClaudeTranscript(
  remote: RemoteSpawnTransport,
  spec: LaunchSpec,
  remotePath: string,
  forkRef: string,
  rewritten: string,
): Promise<string> {
  const targetDir = posix.dirname(remotePath)
  const res = await remote.exec({
    command: 'sh',
    args: ['-c', REMOTE_WRITE_TRANSCRIPT_SH, 'aa-claude-fork', targetDir, forkRef],
    ...(spec.env ? { env: { ...spec.env } } : {}),
    stdin: rewritten,
    timeoutMs: 15_000,
  })
  if (res.code !== 0) {
    const detail = res.stderr.trim() || `exit ${String(res.code)}`
    throw Object.assign(new Error(`Failed to write remote Claude transcript: ${detail}`), {
      code: 'E_AGENT_UNAVAILABLE',
      details: { reason: 'fork_remote_write_failed' },
    })
  }
  return forkRef
}

/** Shared native fork flow for both local (SDK / stream-json) and SSH-remote Claude sessions. */
export async function forkClaudeSessionTranscript(params: {
  spec: LaunchSpec
  claudeRoot?: string | undefined
  remote?: RemoteSpawnTransport | undefined
  isDead: () => boolean
  isRunning: () => boolean
  currentEngineRef: () => string | undefined
  whenEngineRef: () => Promise<string | undefined>
  waitIdle: (ms: number) => Promise<void>
  boundary: 'last_turn_end' | 'now'
  opts?: ForkOptions | undefined
}): Promise<{ forkRef: string }> {
  if (params.isDead()) {
    throw Object.assign(new Error('Claude session is closed'), {
      code: 'E_AGENT_UNAVAILABLE',
      details: { reason: 'session_closed' },
    })
  }

  let sourceId = params.currentEngineRef()
  if (!sourceId) {
    if (!params.isRunning()) {
      throw Object.assign(new Error('Claude session has no conversation to fork yet; send a message first'), {
        code: 'E_NO_ENGINE_REF',
        details: { reason: 'fork_no_engine_ref' },
      })
    }
    sourceId = await Promise.race([
      params.whenEngineRef(),
      new Promise<undefined>((resolve) => {
        const t = setTimeout(() => resolve(undefined), 5_000)
        t.unref()
      }),
    ])
  }
  if (!sourceId) {
    const busy = params.isRunning()
    throw Object.assign(
      new Error(busy ? 'Claude is still initializing the first turn; wait for it to finish and retry' : 'Claude session has no engine id yet'),
      { code: busy ? 'E_CONFLICT' : 'E_NO_ENGINE_REF', details: { reason: busy ? 'fork_busy' : 'fork_no_engine_ref' } },
    )
  }

  const upToAt = params.opts?.upToAt
  const upToTurn = params.opts?.upToTurn
  const totalCompletedTurns = params.opts?.totalCompletedTurns
  const historicalCut = params.opts?.historicalCut
  const cutOpts = {
    ...(upToAt !== undefined ? { upToAt } : {}),
    ...(upToTurn !== undefined ? { upToTurn } : {}),
    ...(totalCompletedTurns !== undefined ? { totalCompletedTurns } : {}),
    ...(historicalCut !== undefined ? { historicalCut } : {}),
  }

  const loadSource = async (): Promise<{ path: string; body: string } | undefined> => {
    if (params.remote) return readRemoteClaudeTranscript(params.remote, params.spec, sourceId)
    const p = findClaudeTranscriptPath(params.spec, sourceId, params.claudeRoot)
    if (!p) return undefined
    const body = await readFile(p, 'utf8')
    return { path: p, body }
  }

  const writeFork = async (sourcePath: string, forkRef: string, rewritten: string): Promise<{ forkRef: string }> => {
    if (params.remote) {
      await writeRemoteClaudeTranscript(params.remote, params.spec, sourcePath, forkRef, rewritten)
      return { forkRef }
    }
    await writeForkFileAtomic(sourcePath, forkRef, rewritten)
    return { forkRef }
  }

  // While a turn is running and the caller asked for `last_turn_end`, fork immediately from the already-persisted
  // completed turn prefix on disk instead of stalling (and timing out) behind the active turn.
  if (params.isRunning() && params.boundary === 'last_turn_end') {
    const existing = await loadSource()
    if (existing) {
      const candidate = rewriteClaudeTranscriptForFork(existing.body, sourceId, {
        ...cutOpts,
        onlyCompletedTurns: true,
      })
      if (candidate.hasCompletedTurn && candidate.rewritten !== '') {
        return writeFork(existing.path, candidate.forkRef, candidate.rewritten)
      }
    }
    // No completed turn on disk yet (first turn still running): wait briefly for it to settle.
    await params.waitIdle(12_000)
  } else if (params.isRunning()) {
    await params.waitIdle(12_000)
  }

  const source = await loadSource()
  if (!source) {
    throw Object.assign(new Error('Claude has not persisted this session yet; send a message first'), {
      code: 'E_NO_ENGINE_REF',
      details: { reason: 'fork_not_persisted' },
    })
  }
  const { forkRef, rewritten } = rewriteClaudeTranscriptForFork(source.body, sourceId, cutOpts)
  return writeFork(source.path, forkRef, rewritten)
}

export class ClaudeSdkSession implements AdapterSession {
  readonly sessionId: string
  /** Claude's permission response takes a reason on deny: the user's reply goes to the model with the decision. */
  takesAnswerMessage(requestId: string, denied: boolean): boolean { return denied && this.pending.has(requestId) }
  private readonly emitter: DraftEmitter
  private readonly stream = new ClaudeStreamProjection()
  private readonly deps: ClaudeSdkSessionDeps
  private readonly caps: ClaudeCliCapabilities
  private readonly inbox = new UserMessageQueue()
  private readonly pending = new Map<string, PendingPermission>()
  private readonly activeTaskIds = new Set<string>()
  private readonly fgTaskIds = new Set<string>()
  private readonly excludedTaskIds = new Set<string>()
  /** Display-only fallback descriptions keyed by tool_use_id (attached only when an authoritative `system:task_started` omits description). */
  private readonly toolCallDescriptions = new Map<string, string>()
  private readonly streamedToolInput = new Map<string, string>()
  private readonly toolParents = new Map<string, string[]>()
  private readonly subagentCatalog = new Map<string, { taskId: string; name?: string; parentId: string; depth: number; status: 'running' | 'done' | 'failed' | 'stopped' }>()
  private readonly taskToChildId = new Map<string, string>()
  private readonly linkedSubagentIds = new Set<string>()
  private readonly idWaiters: Array<(id: string | undefined) => void> = []
  private idleWaiters: Array<() => void> = []
  private queryHandle: ClaudeSdkQuery | undefined
  private supervised: SupervisedProcess | undefined
  private ownershipHandle: OwnershipHandle | undefined
  private engineId: string | undefined
  private binKey: string | undefined
  private configDir: string | undefined
  private mode: PermissionTier = 'full'
  private planMode = false
  private modeId = 'acceptEdits'
  private lastNonPlanModeId: ClaudePermissionMode = 'acceptEdits'
  private currentModelId: string | undefined
  private initModel: string | undefined
  private lastRootResponseModel: string | undefined
  private observedCliVersion: string | undefined
  private effort: string | undefined
  private deferredEffort: string | undefined
  private compacting = false
  private flagSettingsUnsupported = false
  private contextUsageUnsupported = false
  private contextUsageSummaryUnsupported = false
  private readonly permissionLadder = createClaudePermissionLadderState()
  private sawFirstFrame = false
  private awaitingStartup = true
  private stderrTail = ''
  private childClosedPromise: Promise<void> | undefined
  private resolveFirstFrame: (() => void) | undefined
  private resolveEarlyFailure: ((err: Error) => void) | undefined
  private startupMismatchError: Error | undefined
  private startupError: Error | undefined
  private cwd = ''
  private discoveredCommands: SlashCommandDecl[] = []
  private sdkCommands: RawClaudeSdkCommand[] = []
  private fsCommands: SlashCommandDecl[] = []
  private initSlashCommands: string[] = []
  private initSkills: string[] = []
  private lastCommandsKey = ''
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
  private cleanupCloseWatcher: (() => void) | undefined
  private dead = false
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private contextWindow: number | undefined
  private botRuntime: ResolvedBotRuntime | undefined
  private sessionAttachmentDir: string | undefined
  private initTools: string[] = []
  private initMcpServers: Array<{ name: string; status: string; error?: string }> = []

  constructor(sessionId: string, deps: ClaudeSdkSessionDeps) {
    this.sessionId = sessionId
    this.deps = deps
    this.caps = deps.capabilities ?? new ClaudeCliCapabilities()
    this.emitter = new DraftEmitter(sessionId, Date.now, { bufferEarly: true })
  }

  isPlanMode(): boolean { return this.planMode }
  currentModeId(): string { return this.modeId }
  currentModel(): string | undefined { return this.currentModelId }
  currentEffort(): string | undefined { return this.effort }

  engineRef(): string | undefined { return this.engineId }
  whenEngineRef(): Promise<string | undefined> {
    if (this.engineId !== undefined || this.dead) return Promise.resolve(this.engineId)
    return new Promise((resolve) => this.idWaiters.push(resolve))
  }
  state(): AdapterSessionState { return this.dead ? 'closed' : this.running ? 'running' : 'idle' }
  canSteer(): boolean { return this.running && !this.dead }
  activeTasks(): number { return this.activeTaskIds.size + this.fgTaskIds.size }
  pendingRequests(): number { return this.pending.size }
  onEvent(cb: (draft: SessionEventDraft) => void): () => void { return this.emitter.onEvent(cb) }

  private attachStderrDetail(err: unknown): string {
    const base = err instanceof Error ? err.message : String(err ?? '')
    const tail = this.stderrTail.trim().split('\n').slice(-3).join(' ').trim()
    if (tail && !base.includes(tail)) {
      return base ? `${base}: ${tail}` : tail
    }
    return base
  }

  private async waitForChildStderrFlush(maxMs = 200): Promise<void> {
    const closed = this.childClosedPromise
    if (!closed) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        closed,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, maxMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async start(opts: OpenOptions): Promise<void> {
    this.awaitingStartup = true
    this.startupMismatchError = undefined
    this.startupError = undefined
    this.botRuntime = opts.botRuntime
    this.sessionAttachmentDir = opts.sessionAttachmentDir
    this.mode = opts.botRuntime ? (opts.botRuntime.permissionMode ?? 'full') : (opts.mode ?? 'full')
    this.cwd = opts.botRuntime ? resolveBotWorkingDir(opts.botRuntime, opts.cwd) : opts.cwd
    this.effort = undefined
    this.deferredEffort = undefined
    this.planMode = opts.botRuntime ? false : (opts.planMode === true || opts.modeId === 'plan' || this.mode === 'read')
    const mergedSpecEnv: Record<string, string> = {
      ...(this.deps.profile?.env ?? {}),
      ...(this.deps.spec.env ?? {}),
    }
    const bin = resolveClaudeLocalBin(this.deps.spec.command, mergedSpecEnv, this.deps.extraSearchDirs)
    if (!bin && !this.deps.queryImpl) {
      throw Object.assign(new Error(`${this.deps.spec.command}: not found`), { code: 'NOT_FOUND' })
    }
    if (opts.engineRef) this.resolveEngineId(opts.engineRef)

    const queryFn = this.deps.queryImpl ?? (await loadClaudeAgentSdk()).query
    if (this.dead) return
    const explicitEnvKeys = new Set(Object.keys(mergedSpecEnv))
    const env: Record<string, string> = opts.botRuntime
      ? applyClaudeAutoUpdaterSuppression(
          { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1', ...opts.botRuntime.isolatedEnv },
          opts.botRuntime.isolatedEnv,
        )
      : applyClaudeAutoUpdaterSuppression(
          {
            CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
            ...sanitizeClaudeConfigDir(stripRejectedClaudeApiKey(cleanEnv(process.env, mergedSpecEnv), { explicitKeys: explicitEnvKeys })),
          },
          mergedSpecEnv,
        )
    this.configDir = opts.botRuntime
      ? opts.botRuntime.configDir
      : (env['CLAUDE_CONFIG_DIR'] ?? claudeConfigDirFor(this.deps.spec, this.deps.claudeRoot))
    const leadingRunnerArgs = extractLeadingRunnerArgs(this.deps.spec.args)
    const versionArgs = this.deps.profile?.versionArgs
    const customParser = compileVersionPattern(this.deps.profile?.versionPattern)
    this.binKey = await this.caps.resolveBinKey({
      binPath: bin,
      command: this.deps.spec.command,
      prefixArgs: leadingRunnerArgs,
      versionArgs,
      ...(customParser ? { customParser } : {}),
      cwd: this.cwd,
      env,
    })
    if (this.dead) return
    const capTarget = {
      binKey: this.binKey,
      binPath: bin,
      command: this.deps.spec.command,
      prefixArgs: leadingRunnerArgs,
      versionArgs,
      ...(customParser ? { customParser } : {}),
      configDir: this.configDir,
      hostKey: 'local',
      cwd: this.cwd,
      env,
      startProbe: this.deps.queryImpl === undefined && (!leadingRunnerArgs || leadingRunnerArgs.length === 0),
      ...(this.deps.diagnostics ? { diagnostics: this.deps.diagnostics } : {}),
    }
    const allowDangerSupport = await this.caps.checkFeature('allowDangerouslySkipPermissions', capTarget)
    if (this.dead) return
    const effortSupport = opts.effort ? await this.caps.checkFeature('effortFlag', capTarget) : 'unknown'
    if (this.dead) return
    const thinkingDisplaySupport = await this.caps.checkFeature('thinkingDisplay', capTarget)
    if (this.dead) return
    const mcpConfigRefused = this.caps.isFlagRefused(this.binKey, '--mcp-config', this.configDir, 'local')
    if (opts.botRuntime && mcpConfigRefused) {
      throw Object.assign(
        new Error('Enterprise policy (disableSideloadFlags) blocks --mcp-config required for isolated Bot MCP servers'),
        { code: 'E_CLAUDE_ENTERPRISE_POLICY' },
      )
    }
    if (
      opts.botRuntime?.systemContract
      && this.caps.isFlagRefused(this.binKey, '--append-system-prompt', this.configDir, 'local')
    ) {
      const msg = 'Claude Code CLI refused --append-system-prompt, which is required to enforce the isolated Bot system contract. Upgrade Claude Code CLI to a version supporting --append-system-prompt.'
      this.deps.diagnostics?.record('claude_bot_system_contract_refused', 'error', msg, { flag: '--append-system-prompt' })
      const installedVersion = this.observedCliVersion ?? (this.binKey ? this.caps.getCachedVersion(this.binKey) : undefined)
      throw new ProtocolError('E_CLI_VERSION_UNSUPPORTED', msg, {
        agent: 'claude',
        flag: '--append-system-prompt',
        ...(installedVersion ? { installedVersion } : {}),
        upgradeHint: this.deps.profile?.installHint ?? STRUCTURED_CLI_SPECS.claude.installHint,
      })
    }

    if (!opts.botRuntime && !this.planMode && opts.modeId && !isClaudePermissionMode(opts.modeId)) {
      this.emitter.emit({
        kind: 'notice',
        tone: 'warn',
        code: 'E_CLAUDE_MODE_UNKNOWN',
        text: `Claude Code has no permission mode "${opts.modeId}"; starting in ${mapPermissionTierToClaudeMode(this.mode)} (the "${this.mode}" tier) instead.`,
      })
    }
    let permMode: ClaudePermissionMode = opts.botRuntime
      ? 'default'
      : this.planMode
        ? 'plan'
        : opts.modeId && isClaudePermissionMode(opts.modeId)
          ? (opts.modeId as ClaudePermissionMode)
          : mapPermissionTierToClaudeMode(this.mode)
    let useRawDangerousBypass = false
    if (opts.botRuntime) {
      const isClampedReadOnly = isBotRuntimeReadOnlyClamped(opts.botRuntime) || isBotRuntimeReadOnlyLocked(opts.botRuntime)
      if (isClampedReadOnly) {
        this.mode = 'read'
        this.planMode = true
        this.modeId = 'plan'
        this.lastNonPlanModeId = 'default'
      } else {
        const requestedBotModeId = opts.botRuntime.permissionModeId ?? opts.modeId
        const logicalMode: ClaudePermissionMode = requestedBotModeId && isClaudePermissionMode(requestedBotModeId)
          ? (requestedBotModeId as ClaudePermissionMode)
          : mapPermissionTierToClaudeMode(this.mode)
        this.planMode = logicalMode === 'plan' || opts.planMode === true
        this.modeId = this.planMode ? 'plan' : logicalMode
        const impliedTier = tierForNativeMode('claude', this.modeId)
        if (impliedTier !== undefined) this.mode = impliedTier
        else if (this.modeId === 'auto' || this.modeId === 'dontAsk') this.mode = 'write'
        this.lastNonPlanModeId = logicalMode !== 'plan'
          ? logicalMode
          : mapPermissionTierToClaudeMode(this.mode === 'read' ? 'full' : this.mode)
      }
    } else {
      const rootBlocked = isRunningAsRoot() || this.caps.isRootBypassRefused('local')
      if (permMode === 'bypassPermissions') {
        if (rootBlocked) {
          permMode = 'acceptEdits'
          this.mode = 'write'
          this.planMode = false
          this.modeId = 'acceptEdits'
          this.lastNonPlanModeId = 'acceptEdits'
          this.emitter.emit({
            kind: 'notice',
            tone: 'warn',
            code: 'E_CLAUDE_ROOT_BYPASS_DEGRADED',
            text: 'Claude Code does not allow bypassPermissions as root; starting in acceptEdits instead.',
          })
        } else {
          this.modeId = 'bypassPermissions'
          this.mode = 'full'
          this.lastNonPlanModeId = 'bypassPermissions'
          this.startupRequestedBypass = true
          if (allowDangerSupport === 'unsupported' || (allowDangerSupport === 'unknown' && this.deps.queryImpl === undefined)) {
            useRawDangerousBypass = true
          }
        }
      } else {
        this.modeId = permMode
        if (!this.planMode) {
          const impliedTier = tierForNativeMode('claude', permMode)
          if (impliedTier !== undefined) this.mode = impliedTier
        }
        this.lastNonPlanModeId = permMode !== 'plan'
          ? permMode
          : (this.mode === 'read' ? 'default' : mapPermissionTierToClaudeMode(this.mode))
      }
    }

    // NOTE: `@anthropic-ai/claude-agent-sdk/sdk.mjs` defaults an omitted `permissionMode` to `"default"`
    // (`permissionMode: f_ = "default"`), which causes the SDK to pass `--permission-mode default` alongside
    // `extraArgs['dangerously-skip-permissions']`. On Claude 1.x CLIs (which lack `--allow-dangerously-skip-permissions`),
    // combining `--permission-mode default` with `--dangerously-skip-permissions` conflicts — so fall back cleanly
    // to the `stream-json` transport (which passes `--dangerously-skip-permissions` alone).
    if (useRawDangerousBypass) {
      const cliVer = this.observedCliVersion ?? (this.binKey ? this.caps.getCachedVersion(this.binKey) : undefined)
      throw new Error(
        `Claude CLI (${cliVer ?? 'unknown'}) does not support --allow-dangerously-skip-permissions (unknown option '--allow-dangerously-skip-permissions'); falling back to stream-json.`,
      )
    }

    const sdkExtraArgs: Record<string, string | null> = {}
    const hasExplicitThinkingDisplay = [...(this.deps.spec.args ?? []), ...(this.deps.profile?.extraArgs ?? [])]
      .some((a) => a === '--thinking-display' || a.startsWith('--thinking-display='))
    if (thinkingDisplaySupport === 'supported' && !hasExplicitThinkingDisplay) {
      sdkExtraArgs['thinking-display'] = 'summarized'
    }

    const canUseTool: CanUseTool = (toolName, input, ctx) => this.handleCanUseTool(toolName, input, ctx)

    const filteredExtra = this.deps.profile?.extraArgs && this.deps.profile.extraArgs.length > 0
      ? filterRefusedOptionalArgs(
          this.deps.profile.extraArgs,
          (flag) => this.caps.isFlagRefused(this.binKey, flag, this.configDir, 'local'),
        )
      : { args: [] as string[], dropped: [] as string[] }
    if (filteredExtra.dropped.length > 0) {
      this.deps.diagnostics?.record(
        'claude_extra_args_dropped',
        'warn',
        `Omitted refused profile extraArgs: ${filteredExtra.dropped.join(', ')}`,
        { dropped: filteredExtra.dropped },
      )
    }

    const profileArgs = [
      ...(this.deps.specIncludesProfileArgs ? [] : (this.deps.profile?.args ?? [])),
      ...filteredExtra.args,
      ...(!opts.botRuntime && this.mode === 'full' ? (this.deps.profile?.fullModeArgs ?? []) : []),
    ]

    const spawnClaudeCodeProcess = (spawnOpts: SpawnOptions): SpawnedProcess => {
      const mergedEnv: NodeJS.ProcessEnv = opts.botRuntime
        ? { ...env }
        : { ...env, ...spawnOpts.env }
      // Orca `SGc` parity: preserve `spawnOpts.command` (e.g. `node`) when `spawnOpts.args[0]` is a `.js`/`.mjs`
      // script entrypoint (whether the SDK's bundled `cli.js` or a JS `pathToClaudeCodeExecutable`), so
      // `spec.args` are spliced AFTER the script path rather than passed as flags to the Node runtime itself.
      const firstArg = spawnOpts.args[0]
      const isJsScriptArg = Boolean(
        firstArg && /\.(?:js|mjs|cjs|ts|tsx|jsx)$/i.test(firstArg),
      )
      const rawCmd = spawnOpts.command || bin || this.deps.spec.command
      const specPrefix = this.deps.spec.args ?? []
      const rawArgs: string[] = isJsScriptArg
        ? [firstArg!, ...specPrefix, ...spawnOpts.args.slice(1), ...profileArgs]
        : [...specPrefix, ...spawnOpts.args, ...profileArgs]
      const launch = resolveLaunchWithEffectivePath(rawCmd, rawArgs, mergedEnv)
      const proc = spawnSupervisedProcess({
        command: launch.file,
        args: launch.args,
        cwd: opts.botRuntime ? this.cwd : (spawnOpts.cwd ?? opts.cwd),
        env: launch.env ? { ...mergedEnv, ...launch.env } : mergedEnv,
        ...(launch.env && Object.keys(launch.env).length > 0 ? { preserveEnv: launch.env } : {}),
        ...(launch.options?.windowsVerbatimArguments !== undefined
          ? { windowsVerbatimArguments: launch.options.windowsVerbatimArguments }
          : {}),
        lifetime: 'session',
        closeRequest: 'stdin-end-and-sigterm',
      })
      this.supervised = proc
      this.stderrTail = ''
      proc.child.stderr?.setEncoding('utf8')
      proc.child.stderr?.on('data', (chunk: string) => {
        this.stderrTail = `${this.stderrTail}${chunk}`.slice(-4_000)
      })
      this.cleanupCloseWatcher?.()
      this.childClosedPromise = new Promise<void>((resolveClosed) => {
        this.cleanupCloseWatcher = onChildClosedAfterExit(proc.child, (code, signal) => {
          resolveClosed()
          if (this.dead) return
          if (code !== 0 && this.stderrTail) {
            this.caps.observeExit(this.stderrTail, {
              binKey: this.binKey,
              configDir: this.configDir,
              hostKey: 'local',
            })
          }
          if (this.awaitingStartup && code !== 0) {
            const tail = this.stderrTail.trim().split('\n').slice(-3).join(' ').trim()
            const detail = tail
              || (signal
                ? `Claude Code process killed by signal ${signal} during startup`
                : `Claude Code process exited during startup with code ${String(code)}`)
            const err = new Error(detail)
            if (isSdkCliMismatchError(detail)) {
              this.startupMismatchError = err
            }
            this.startupError ??= err
            this.resolveEarlyFailure?.(err)
          }
        })
      })
      if (this.deps.ownership) {
        void proc.pgid.then((pgid) => {
          if (pgid && !this.dead) {
            this.ownershipHandle = this.deps.ownership!.register({
              pgid,
              agentId: 'claude',
              sessionId: this.sessionId,
            })
          }
        })
      }
      if (spawnOpts.signal) {
        if (spawnOpts.signal.aborted) {
          void proc.stop({ immediate: true })
        } else {
          spawnOpts.signal.addEventListener('abort', () => { void proc.stop() }, { once: true })
        }
      }
      return proc.child as unknown as SpawnedProcess
    }

    if (opts.pluginMcp && mcpConfigRefused && !opts.botRuntime) {
      const serverName = opts.pluginMcp.serverName || 'aa'
      this.emitter.emit({
        kind: 'notice',
        tone: 'warn',
        code: 'E_CLAUDE_SIDELOAD_REFUSED',
        text: `Organization managed settings (disableSideloadFlags) blocked --mcp-config; plugin MCP server "${serverName}" was not mounted.`,
        details: { serverName },
      })
      this.deps.diagnostics?.record(
        'claude_sideload_refused',
        'warn',
        `Plugin MCP server "${serverName}" omitted due to disableSideloadFlags`,
        { serverName },
      )
    }

    const pluginGatewayEntry = opts.pluginMcp && !mcpConfigRefused
      ? {
          [opts.pluginMcp.serverName || 'aa']: {
            type: 'http' as const,
            url: opts.pluginMcp.url,
            headers: { Authorization: `Bearer ${opts.pluginMcp.token}` },
          },
        }
      : undefined
    const botMcpServers: Record<string, { type: 'http'; url: string; headers: Record<string, string> }> | undefined = opts.botRuntime
      ? {
          anywhere: { type: 'http', url: opts.botRuntime.mcpUrl, headers: { Authorization: `Bearer ${opts.botRuntime.botToken}` } },
          'anywhere-memory': { type: 'http', url: opts.botRuntime.memoryMcpUrl, headers: { Authorization: `Bearer ${opts.botRuntime.botToken}` } },
          ...Object.fromEntries(opts.botRuntime.externalMcpServers.map((s) => [s.name, { type: 'http' as const, url: s.url, headers: { Authorization: `Bearer ${opts.botRuntime!.botToken}` } }])),
          ...(pluginGatewayEntry ?? {}),
        }
      : undefined
    const effectiveModel = opts.model && opts.model !== 'default' ? opts.model : opts.botRuntime?.providerAuth?.model
    const effectiveSystem = opts.botRuntime ? opts.botRuntime.systemContract : opts.system

    const isDelegateOnly = opts.botRuntime?.executionStance === 'delegate_only'
    const enterpriseManagedMcp = Boolean(opts.botRuntime && this.caps.isEnterpriseManagedMcpRefused('local'))
    const enterpriseBotDisallowed = opts.botRuntime && enterpriseManagedMcp
      ? computeEnterpriseBotDisallowedTools(this.caps.managedMcpFilePath(), opts.botRuntime.allowedMcpServerNames)
      : []
    const disallowedToolsList = [
      ...(isDelegateOnly ? CLAUDE_STEWARD_DISALLOWED_TOOLS : []),
      ...enterpriseBotDisallowed,
    ]
    const dedupedDisallowedTools = disallowedToolsList.length > 0 ? [...new Set(disallowedToolsList)] : undefined
    const rootBlocked = isRunningAsRoot() || this.caps.isRootBypassRefused('local')
    const allowDangerFlag = !opts.botRuntime && !rootBlocked && (
      permMode === 'bypassPermissions'
        ? true
        : (allowDangerSupport === 'supported' || (this.deps.queryImpl !== undefined && allowDangerSupport !== 'unsupported'))
    )
    const passEffortAtSpawn = Boolean(
      opts.effort && (
        effortSupport === 'supported'
        || (this.deps.queryImpl !== undefined && effortSupport !== 'unsupported')
      ),
    )
    if (opts.effort) {
      if (passEffortAtSpawn) {
        this.effort = opts.effort
        this.deferredEffort = undefined
      } else if (effortSupport === 'unknown') {
        this.effort = undefined
        this.deferredEffort = opts.effort
      } else {
        this.effort = undefined
        this.deferredEffort = undefined
        this.emitter.emit({
          kind: 'notice',
          tone: 'warn',
          code: 'E_EFFORT_UNSUPPORTED',
          text: `Claude Code CLI does not support reasoning effort "${opts.effort}"; starting with default effort.`,
          details: { effort: opts.effort },
        })
        this.deps.diagnostics?.record(
          'claude_effort_unsupported',
          'warn',
          `Ignored startup effort "${opts.effort}" (unsupported by installed Claude CLI)`,
          { effort: opts.effort },
        )
      }
    }

    const settingSourcesSupport = this.caps.checkFeatureSync('settingSources', this.binKey, this.configDir, 'local')
    const omitSettingSources = !opts.botRuntime && settingSourcesSupport === 'unsupported'

    const sdkOptions: ClaudeSdkOptions = {
      cwd: this.cwd,
      env,
      includePartialMessages: true,
      permissionMode: permMode,
      ...(Object.keys(sdkExtraArgs).length > 0 ? { extraArgs: sdkExtraArgs } : {}),
      // Ordinary user sessions (Spike S1): keep `settingSources: ['user','project','local']` + `strictMcpConfig: false`
      // so user `.mcp.json` is preserved while incrementally mounting the `aa` plugin MCP gateway;
      // omit `settingSources` on 1.x CLIs where `--setting-sources` is unsupported.
      ...(opts.botRuntime
        ? { settingSources: [] as ClaudeSdkOptions['settingSources'] }
        : omitSettingSources
          ? {}
          : { settingSources: ['user', 'project', 'local'] as ClaudeSdkOptions['settingSources'] }),
      ...(opts.botRuntime
        ? { strictMcpConfig: !enterpriseManagedMcp, mcpServers: botMcpServers }
        : {
            strictMcpConfig: false,
            skills: 'all',
            ...(pluginGatewayEntry ? { mcpServers: pluginGatewayEntry } : {}),
          }),
      ...(dedupedDisallowedTools ? { disallowedTools: dedupedDisallowedTools } : {}),
      ...(allowDangerFlag ? { allowDangerouslySkipPermissions: true } : {}),
      ...(effectiveModel && effectiveModel !== 'default' ? { model: effectiveModel } : {}),
      ...(passEffortAtSpawn && opts.effort ? { effort: opts.effort as ClaudeSdkOptions['effort'] } : {}),
      ...(opts.engineRef ? { resume: opts.engineRef } : {}),
      ...(effectiveSystem ? { systemPrompt: { type: 'preset', preset: 'claude_code', append: effectiveSystem } } : {}),
      ...(bin ? { pathToClaudeCodeExecutable: bin } : {}),
      canUseTool,
      spawnClaudeCodeProcess,
    }

    if (this.dead) return
    // Save/restore process.env.CLAUDE_AGENT_SDK_VERSION around query() so SDK never leaks it globally.
    const previousSdkVersion = process.env['CLAUDE_AGENT_SDK_VERSION']
    try {
      this.queryHandle = queryFn({
        prompt: this.inbox,
        options: sdkOptions,
      })
    } catch (err) {
      this.awaitingStartup = false
      this.caps.observeExit(err instanceof Error ? err : String(err), {
        binKey: this.binKey,
        configDir: this.configDir,
        hostKey: 'local',
      })
      await this.teardownRuntime(true)
      throw err
    } finally {
      if (previousSdkVersion === undefined) delete process.env['CLAUDE_AGENT_SDK_VERSION']
      else process.env['CLAUDE_AGENT_SDK_VERSION'] = previousSdkVersion
    }

    if (this.dead) {
      this.awaitingStartup = false
      await this.teardownRuntime(true)
      return
    }

    const q = this.queryHandle
    const qWithInit = q as unknown as {
      initializationResult?: () => Promise<{ commands?: RawClaudeSdkCommand[]; current_permission_mode?: string }>
    }
    const initResultPromise = typeof qWithInit.initializationResult === 'function'
      ? qWithInit.initializationResult()
      : undefined
    // Prevent unhandled rejection if startup settles via another branch before refreshSdkCommands attaches.
    initResultPromise?.catch(() => undefined)

    const firstFramePromise = new Promise<'frame'>((resolve) => {
      this.resolveFirstFrame = () => resolve('frame')
    })
    const earlyFailurePromise = new Promise<Error>((resolve) => {
      this.resolveEarlyFailure = (err) => resolve(err)
    })

    void this.pumpStream(q)
    void this.refreshSdkCommands(3_000, initResultPromise)

    try {
      if (this.startupMismatchError || this.startupError) {
        const err = (this.startupMismatchError ?? this.startupError)!
        await this.close()
        throw err
      }
      if (this.supervised || initResultPromise !== undefined) {
        const initReadyPromise: Promise<'ready' | Error> = initResultPromise !== undefined
          ? initResultPromise.then(
              () => 'ready' as const,
              async (err: unknown) => {
                if (!isSdkCliMismatchError(this.attachStderrDetail(err))) {
                  await this.waitForChildStderrFlush(200)
                }
                const detailed = this.attachStderrDetail(err)
                this.caps.observeExit(detailed, {
                  binKey: this.binKey,
                  configDir: this.configDir,
                  hostKey: 'local',
                })
                const startupErr = new Error(detailed || 'Claude SDK initialization failed')
                if (isSdkCliMismatchError(detailed)) {
                  this.startupMismatchError = startupErr
                  return startupErr
                }
                this.startupError ??= startupErr
                return this.startupMismatchError ?? startupErr
              },
            )
          : firstFramePromise.then(() => 'ready' as const)

        const capMs = this.supervised ? 2_000 : 100
        let timer: ReturnType<typeof setTimeout> | undefined
        const startupCapTimer = new Promise<'cap'>((resolve) => {
          timer = setTimeout(() => resolve('cap'), capMs)
          timer.unref?.()
        })
        try {
          const outcome = await Promise.race([
            initReadyPromise,
            earlyFailurePromise,
            startupCapTimer,
          ])
          const fatalErr = this.startupMismatchError
            ?? (outcome instanceof Error ? outcome : this.startupError)
          if (fatalErr) {
            await this.close()
            throw fatalErr
          }
          if (this.dead && this.supervised) {
            const detail = this.attachStderrDetail('Claude Code process exited unexpectedly during startup')
            await this.close()
            throw new Error(detail)
          }
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      } else {
        await Promise.resolve()
        const fatalErr = this.startupMismatchError ?? this.startupError
        if (fatalErr) {
          await this.close()
          throw fatalErr
        }
      }
    } finally {
      this.awaitingStartup = false
      this.resolveEarlyFailure = undefined
      this.resolveFirstFrame = undefined
    }
    this.bumpIdle()
  }

  private async handleCanUseTool(
    toolName: string,
    input: Record<string, unknown>,
    ctx: {
      signal: AbortSignal
      suggestions?: PermissionUpdate[]
      decisionReason?: string
      toolUseID: string
      agentID?: string
      requiresUserInteraction?: boolean
      requires_user_interaction?: boolean
      serverPolicyAskOnly?: boolean
      matchedAskRule?: unknown
    },
  ): Promise<PermissionResult> {
    const path = ctx.agentID ? [ctx.agentID] : []
    const mustAsk =
      NEVER_AUTO_APPROVE_TOOLS.has(toolName)
      || ctx.requiresUserInteraction === true
      || ctx.requires_user_interaction === true
      || ctx.serverPolicyAskOnly === true
      || Boolean(ctx.matchedAskRule)

    if (ctx.signal.aborted) {
      return { behavior: 'deny', message: 'Turn cancelled', interrupt: false, toolUseID: ctx.toolUseID }
    }
    if (this.running) {
      this.currentTurnHasActivity = true
      this.idleSettledPendingResult = false
      if (!ctx.agentID && this.steeredViaCompactionNext) {
        this.sawPostCompactSteerActivity = true
      }
    }

    const isHeadlessWorkerBot = isHeadlessBotRuntime(this.botRuntime)
    if (this.botRuntime && (!mustAsk || isHeadlessWorkerBot)) {
      const decision = evaluateBotToolPermission(toolName, input, {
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
      if (decision.action === 'allow') {
        return { behavior: 'allow', updatedInput: input, toolUseID: ctx.toolUseID }
      }
      if (decision.action === 'deny') {
        return {
          behavior: 'deny',
          message: decision.reason ?? `Bot security boundary blocked tool "${toolName}".`,
          interrupt: false,
          toolUseID: ctx.toolUseID,
        }
      }
    }

    if (
      !this.botRuntime
      && !mustAsk
      && (
        (this.modeId === 'bypassPermissions' && !this.planMode)
        || (this.planMode && this.mode === 'full' && CLAUDE_SDK_READ_TOOLS.has(toolName))
      )
    ) {
      return { behavior: 'allow', updatedInput: input, toolUseID: ctx.toolUseID }
    }

    const requestId = randomUUID()
    const isQuestion = toolName === 'AskUserQuestion'
    let parsedQuestions: ReturnType<typeof claudeQuestions>['questions'] | undefined
    if (isQuestion) {
      try {
        parsedQuestions = claudeQuestions(input).questions
      } catch {
        this.emitter.emit({ kind: 'notice', tone: 'error', code: 'E_CLAUDE_QUESTION_SCHEMA' }, path)
        return { behavior: 'deny', message: 'Invalid question schema', toolUseID: ctx.toolUseID }
      }
    }

    const callId = typeof ctx.toolUseID === 'string' && ctx.toolUseID !== '' ? ctx.toolUseID.slice(0, 200) : undefined
    if (isQuestion && parsedQuestions) {
      this.emitter.emit({
        kind: 'app_request',
        requestId,
        type: 'claude/AskUserQuestion',
        requestKind: 'question',
        ...(callId ? { callId } : {}),
        action: clampChars(parsedQuestions[0]?.text ?? 'AskUserQuestion', 2_000),
        questions: parsedQuestions,
      }, path)
    } else {
      const hasSuggestions = Array.isArray(ctx.suggestions) && ctx.suggestions.length > 0
      const sem = classifyTool(toolName, input)
      const rawDetail = ctx.decisionReason ?? sem.target ?? (Object.keys(input).length > 0 ? boundText(JSON.stringify(input), 2_000, { mode: 'head' }).text : undefined)
      const detail = rawDetail ? clampChars(rawDetail, 2_000) : undefined
      this.emitter.emit({
        kind: 'app_request',
        requestId,
        type: 'claude.can_use_tool',
        requestKind: 'approval',
        ...(callId ? { callId } : {}),
        action: clampChars(toolName, 2_000),
        ...(detail ? { detail } : {}),
        optionsSource: 'synthesized',
        options: [
          { id: 'allow', kind: 'allow_once', name: 'Allow once' },
          ...(hasSuggestions ? [{ id: 'always', kind: 'allow_always', name: 'Always allow' }] : []),
          { id: 'deny', kind: 'deny', name: 'Deny' },
        ],
      }, path)
    }

    return new Promise<PermissionResult>((resolve) => {
      const onAbort = (): void => {
        if (!this.pending.delete(requestId)) return
        this.emitter.emit({ kind: 'app_request_cancelled', requestId }, path)
        resolve({ behavior: 'deny', message: 'Turn cancelled', interrupt: false, toolUseID: ctx.toolUseID })
      }
      if (ctx.signal.aborted) {
        onAbort()
        return
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true })
      this.pending.set(requestId, {
        toolName,
        input,
        path,
        ...(ctx.suggestions ? { suggestions: ctx.suggestions } : {}),
        resolve: (res) => {
          ctx.signal.removeEventListener('abort', onAbort)
          resolve({ ...res, toolUseID: ctx.toolUseID })
        },
      })
    })
  }

  private async pumpStream(q: ClaudeSdkQuery): Promise<void> {
    try {
      for await (const rawMsg of q) {
        if (this.dead) break
        this.onSdkMessage(rawMsg as unknown as Record<string, unknown>)
      }
      if (!this.dead) {
        this.finishDead(0, 'stream ended')
      }
    } catch (err) {
      if (!this.dead) {
        if (this.awaitingStartup && !isSdkCliMismatchError(this.attachStderrDetail(err))) {
          await this.waitForChildStderrFlush(200)
        }
        const detailedMessage = this.attachStderrDetail(err)
        this.caps.observeExit(detailedMessage, {
          binKey: this.binKey,
          configDir: this.configDir,
          hostKey: 'local',
        })
        if (this.awaitingStartup) {
          const startupErr = new Error(detailedMessage || 'Claude SDK process failed during startup')
          if (isSdkCliMismatchError(detailedMessage)) {
            this.startupMismatchError = startupErr
          }
          this.startupError ??= startupErr
          this.resolveEarlyFailure?.(startupErr)
          return
        }
        this.finishDead(1, detailedMessage)
      }
    }
  }

  private pathOfParent(parentId: string | undefined): string[] {
    if (!parentId) return []
    return [...(this.toolParents.get(parentId) ?? []), parentId]
  }

  /** Read-only subagent catalog for the inspector sidebar (agent tasks only; never includes background shells). */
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

  private resumeLateSteerTurnIfNeeded(path: readonly string[]): void {
    if (path.length > 0 || this.running || !this.awaitingLateSteerTurn) return
    this.awaitingLateSteerTurn = false
    clearTimeout(this.idleTimer)
    this.currentTurnHasActivity = false
    this.idleSettledPendingResult = false
    this.idleSettledAt = 0
    this.running = true
    this.emitter.emit({ kind: 'turn_started' })
  }

  /** Collect active subagent callIds and every ancestor along their paths so bounded eviction never breaks nested routing. */
  private protectedToolParentIds(): Set<string> {
    const keep = new Set<string>()
    for (const [childId, rec] of this.subagentCatalog) {
      if (rec.status !== 'running' && !this.activeTaskIds.has(rec.taskId)) continue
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
    if (!this.running && this.activeTaskIds.size === 0) {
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
    if (!this.running && this.activeTaskIds.size === 0) {
      this.toolParents.clear()
    }
  }

  private settleForegroundSubagents(status: 'done' | 'failed' | 'stopped'): void {
    for (const rec of this.subagentCatalog.values()) {
      if (rec.status === 'running' && !this.activeTaskIds.has(rec.taskId)) {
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

  /** Register a subagent in `subagentCatalog` and emit `session_linked` once (deduped across tool_call, parent_tool_use_id, and task_started). */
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

  private clearDeferredIdleTimer(): void {
    if (this.deferredIdleTimer !== undefined) {
      clearTimeout(this.deferredIdleTimer)
      this.deferredIdleTimer = undefined
    }
  }

  private settleTurnFromIdleState(opts?: { skipContextRefresh?: boolean; allowWhenDead?: boolean }): void {
    this.clearDeferredIdleTimer()
    if ((!opts?.allowWhenDead && this.dead) || !this.running) return
    this.compacting = false
    this.stream.reset()
    this.toolCallDescriptions.clear()
    this.streamedToolInput.clear()
    this.fgTaskIds.clear()
    const aborted = this.cancelRequested
    this.settleForegroundSubagents(aborted ? 'stopped' : 'done')
    if (this.activeTaskIds.size === 0) this.toolParents.clear()
    else this.pruneToolParents(512)
    this.steeredPending = false
    this.steeredViaCompactionNext = false
    this.sawPostCompactSteerActivity = false
    this.cancelRequested = false
    this.awaitingLateSteerTurn = false
    this.lastTurnAttachments = undefined
    this.running = false
    this.idleSettledPendingResult = !this.dead
    this.idleSettledAt = Date.now()
    this.currentTurnHasActivity = false
    this.emitter.emit({ kind: 'turn_ended', outcome: aborted ? { kind: 'aborted' } : { kind: 'completed' } })
    this.notifyIdle()
    if (!this.dead) {
      this.bumpIdle()
    }
    if (!opts?.skipContextRefresh && !this.dead) {
      void this.refreshContextUsage()
    }
  }

  private onSdkMessage(msg: Record<string, unknown>): void {
    if (!this.sawFirstFrame) {
      this.sawFirstFrame = true
      this.resolveFirstFrame?.()
    }
    const type = typeof msg['type'] === 'string' ? msg['type'] : ''
    const parentId = typeof msg['parent_tool_use_id'] === 'string' && msg['parent_tool_use_id'] ? msg['parent_tool_use_id'] : undefined
    const path = this.pathOfParent(parentId)
    if (parentId !== undefined && !this.excludedTaskIds.has(parentId) && !this.subagentCatalog.has(parentId)) {
      this.ensureSubagentCatalogEntry(parentId, path.slice(0, -1))
    }

    if (typeof msg['session_id'] === 'string' && msg['session_id'] && !this.engineId) {
      this.resolveEngineId(msg['session_id'])
    }

    if (type === 'stream_event' || type === 'assistant') {
      if (path.length === 0) this.clearDeferredIdleTimer()
      this.resumeLateSteerTurnIfNeeded(path)
      if (this.running) {
        this.currentTurnHasActivity = true
        this.idleSettledPendingResult = false
        if (path.length === 0 && !this.compacting && this.steeredViaCompactionNext) {
          this.sawPostCompactSteerActivity = true
        }
      }
      if (path.length === 0) {
        const directMsg = isRec(msg['message']) ? msg['message'] : undefined
        const streamEv = isRec(msg['event']) ? msg['event'] : undefined
        const streamMsg = streamEv && isRec(streamEv['message']) ? streamEv['message'] : undefined
        const respModel = typeof directMsg?.['model'] === 'string' && directMsg['model'].trim()
          ? directMsg['model'].trim()
          : typeof streamMsg?.['model'] === 'string' && streamMsg['model'].trim()
            ? streamMsg['model'].trim()
            : undefined
        if (respModel) this.lastRootResponseModel = respModel
      }
      for (const body of this.stream.project(msg, path)) {
        if (body.kind === 'tool_call_started' && typeof body.callId === 'string') {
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
            // Only attempt a parse when the delta can complete an object: checking the tail first avoids
            // trimming the whole growing buffer on every delta (O(n²) for large tool inputs).
            const tail = body.delta.trimEnd()
            const trimmed = tail === '' || tail.endsWith('}') ? nextBuf.trim() : ''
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
          this.streamedToolInput.delete(body.callId)
          const subRec = this.subagentCatalog.get(body.callId)
          if (subRec && subRec.status === 'running' && !this.activeTaskIds.has(subRec.taskId)) {
            subRec.status = body.result === 'failed' ? 'failed' : 'done'
          }
          if (!subRec || (subRec.status !== 'running' && !this.activeTaskIds.has(subRec.taskId))) {
            this.toolParents.delete(body.callId)
          }
        }
        this.emitter.emit(body, path)
      }
      return
    }

    if (type === 'user') {
      const message = msg['message'] as { content?: unknown } | undefined
      const rawContent = message?.content
      const content = Array.isArray(rawContent) ? rawContent : []
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== 'object') continue
        const block = rawBlock as Record<string, unknown>
        if (block['type'] !== 'tool_result' || typeof block['tool_use_id'] !== 'string') continue
        if (this.running) {
          this.currentTurnHasActivity = true
          this.idleSettledPendingResult = false
        }
        const callId = block['tool_use_id']
        this.streamedToolInput.delete(callId)
        const subRec = this.subagentCatalog.get(callId)
        if (subRec && subRec.status === 'running' && !this.activeTaskIds.has(subRec.taskId)) {
          subRec.status = block['is_error'] === true ? 'failed' : 'done'
        }
        if (!subRec || (subRec.status !== 'running' && !this.activeTaskIds.has(subRec.taskId))) {
          this.toolParents.delete(callId)
        }
        const rawOut = extractToolResultText(block['content'])
        const bounded = rawOut !== undefined ? boundText(rawOut, DEFAULT_TOOL_OUTPUT_MAX_BYTES) : undefined
        this.emitter.emit({
          kind: 'tool_call_ended',
          callId,
          result: block['is_error'] === true ? 'failed' : 'ok',
          ...(bounded !== undefined ? { content: [{ type: 'text', text: bounded.text }] } : {}),
        }, path)
      }
      return
    }

    if (type === 'system') {
      const sub = typeof msg['subtype'] === 'string' ? msg['subtype'] : ''
      if (sub === 'init') {
        if (typeof msg['session_id'] === 'string' && msg['session_id']) this.resolveEngineId(msg['session_id'])
        if (typeof msg['model'] === 'string' && msg['model']) {
          if (this.initModel !== undefined && this.initModel !== msg['model']) {
            resetClaudePermissionLadderOnModelChange(this.permissionLadder)
          }
          this.initModel = msg['model']
          this.currentModelId = msg['model']
          this.emitter.emit({ kind: 'model', model: msg['model'] })
        }
        if (typeof msg['claude_code_version'] === 'string' && msg['claude_code_version'].trim()) {
          const parsedVer = parseClaudeCliVersion(msg['claude_code_version'])
          if (parsedVer) {
            this.observedCliVersion = parsedVer
            if (this.binKey) this.caps.recordObservedVersion(this.binKey, parsedVer)
            this.deps.onVersionObserved?.(parsedVer, this.binKey)
          }
        }
        if (this.deferredEffort !== undefined) {
          const deferred = this.deferredEffort
          this.deferredEffort = undefined
          if (this.caps.checkFeatureSync('applyFlagSettings', this.binKey, this.configDir) !== 'unsupported') {
            void this.setEffort(deferred).catch(() => undefined)
          } else {
            this.emitter.emit({
              kind: 'notice',
              tone: 'warn',
              code: 'E_EFFORT_UNSUPPORTED',
              text: `Claude Code CLI does not support reasoning effort "${deferred}"; using default effort.`,
              details: { effort: deferred },
            })
            this.deps.diagnostics?.record(
              'claude_effort_unsupported',
              'warn',
              `Deferred effort "${deferred}" skipped (apply_flag_settings unsupported)`,
              { effort: deferred },
            )
          }
        }
        const hasSlash = Array.isArray(msg['slash_commands'])
        const hasSkills = Array.isArray(msg['skills'])
        if (hasSlash) {
          this.initSlashCommands = (msg['slash_commands'] as unknown[]).filter((x): x is string => typeof x === 'string')
        }
        if (hasSkills) {
          this.initSkills = (msg['skills'] as unknown[]).filter((x): x is string => typeof x === 'string')
        }
        if (hasSlash || hasSkills) {
          this.rebuildCommands(true)
        }
        if (Array.isArray(msg['tools'])) {
          this.initTools = (msg['tools'] as unknown[]).filter((x): x is string => typeof x === 'string')
          this.deps.onToolsUpdated?.(this.initTools)
        }
        if (Array.isArray(msg['mcp_servers'])) {
          this.initMcpServers = (msg['mcp_servers'] as unknown[])
            .filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object')
            .map((s) => ({
              name: String(s['name'] ?? ''),
              status: String(s['status'] ?? 'unknown'),
              ...(typeof s['error'] === 'string' && s['error'] ? { error: s['error'] } : {}),
            }))
            .filter((s) => s.name !== '')
        }
        if (!this.botRuntime && typeof msg['permissionMode'] === 'string' && msg['permissionMode'] !== '') {
          this.handleReportedStartupPermissionMode(msg['permissionMode'])
        }
      } else if (sub === 'commands_changed') {
        if (Array.isArray(msg['commands'])) {
          const parsedCmds = parseClaudeCommandsChanged(msg['commands'])
          this.sdkCommands = parsedCmds.sdkCommands
          this.initSlashCommands = parsedCmds.slashNames
          this.initSkills = reconcileClaudeInitSkills(this.initSkills, parsedCmds, msg['skills'])
          this.rebuildCommands(true, true)
        }
      } else if (sub === 'session_state_changed') {
        const stateVal = typeof msg['state'] === 'string' ? msg['state'].trim().toLowerCase() : ''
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
          if (this.steeredPending && !(this.steeredViaCompactionNext && this.sawPostCompactSteerActivity)) return
          // Defer idle fallback briefly so an immediately following `result` frame (especially `is_error: true`)
          // remains the authoritative turn ender; if no `result` arrives, the timer settles cleanly.
          if (this.deferredIdleTimer === undefined) {
            this.deferredIdleTimer = setTimeout(() => {
              this.settleTurnFromIdleState()
            }, 200)
            this.deferredIdleTimer.unref?.()
          }
        }
      } else if (sub === 'status') {
        if (msg['status'] === 'requesting') {
          if (path.length === 0) this.clearDeferredIdleTimer()
          this.resumeLateSteerTurnIfNeeded(path)
          if (path.length === 0 && this.running) {
            this.currentTurnHasActivity = true
            this.idleSettledPendingResult = false
          }
        }
        if (msg['status'] === 'compacting') {
          this.compacting = true
          this.emitter.emit({ kind: 'compaction_started' })
        } else if ('status' in msg) {
          this.compacting = false
        }
        if (!this.botRuntime && typeof msg['permissionMode'] === 'string' && msg['permissionMode'] !== '') {
          const perm = msg['permissionMode']
          const nextPlan = perm === 'plan'
          if (!nextPlan) this.lastNonPlanModeId = perm as ClaudePermissionMode
          if (perm !== this.modeId || nextPlan !== this.planMode) {
            this.modeId = perm
            this.planMode = nextPlan
            const tier = nextPlan ? undefined : tierForNativeMode('claude', perm)
            if (tier !== undefined) this.mode = tier
            this.emitter.emit({ kind: 'mode_changed', planMode: nextPlan, modeId: perm, ...(tier !== undefined ? { permissionMode: tier } : {}) })
          }
        }
      } else if (sub === 'local_command_output') {
        if (typeof msg['content'] === 'string' && msg['content'] !== '') {
          if (this.running) this.emitter.emit({ kind: 'text_delta', text: msg['content'] })
          else this.emitter.emit({ kind: 'notice', tone: 'info', text: msg['content'].slice(0, 2_000) })
        }
      } else if (sub === 'compact_boundary') {
        this.compacting = false
        if (this.steeredViaCompactionNext) {
          // Keep `steeredPending = true` across `compact_boundary` so when the pre-compaction turn's
          // `result` arrives, `awaitingLateSteerTurn` arms cleanly for the steered follow-up turn.
          this.sawPostCompactSteerActivity = false
        }
        this.emitter.emit({ kind: 'compaction_ended', outcome: 'completed' })
      } else if (sub === 'task_started' && typeof msg['task_id'] === 'string') {
        const taskId = msg['task_id']
        const classified = classifyClaudeTaskFrame(msg)
        if (classified.suppressed) {
          this.excludedTaskIds.add(taskId)
          return
        }
        const toolUseId = typeof msg['tool_use_id'] === 'string' && msg['tool_use_id'] !== '' ? msg['tool_use_id'] : undefined
        const fallbackDesc = toolUseId ? this.toolCallDescriptions.get(toolUseId) : undefined
        const description = (typeof msg['description'] === 'string' && msg['description'].trim() !== '' ? clampChars(msg['description'].trim(), 2_000) : undefined) ?? fallbackDesc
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
          msg['background'] === true
          || msg['is_backgrounded'] === true
          || classified.nativeType === 'monitor'
          || classified.taskType === 'workflow'
        if (isBg) {
          this.fgTaskIds.delete(taskId)
          this.activeTaskIds.add(taskId)
        } else {
          this.fgTaskIds.add(taskId)
        }
        const persistent = msg['persistent'] === true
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
      } else if (sub === 'task_progress' && typeof msg['task_id'] === 'string') {
        const taskId = msg['task_id']
        if (this.excludedTaskIds.has(taskId)) return
        const description = typeof msg['description'] === 'string' && msg['description'].trim() !== '' ? clampChars(msg['description'].trim(), 2_000) : undefined
        this.emitter.emit({
          kind: 'task_updated',
          taskId,
          status: 'running',
          ...(description !== undefined ? { description } : {}),
        }, path)
      } else if (sub === 'task_updated' && typeof msg['task_id'] === 'string') {
        const taskId = msg['task_id']
        if (this.excludedTaskIds.has(taskId)) return
        const patch = isRec(msg['patch']) ? msg['patch'] : msg
        const rawStatus = typeof patch['status'] === 'string' ? patch['status'].toLowerCase() : undefined
        const isBg = patch['is_backgrounded'] === true || patch['background'] === true
        const description = typeof patch['description'] === 'string' && patch['description'].trim() !== '' ? clampChars(patch['description'].trim(), 2_000) : undefined
        if (rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'stopped' || rawStatus === 'killed' || rawStatus === 'cancelled' || rawStatus === 'canceled' || rawStatus === 'done' || rawStatus === 'error') {
          this.activeTaskIds.delete(taskId)
          this.fgTaskIds.delete(taskId)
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
            this.fgTaskIds.delete(taskId)
            this.activeTaskIds.add(taskId)
          }
          this.emitter.emit({
            kind: 'task_updated',
            taskId,
            ...(rawStatus === 'running' || rawStatus === 'pending' || rawStatus === 'paused' ? { status: rawStatus } : {}),
            ...(isBg ? { background: true, stoppable: true } : {}),
            ...(description !== undefined ? { description } : {}),
          }, path)
        }
      } else if (sub === 'background_tasks_changed') {
        const rawList = Array.isArray(msg['tasks']) ? msg['tasks'] : []
        const seenLive = new Set<string>()
        for (const item of rawList) {
          if (!isRec(item)) continue
          const taskId = typeof item['task_id'] === 'string' ? item['task_id'] : typeof item['id'] === 'string' ? item['id'] : undefined
          if (!taskId || this.excludedTaskIds.has(taskId)) continue
          const rawStatus = typeof item['status'] === 'string' ? item['status'].toLowerCase() : 'running'
          if (rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'stopped' || rawStatus === 'killed' || rawStatus === 'cancelled' || rawStatus === 'canceled') {
            if (this.activeTaskIds.delete(taskId)) {
              const finalStatus = rawStatus === 'completed' ? 'completed' : rawStatus === 'failed' ? 'failed' : 'stopped'
              this.settleSubagentTask(taskId, finalStatus === 'completed' ? 'done' : finalStatus)
              this.emitter.emit({ kind: 'task_ended', taskId, status: finalStatus }, path)
            }
            continue
          }
          seenLive.add(taskId)
          if (!this.activeTaskIds.has(taskId)) {
            this.fgTaskIds.delete(taskId)
            this.activeTaskIds.add(taskId)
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
        // Any previously active background task absent from the authoritative live roster has finished.
        for (const prevId of [...this.activeTaskIds]) {
          if (!seenLive.has(prevId)) {
            this.activeTaskIds.delete(prevId)
            this.settleSubagentTask(prevId, 'done')
            this.emitter.emit({ kind: 'task_ended', taskId: prevId, status: 'completed' }, path)
          }
        }
      } else if (sub === 'task_notification' && typeof msg['task_id'] === 'string') {
        const taskId = msg['task_id']
        if (this.excludedTaskIds.has(taskId)) {
          const rawSt = typeof msg['status'] === 'string' ? msg['status'].toLowerCase() : ''
          if (rawSt !== 'running' && rawSt !== 'in_progress' && rawSt !== 'event' && rawSt !== 'update') {
            this.excludedTaskIds.delete(taskId)
          }
          return
        }
        const rawSt = typeof msg['status'] === 'string' ? msg['status'].toLowerCase() : ''
        if (rawSt === 'running' || rawSt === 'in_progress' || rawSt === 'event' || rawSt === 'update') {
          this.emitter.emit({
            kind: 'task_updated',
            taskId,
            status: 'running',
            ...(typeof msg['summary'] === 'string' && msg['summary'].trim() !== '' ? { description: clampChars(msg['summary'].trim(), 2_000) } : {}),
          }, path)
          return
        }
        this.activeTaskIds.delete(taskId)
        this.fgTaskIds.delete(taskId)
        const finalStatus = rawSt === 'completed' || rawSt === 'done' ? 'completed' : rawSt === 'stopped' || rawSt === 'killed' || rawSt === 'cancelled' || rawSt === 'canceled' ? 'stopped' : 'failed'
        this.settleSubagentTask(taskId, finalStatus === 'completed' ? 'done' : finalStatus)
        this.emitter.emit({
          kind: 'task_ended',
          taskId,
          status: finalStatus,
          ...(typeof msg['summary'] === 'string' ? { summary: msg['summary'] } : {}),
        }, path)
      }
      return
    }

    if (type === 'result') {
      this.clearDeferredIdleTimer()
      const sub = typeof msg['subtype'] === 'string' ? msg['subtype'] : ''
      const isErrFrame = msg['is_error'] === true || (sub !== '' && sub !== 'success')
      if (this.running && this.idleSettledPendingResult && !this.currentTurnHasActivity) {
        // Delayed Turn 1 result arriving after Turn 1 settled via `session_state_changed: 'idle'`.
        // Only swallow a non-error frame within 2s before Turn 2 emits activity; error results or
        // frames arriving after 2s belong to Turn 2 and fall through to normal active-turn settlement.
        this.idleSettledPendingResult = false
        if (!isErrFrame && Date.now() - this.idleSettledAt <= 2_000) {
          return
        }
      }
      this.compacting = false
      this.stream.reset()
      this.toolCallDescriptions.clear()
      this.streamedToolInput.clear()
      this.fgTaskIds.clear()
      this.emitResultUsage(msg)
      if (!this.running) {
        const wasIdleSettled = this.idleSettledPendingResult
        this.idleSettledPendingResult = false
        if (wasIdleSettled && isErrFrame) {
          const lateErrText = clampChars(
            extractResultError(msg) || sub || 'Claude turn failed',
            2_000,
          )
          this.emitter.emit({
            kind: 'notice',
            tone: 'error',
            code: 'E_CLAUDE_LATE_TURN_ERROR',
            text: lateErrText,
          })
          this.deps.diagnostics?.record('claude_late_turn_error', 'error', `Late error result arrived after idle settlement: ${lateErrText.slice(0, 200)}`)
        }
        return
      }
      const isErr = isErrFrame
      const isSuccess = !isErr && (sub === 'success' || sub === '')
      const errText = extractResultError(msg)
      const terminalReason = typeof msg['terminal_reason'] === 'string' ? msg['terminal_reason'] : ''
      const aborted = /^aborted(?:_|$)/i.test(terminalReason)
        || (sub === 'error_during_execution' && /interrupt|abort|cancel/i.test(errText))
      const hasExplicitStopReason = Object.prototype.hasOwnProperty.call(msg, 'stop_reason')
      const stopReason = hasExplicitStopReason ? msg['stop_reason'] : undefined
      const isPreemptedSteerResult = this.steeredPending
        && !this.cancelRequested
        && (
          (isSuccess && hasExplicitStopReason && (stopReason === null || stopReason === 'tool_use'))
          || aborted
        )
      if (isPreemptedSteerResult) {
        this.pruneToolParents(512)
        // Real Claude Code 2.1.x terminates the preempted turn with an intermediate `result`
        // (`stop_reason: null` during text streaming or `stop_reason: 'tool_use'` after a tool)
        // and immediately executes the coalesced steered message(s). Keep `running = true`
        // and suppress premature `turn_ended` until the steered continuation finishes.
        this.steeredPending = false
        this.steeredViaCompactionNext = false
        this.sawPostCompactSteerActivity = false
        return
      }
      this.settleForegroundSubagents(!isErr ? 'done' : aborted ? 'stopped' : 'failed')
      if (this.activeTaskIds.size === 0) {
        this.toolParents.clear()
      } else {
        this.pruneToolParents(512)
      }
      const hadSteeredPending = this.steeredPending
      this.steeredPending = false
      this.steeredViaCompactionNext = false
      this.sawPostCompactSteerActivity = false
      this.cancelRequested = false
      this.awaitingLateSteerTurn = hadSteeredPending && isSuccess && !aborted
      const mediaErr = (!isSuccess && !aborted)
        ? classifyUpstreamMediaError(errText, { executor: 'Claude', attachments: this.lastTurnAttachments })
        : undefined
      this.lastTurnAttachments = undefined
      const outcome = isSuccess
        ? { kind: 'completed' as const }
        : aborted
          ? { kind: 'aborted' as const }
          : mediaErr
            ? { kind: 'failed' as const, failure: 'invalid_request' as const, reason: formatAttachmentMediaError(mediaErr) }
            : { kind: 'failed' as const, failure: classifyFailure(errText), reason: clampChars(errText || sub || 'Claude turn failed', 8_000) }
      this.idleSettledPendingResult = false
      this.currentTurnHasActivity = false
      this.running = false
      this.emitter.emit({ kind: 'turn_ended', outcome })
      this.notifyIdle()
      this.bumpIdle()
      // Best-effort refresh of real context usage window after turn settles
      void this.refreshContextUsage()
    }
  }

  private emitResultUsage(msg: Record<string, unknown>): void {
    const usage = msg['usage'] as Record<string, unknown> | undefined
    const modelUsage = msg['modelUsage'] as Record<string, unknown> | undefined
    const selectedWin = selectMainThreadContextWindow(modelUsage, {
      initModel: this.initModel,
      responseModel: this.lastRootResponseModel,
    })
    if (selectedWin !== undefined) {
      this.contextWindow = selectedWin
    }
    if (!usage) return
    const input = num(usage['input_tokens']) ?? 0
    const output = num(usage['output_tokens']) ?? 0
    const cacheRead = num(usage['cache_read_input_tokens']) ?? 0
    const cacheCreate = num(usage['cache_creation_input_tokens']) ?? 0
    const totalContext = input + cacheRead + cacheCreate
    const win = this.contextWindow ?? null
    const pct = win && win > 0 ? Math.round((totalContext / win) * 1000) / 10 : null
    this.emitter.emit({
      kind: 'usage',
      usage: {
        context: { tokens: totalContext > 0 ? totalContext : null, contextWindow: win, percent: pct },
        tokens: {
          input: totalContext,
          output,
          ...(cacheRead > 0 ? { cacheRead } : {}),
          ...(cacheCreate > 0 ? { cacheWrite: cacheCreate } : {}),
        },
      },
    })
  }

  private async refreshContextUsage(): Promise<void> {
    if (!this.queryHandle || this.dead || this.contextUsageUnsupported) return
    const fn = (this.queryHandle as unknown as { getContextUsage?: (opts?: { detail?: 'summary' | 'full' }) => Promise<Record<string, unknown>> }).getContextUsage
    if (typeof fn !== 'function') return
    const summarySupported = !this.contextUsageSummaryUnsupported && (
      (this.observedCliVersion !== undefined
        && hasReachedCliVersion(this.observedCliVersion, CLAUDE_CLI_FEATURE_FLOORS.contextUsageSummary))
      || this.caps.checkFeatureSync('contextUsageSummary', this.binKey, this.configDir, 'local') === 'supported'
    )
    const invoke = (withSummary: boolean): Promise<Record<string, unknown>> =>
      withControlTimeout(
        withSummary ? fn.call(this.queryHandle, { detail: 'summary' }) : fn.call(this.queryHandle),
        'get_context_usage',
        10_000,
      )
    let res: Record<string, unknown> | undefined
    try {
      res = await invoke(summarySupported)
    } catch (err) {
      if (isTransientControlError(err)) return
      if (summarySupported) {
        // Fall back ONCE to bare `getContextUsage()` before latching `contextUsageUnsupported = true`.
        this.contextUsageSummaryUnsupported = true
        try {
          res = await invoke(false)
        } catch (bareErr) {
          if (!isTransientControlError(bareErr)) {
            this.contextUsageUnsupported = true
          }
          return
        }
      } else {
        this.contextUsageUnsupported = true
        return
      }
    }
    if (this.dead) return
    const total = num(res?.['totalTokens'])
    const max = positiveNum(res?.['rawMaxTokens']) ?? positiveNum(res?.['maxTokens'])
    const pct = num(res?.['percentage'])
    if (max !== undefined && max > 0) this.contextWindow = Math.round(max)
    if (total !== undefined && max !== undefined && max > 0) {
      const roundedMax = Math.round(max)
      this.emitter.emit({
        kind: 'usage',
        usage: {
          context: { tokens: Math.round(total), contextWindow: roundedMax, percent: pct ?? Math.round((total / roundedMax) * 1000) / 10 },
        },
      })
    }
  }

  async prompt(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<void> {
    if (this.dead) throw new Error('Claude SDK session is closed')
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
        this.bumpIdle()
        return
      }
      await this.setPlanMode(true)
      this.steeredPending = false
      this.steeredViaCompactionNext = false
      this.awaitingLateSteerTurn = false
      this.cancelRequested = false
      this.currentTurnHasActivity = false
      this.running = true
      this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
      this.emitter.emit({ kind: 'turn_started' })
      this.inbox.push(buildClaudeUserContent(arg, attachments, { includeAttachmentId: this.botRuntime !== undefined }), { ...(this.engineId ? { sessionId: this.engineId } : {}) })
      return
    }
    this.steeredPending = false
    this.steeredViaCompactionNext = false
    this.awaitingLateSteerTurn = false
    this.cancelRequested = false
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
      this.notifyIdle()
      this.bumpIdle()
      return
    }
    this.lastTurnAttachments = attachments
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
    this.emitter.emit({ kind: 'turn_started' })
    this.inbox.push(buildClaudeUserContent(text, attachments, { includeAttachmentId: this.botRuntime !== undefined }), { ...(this.engineId ? { sessionId: this.engineId } : {}) })
  }

  async steer(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<boolean> {
    if (!this.running || this.dead) return false
    if (/^\/compact(?:\s|$)/i.test(text.trim())) return false
    this.clearDeferredIdleTimer()
    this.steeredPending = true
    this.cancelRequested = false
    const wireAtts = stripLocalAttachments(attachments)
    const canUseNext = this.compacting && (
      (this.observedCliVersion !== undefined && hasReachedCliVersion(this.observedCliVersion, CLAUDE_CLI_FEATURE_FLOORS.compactionSteerNext))
      || this.caps.checkFeatureSync('compactionSteerNext', this.binKey, this.configDir) === 'supported'
    )
    const priority: 'now' | 'next' = canUseNext ? 'next' : 'now'
    this.steeredViaCompactionNext = priority === 'next'
    this.sawPostCompactSteerActivity = false
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
    this.inbox.push(buildClaudeUserContent(text, attachments, { includeAttachmentId: this.botRuntime !== undefined }), { priority, ...(this.engineId ? { sessionId: this.engineId } : {}) })
    return true
  }

  async cancel(): Promise<void> {
    const hadDeferredIdle = this.deferredIdleTimer !== undefined
    this.clearDeferredIdleTimer()
    this.cancelRequested = true
    this.steeredPending = false
    this.steeredViaCompactionNext = false
    this.sawPostCompactSteerActivity = false
    this.awaitingLateSteerTurn = false
    // Immediately unblock any pending `canUseTool` permission/question prompts before interrupting, so the CLI
    // does not stall waiting for a permission response before honoring the interrupt control request.
    if (this.pending.size > 0) {
      for (const [reqId, p] of [...this.pending]) {
        this.pending.delete(reqId)
        this.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId }, p.path)
        p.resolve({ behavior: 'deny', message: 'Turn cancelled by user.', interrupt: true })
      }
    }
    if (hadDeferredIdle && this.running && !this.dead) {
      // CLI already reported `session_state_changed: 'idle'`; settle immediately as aborted
      // instead of waiting on an `interrupt` RPC that will never finish.
      this.settleTurnFromIdleState()
      return
    }
    if (!this.queryHandle || this.dead) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.queryHandle.interrupt(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 5_000)
          timer.unref?.()
        }),
      ])
    } catch { /* ignore */ } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async stopTask(taskId: string): Promise<boolean> {
    if (!this.queryHandle || this.dead) return false
    const fn = (this.queryHandle as unknown as { stopTask?: (id: string) => Promise<void> }).stopTask
    if (typeof fn !== 'function') return false
    try {
      await fn.call(this.queryHandle, taskId)
      if (this.activeTaskIds.delete(taskId) || this.fgTaskIds.delete(taskId)) {
        this.settleSubagentTask(taskId, 'stopped')
        this.emitter.emit({ kind: 'task_ended', taskId, status: 'stopped' })
      } else {
        this.settleSubagentTask(taskId, 'stopped')
      }
      return true
    } catch {
      return false
    }
  }

  async answer(requestId: string, input: AnswerInput): Promise<boolean> {
    const entry = this.pending.get(requestId)
    if (!entry) return false
    const allow = input.answers !== undefined ||
      (input.optionId !== undefined
        ? input.optionId === 'allow' || input.optionId === 'always'
        : input.decision === 'allow_once' || input.decision === 'allow_always')
    if (allow) {
      let updatedInput: Record<string, unknown> = entry.input
      if (entry.toolName === 'AskUserQuestion') {
        // Validate BEFORE deleting from `this.pending` so an invalid answer rejects cleanly
        // (`E_CLAUDE_INVALID_ANSWER`) and leaves the pending question intact for retry.
        updatedInput = claudeQuestionInput(entry.input, input.answers)
      }
      this.pending.delete(requestId)
      const always = input.decision === 'allow_always' || input.optionId === 'always'
      entry.resolve({
        behavior: 'allow',
        updatedInput,
        ...(always && entry.suggestions ? { updatedPermissions: entry.suggestions } : {}),
        decisionClassification: always ? 'user_permanent' : 'user_temporary',
      })
    } else {
      this.pending.delete(requestId)
      const reason = input.message?.trim()
      const isQuestion = entry.toolName === 'AskUserQuestion'
      entry.resolve({
        behavior: 'deny',
        message: isQuestion
          ? (reason ? `User declined to answer the question: ${reason}` : 'User declined to answer the question')
          : (reason ? `User denied tool call: ${reason}` : 'User denied tool call'),
        decisionClassification: 'user_reject',
      })
    }
    return true
  }

  /** Live model switching without restarting the underlying Claude CLI process. Never emits optimistically on rejection. */
  async setModel(model: string | null | undefined): Promise<boolean> {
    if (!this.queryHandle || this.dead) return false
    const fn = this.queryHandle.setModel
    if (typeof fn !== 'function') return false
    const target = model && model !== 'default' ? model : undefined
    try {
      await withControlTimeout(fn.call(this.queryHandle, target), 'set_model', 10_000)
    } catch (err) {
      if (!isTransientControlError(err)) {
        const reason = err instanceof Error ? err.message : String(err)
        this.emitter.emit({
          kind: 'notice',
          tone: 'warn',
          code: 'E_CLAUDE_CONTROL_REJECTED',
          text: `Claude Code refused model switch to "${model ?? 'default'}": ${reason.slice(0, 300)}`,
        })
      }
      return false
    }
    this.currentModelId = model ?? undefined
    resetClaudePermissionLadderOnModelChange(this.permissionLadder)
    if (model) this.emitter.emit({ kind: 'model', model })
    return true
  }

  private handleReportedStartupPermissionMode(perm: string): void {
    const hadStartupBypass = this.startupRequestedBypass
    this.startupRequestedBypass = false
    const nextPlan = perm === 'plan'
    if (!nextPlan) this.lastNonPlanModeId = perm as ClaudePermissionMode
    if (perm !== this.modeId || nextPlan !== this.planMode) {
      this.modeId = perm
      this.planMode = nextPlan
      const tier = nextPlan ? undefined : tierForNativeMode('claude', perm)
      if (tier !== undefined) this.mode = tier
      this.emitter.emit({
        kind: 'mode_changed',
        planMode: nextPlan,
        modeId: perm,
        ...(tier !== undefined ? { permissionMode: tier } : {}),
      })
    }
    // Orca EG/Ntd parity: if enterprise settings silently downgraded startup bypassPermissions
    // (reported either via initializationResult().current_permission_mode or system/init),
    // latch bypassDisabled and silently probe auto -> default without racing user mode switches.
    if (hadStartupBypass && !nextPlan && perm !== 'bypassPermissions') {
      this.permissionLadder.bypassDisabled = true
      if (perm === 'default') {
        void this.applySdkPermissionMode('auto', { allowLadder: true, silent: true }).catch(() => undefined)
      }
    }
  }

  private async applySdkPermissionMode(
    target: ClaudePermissionMode,
    opts?: { allowLadder?: boolean; silent?: boolean },
  ): Promise<boolean> {
    if (!this.queryHandle || this.dead) return false
    const fn = this.queryHandle.setPermissionMode
    if (typeof fn !== 'function') return false
    const seq = ++this.permissionModeSeq
    const prevMode = this.mode
    const prevPlan = this.planMode
    const prevModeId = this.modeId
    const prevLastNonPlan = this.lastNonPlanModeId

    const commitMode = (accepted: ClaudePermissionMode): void => {
      if (seq !== this.permissionModeSeq) return
      this.planMode = accepted === 'plan'
      this.modeId = accepted
      if (!this.planMode) this.lastNonPlanModeId = accepted
      const tier = this.planMode ? undefined : tierForNativeMode('claude', accepted)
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
        try {
          await withControlTimeout(fn.call(this.queryHandle!, mode as ClaudePermissionMode), 'set_permission_mode', 10_000)
          return { ok: true }
        } catch (err) {
          const errorCode = extractControlErrorCode(err)
          return {
            ok: false,
            transient: isTransientControlError(err),
            error: err instanceof Error ? err.message : String(err),
            ...(errorCode ? { errorCode } : {}),
          }
        }
      },
    })

    if (seq !== this.permissionModeSeq) {
      return false
    }

    if (outcome.ok) {
      commitMode(outcome.mode as ClaudePermissionMode)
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

    this.mode = prevMode
    this.planMode = prevPlan
    this.modeId = prevModeId
    this.lastNonPlanModeId = prevLastNonPlan
    if (outcome.transient || opts?.silent) {
      return false
    }

    const tier = prevPlan ? undefined : tierForNativeMode('claude', prevModeId)
    this.emitter.emit({
      kind: 'notice',
      tone: 'warn',
      code: 'E_CLAUDE_MODE_REJECTED',
      text: `Claude Code refused permission mode "${target}": ${outcome.error.slice(0, 300)}. Still running ${prevModeId}.`,
    })
    this.emitter.emit({
      kind: 'mode_changed',
      planMode: prevPlan,
      modeId: prevModeId,
      ...(tier !== undefined ? { permissionMode: tier } : {}),
    })
    return false
  }

  /** Live permission tier switching without restarting the process. */
  async setPermissionTier(tier: PermissionTier): Promise<boolean> {
    if (this.botRuntime) {
      if (isBotRuntimeReadOnlyLocked(this.botRuntime) && tier !== 'read') {
        throw new Error('E_FORBIDDEN: cannot escalate permissions on a read-only locked Bot session')
      }
      // Keep wire permissionMode at 'default' so canUseTool always inspects sensitive host paths & personal MCPs.
      this.mode = tier
      this.planMode = tier === 'read'
      const target = tier === 'read' ? 'plan' : mapPermissionTierToClaudeMode(tier)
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
    // Switching an explicit read-only session to write/full exits plan mode; an already-writable session that was
    // toggled into plan mode keeps plan mode until explicitly left.
    if (this.planMode && prevMode !== 'read') {
      this.mode = tier
      this.lastNonPlanModeId = mapPermissionTierToClaudeMode(tier)
      return true
    }
    const target = mapPermissionTierToClaudeMode(tier)
    return this.applySdkPermissionMode(target, { allowLadder: true })
  }

  /** Live MCP server & tool introspection via SDK `queryHandle.mcpServerStatus()` + `system/init` tools. */
  async inspectCapabilities(): Promise<LiveCapabilitySnapshot> {
    if (this.dead) {
      return {
        liveVerified: true,
        sessionDead: true,
        isolated: Boolean(this.botRuntime),
        mountedTools: [],
        mountedMemoryTools: [],
        mcpServerStatuses: [{ name: 'anywhere', status: 'disconnected', error: 'claude sdk session closed', toolCount: 0 }],
      }
    }
    const mountedTools: string[] = []
    const mountedMemoryTools: string[] = []
    const mcpServerStatuses: Array<{ name: string; status: string; error?: string; toolCount?: number }> = []
    const seenServers = new Set<string>()
    const q = this.queryHandle as unknown as { mcpServerStatus?: () => Promise<Array<Record<string, unknown>>> } | undefined
    if (q && typeof q.mcpServerStatus === 'function') {
      const deadline = Date.now() + 12_000
      let list: Array<Record<string, unknown>> = []
      let emptyAttempts = 0
      const isPendingMcp = (raw: unknown): boolean => {
        const st = String(raw ?? '').trim().toLowerCase()
        return st === 'pending' || st === 'connecting' || st === 'starting' || st === 'initializing'
      }
      while (!this.dead && Date.now() < deadline) {
        let errored = false
        list = await q.mcpServerStatus().catch(() => {
          errored = true
          return [] as Array<Record<string, unknown>>
        })
        if (errored) break
        const anyPending = list.some((s) => isPendingMcp(s['status']))
        if (list.length > 0 && !anyPending) break
        // Avoid spinning the full 12s deadline when no MCP servers exist. For isolated Bot sessions, never
        // bail early on empty `mcpServerStatus()` unless initTools/initMcpServers already confirm both
        // mandatory servers (`anywhere` and `anywhere-memory`) so cold-start registration never trips the circuit breaker.
        if (!anyPending && list.length === 0) {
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
        await new Promise((r) => setTimeout(r, 150))
      }
      for (const srv of list) {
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
    }
    // `McpServerStatus.tools` is optional in the Claude Agent SDK: independently backfill from `system/init`
    // tools whenever `anywhere` or `anywhere-memory` connected without enumerating its tool array.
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
          mcpServerStatuses.push({ name: reqName, status: 'missing', error: `required MCP server "${reqName}" not mounted in Claude SDK session`, toolCount: 0 })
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

  /** Live plan mode toggle without dropping the session or write lease. */
  async setPlanMode(enabled: boolean): Promise<boolean> {
    if (this.botRuntime) {
      if (!enabled && isBotRuntimeReadOnlyLocked(this.botRuntime)) {
        throw new Error('E_FORBIDDEN: cannot exit read-only plan mode on a read-only locked Bot session')
      }
      // Keep wire permissionMode at 'default' so canUseTool always inspects sensitive host paths & personal MCPs.
      this.planMode = enabled
      const target: ClaudePermissionMode = enabled ? 'plan' : (this.lastNonPlanModeId || mapPermissionTierToClaudeMode(this.mode))
      this.modeId = target
      const tier = enabled ? undefined : tierForNativeMode('claude', target)
      if (tier !== undefined) this.mode = tier
      this.emitter.emit({ kind: 'mode_changed', planMode: enabled, modeId: target, ...(enabled ? {} : { permissionMode: this.mode }) })
      return true
    }
    const target: ClaudePermissionMode = enabled ? 'plan' : this.lastNonPlanModeId
    return this.applySdkPermissionMode(target, { allowLadder: !enabled })
  }

  /** Live Claude permissionMode switch by mode id (`plan`, `acceptEdits`, `default`, `bypassPermissions`, ...). */
  async setModeId(modeId: string | null): Promise<boolean> {
    if (this.botRuntime) {
      if (modeId === 'plan') return this.setPlanMode(true)
      if (modeId === null) return this.setPlanMode(false)
      if (isBotRuntimeReadOnlyLocked(this.botRuntime)) {
        throw new Error('E_FORBIDDEN: cannot escalate permissions on a read-only locked Bot session')
      }
      if (!isNativePermissionMode('claude', modeId) && modeId !== 'dontAsk' && modeId !== 'auto') {
        this.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_CLAUDE_MODE_UNKNOWN', text: `Claude Code has no permission mode "${modeId}"; keeping ${this.modeId}.` })
        return false
      }
      this.planMode = false
      this.modeId = modeId
      this.lastNonPlanModeId = modeId as ClaudePermissionMode
      const tier = tierForNativeMode('claude', modeId) ?? (modeId === 'auto' || modeId === 'dontAsk' ? 'write' : this.mode)
      this.mode = tier
      this.emitter.emit({ kind: 'mode_changed', planMode: false, modeId, permissionMode: tier })
      return true
    }
    if (modeId === 'plan') return this.setPlanMode(true)
    if (modeId === null) return this.setPlanMode(false)
    if (!isNativePermissionMode('claude', modeId) && modeId !== 'dontAsk' && modeId !== 'auto') {
      this.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_CLAUDE_MODE_UNKNOWN', text: `Claude Code has no permission mode "${modeId}"; keeping ${this.modeId}.` })
      return false
    }
    return this.applySdkPermissionMode(modeId as ClaudePermissionMode, { allowLadder: true })
  }

  /** Live reasoning effort switch via `applyFlagSettings({ effortLevel })` (gated >= 2.1.50, latches unsupported on non-transient error). */
  async setEffort(effort: string | null | undefined): Promise<boolean> {
    if (this.dead) return false
    if (this.flagSettingsUnsupported || this.caps.checkFeatureSync('applyFlagSettings', this.binKey, this.configDir, 'local') === 'unsupported') {
      this.emitter.emit({
        kind: 'notice',
        tone: 'warn',
        code: 'E_EFFORT_UNSUPPORTED',
        text: `Claude Code CLI does not support live effort switching ("${effort ?? 'default'}").`,
        details: { effort: effort ?? null },
      })
      this.deps.diagnostics?.record(
        'claude_effort_unsupported',
        'warn',
        `Live effort switch "${effort ?? 'default'}" unsupported by installed Claude CLI`,
      )
      return false
    }
    const q = this.queryHandle as unknown as { applyFlagSettings?: (settings: { effortLevel?: string | null }) => Promise<void> } | undefined
    if (!q || typeof q.applyFlagSettings !== 'function') {
      this.emitter.emit({
        kind: 'notice',
        tone: 'warn',
        code: 'E_EFFORT_UNSUPPORTED',
        text: `Claude Agent SDK runtime does not expose applyFlagSettings for effort "${effort ?? 'default'}".`,
        details: { effort: effort ?? null },
      })
      return false
    }
    try {
      await withControlTimeout(q.applyFlagSettings({ effortLevel: effort ?? null }), 'apply_flag_settings', 10_000)
    } catch (err) {
      if (!isTransientControlError(err)) {
        const unsupported = isUnsupportedControlError(err)
        if (unsupported) {
          this.flagSettingsUnsupported = true
          this.caps.recordFlagRefusal(this.binKey, 'apply_flag_settings')
        }
        const reason = err instanceof Error ? err.message : String(err)
        this.emitter.emit({
          kind: 'notice',
          tone: 'warn',
          code: unsupported ? 'E_EFFORT_UNSUPPORTED' : 'E_CLAUDE_CONTROL_REJECTED',
          text: `Claude Code refused effort switch to "${effort ?? 'default'}": ${reason.slice(0, 300)}`,
          details: { effort: effort ?? null, reason: reason.slice(0, 300) },
        })
        this.deps.diagnostics?.record(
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
      withheldCommands: this.deps.profile?.withheldCommands,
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

  private async refreshSdkCommands(
    timeoutMs = 3_000,
    sharedInitPromise?: Promise<{ commands?: RawClaudeSdkCommand[]; current_permission_mode?: string }>,
  ): Promise<void> {
    if (this.dead) return
    const q = this.queryHandle as unknown as {
      initializationResult?: () => Promise<{ commands?: RawClaudeSdkCommand[]; current_permission_mode?: string }>
      supportedCommands?: () => Promise<RawClaudeSdkCommand[]>
    } | undefined
    const withTimeout = <T>(p: Promise<T>): Promise<T | undefined> =>
      Promise.race([p.catch(() => undefined), new Promise<undefined>((r) => { const t = setTimeout(() => r(undefined), timeoutMs); t.unref() })])
    const discoveryEnv = this.deps.profile?.env || this.deps.spec.env
      ? { ...(this.deps.profile?.env ?? {}), ...(this.deps.spec.env ?? {}) }
      : undefined

    const [initRes, supCmds, fsCmds] = await Promise.all([
      sharedInitPromise
        ? withTimeout(sharedInitPromise)
        : q && typeof q.initializationResult === 'function'
          ? withTimeout(q.initializationResult())
          : Promise.resolve(undefined),
      q && typeof q.supportedCommands === 'function' ? withTimeout(q.supportedCommands()) : Promise.resolve(undefined),
      discoverClaudeFilesystemCommands({
        claudeConfigDir: this.deps.claudeRoot ?? claudeConfigDirFor(this.deps.spec),
        cwd: this.cwd,
        env: discoveryEnv,
      }).catch(() => [] as SlashCommandDecl[]),
    ])
    if (this.dead) return
    if (Array.isArray(supCmds) && supCmds.length > 0) {
      this.sdkCommands = supCmds
    } else if (Array.isArray(initRes?.commands) && initRes.commands.length > 0) {
      this.sdkCommands = initRes.commands
    }
    this.fsCommands = fsCmds
    if (!this.botRuntime && typeof initRes?.current_permission_mode === 'string' && initRes.current_permission_mode !== '') {
      this.handleReportedStartupPermissionMode(initRes.current_permission_mode)
    }
    this.rebuildCommands(true)
  }

  async listCommands(): Promise<CommandListResult> {
    await this.refreshSdkCommands(3_000)
    if (this.discoveredCommands.length === 0) {
      this.rebuildCommands(false)
    }
    return {
      commands: this.discoveredCommands,
      modes: [...CLAUDE_MODES],
      planMode: this.planMode,
      modeId: this.modeId,
      source: 'runtime',
    }
  }

  async executeCommand(opts: ExecuteCommandOptions): Promise<ExecuteCommandResult> {
    if (this.dead) return { ok: false, error: 'Claude SDK session is closed' }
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
        : { ok: false, error: `Effort switching is not supported by this Claude Code version` }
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

  /** Query live model catalogue from the active SDK session (`supportedModels()`). */
  async supportedModels(): Promise<ModelInfo[] | undefined> {
    if (!this.queryHandle || this.dead) return undefined
    try {
      const list = await this.queryHandle.supportedModels()
      return mapSdkModels(list)
    } catch {
      return undefined
    }
  }

  /**
   * Native Claude Code side-channel question (`control_request { subtype: "side_question" }`,
   * same wire path as CLI `/btw`). Runs concurrently with an active turn without tools,
   * without taking a write lease, and without mutating the target session transcript.
   */
  async askSideQuestion(question: string, timeoutMs: number): Promise<string> {
    if (this.dead || !this.queryHandle) {
      throw Object.assign(new Error('Claude SDK session is not active'), { code: 'E_FORK_UNSUPPORTED' })
    }
    const handle = this.queryHandle as unknown as {
      initializationResult?: () => Promise<unknown>
      askSideQuestion?: (q: string) => Promise<{ response?: unknown; synthetic?: unknown } | null | undefined>
    }
    if (typeof handle.askSideQuestion !== 'function') {
      throw Object.assign(new Error('Claude SDK runtime does not expose askSideQuestion'), { code: 'E_FORK_UNSUPPORTED' })
    }
    const budget = Math.max(1_000, timeoutMs)
    let timer: NodeJS.Timeout | undefined
    const run = async (): Promise<string> => {
      if (typeof handle.initializationResult === 'function') {
        await handle.initializationResult().catch(() => undefined)
      }
      const res = await handle.askSideQuestion!(question)
      if (res == null || typeof res.response !== 'string') {
        throw Object.assign(new Error('Claude side question returned no answer'), { code: 'E_FORK_UNSUPPORTED' })
      }
      const text = res.response.trim()
      if (text === '' || (res.synthetic === true && text.startsWith('(API error:'))) {
        throw Object.assign(new Error(text || 'Claude side question returned an empty answer'), { code: 'E_AGENT_UNAVAILABLE' })
      }
      return text
    }
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('Claude side question timed out'), { code: 'TIMEOUT' })), budget)
          timer.unref()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async fork(boundary: 'last_turn_end' | 'now', opts?: ForkOptions): Promise<{ forkRef: string }> {
    return forkClaudeSessionTranscript({
      spec: this.deps.spec,
      claudeRoot: this.deps.claudeRoot,
      isDead: () => this.dead,
      isRunning: () => this.running,
      currentEngineRef: () => this.engineId,
      whenEngineRef: () => this.whenEngineRef(),
      waitIdle: (ms) => this.waitIdle(ms),
      boundary,
      opts,
    })
  }

  private async teardownRuntime(immediate = false): Promise<void> {
    this.inbox.close()
    try { this.queryHandle?.close() } catch { /* ignore */ }
    this.queryHandle = undefined
    const sup = this.supervised
    this.supervised = undefined
    if (sup) await sup.stop(immediate ? { immediate: true } : undefined).catch(() => undefined)
    this.ownershipHandle?.remove()
    this.ownershipHandle = undefined
  }

  async close(): Promise<void> {
    if (this.dead) {
      await this.teardownRuntime(true)
      return
    }
    clearTimeout(this.idleTimer)
    this.clearDeferredIdleTimer()
    this.cleanupCloseWatcher?.()
    this.cleanupCloseWatcher = undefined
    const wasRunning = this.running
    this.dead = true
    this.running = false
    this.idleSettledPendingResult = false
    this.idleSettledAt = 0
    this.currentTurnHasActivity = false
    this.steeredPending = false
    this.steeredViaCompactionNext = false
    this.sawPostCompactSteerActivity = false
    this.resolveEngineId(undefined)
    for (const [reqId, p] of this.pending) {
      this.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId }, p.path)
      p.resolve({ behavior: 'deny', message: 'Session closed' })
    }
    this.pending.clear()
    this.activeTaskIds.clear()
    this.fgTaskIds.clear()
    this.toolCallDescriptions.clear()
    this.streamedToolInput.clear()
    this.settleAllRunningSubagents('stopped')
    if (wasRunning) {
      this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
    }
    await this.teardownRuntime(false)
    this.notifyIdle()
  }

  private finishDead(code: number | null, reason?: string): void {
    if (this.dead) {
      void this.teardownRuntime(true)
      return
    }
    const hadDeferredIdle = this.deferredIdleTimer !== undefined
    this.clearDeferredIdleTimer()
    this.cleanupCloseWatcher?.()
    this.cleanupCloseWatcher = undefined
    clearTimeout(this.idleTimer)
    this.dead = true
    if (hadDeferredIdle && code === 0 && this.running) {
      this.settleTurnFromIdleState({ skipContextRefresh: true, allowWhenDead: true })
    }
    this.idleSettledPendingResult = false
    this.idleSettledAt = 0
    this.currentTurnHasActivity = false
    this.steeredPending = false
    this.steeredViaCompactionNext = false
    this.sawPostCompactSteerActivity = false
    this.resolveEngineId(undefined)
    for (const [reqId, p] of this.pending) {
      this.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId }, p.path)
      p.resolve({ behavior: 'deny', message: 'Runtime exited' })
    }
    this.pending.clear()
    this.activeTaskIds.clear()
    this.fgTaskIds.clear()
    this.toolCallDescriptions.clear()
    this.streamedToolInput.clear()
    this.settleAllRunningSubagents(code === 0 ? 'done' : 'failed')
    if (this.running) {
      this.running = false
      this.emitter.emit({
        kind: 'turn_ended',
        outcome: code === 0
          ? { kind: 'completed' }
          : { kind: 'failed', failure: 'runtime_exited', reason: clampChars(reason ?? 'Claude exited', 8_000) },
      })
    }
    this.emitter.emit({ kind: 'exited', code, ...(reason ? { reason: clampChars(reason, 2_000) } : {}) })
    void this.teardownRuntime(true)
    this.notifyIdle()
  }

  private resolveEngineId(id: string | undefined): void {
    if (id !== undefined && this.engineId === undefined) this.engineId = id
    while (this.idWaiters.length > 0) this.idWaiters.shift()!(this.engineId)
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

  private notifyIdle(): void {
    const ws = this.idleWaiters
    this.idleWaiters = []
    for (const w of ws) w()
  }

  private bumpIdle(): void {
    clearTimeout(this.idleTimer)
    if (this.deps.idleReclaimMs <= 0 || this.dead) return
    this.idleTimer = setTimeout(() => {
      if (!this.running && this.activeTaskIds.size === 0 && this.pending.size === 0) void this.close()
      else this.bumpIdle()
    }, this.deps.idleReclaimMs)
    this.idleTimer.unref()
  }
}

export const mapSdkModels = mapClaudeModelEntries

async function withControlTimeout<T>(pending: Promise<T>, subtype: string, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Claude ${subtype} control request timed out`)), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function positiveNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
}

function extractToolResultText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const c of content) {
    if (typeof c === 'string') parts.push(c)
    else if (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string') {
      parts.push((c as { text: string }).text)
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

function extractResultError(msg: Record<string, unknown>): string {
  if (typeof msg['result'] === 'string' && msg['result']) return msg['result']
  if (Array.isArray(msg['errors']) && msg['errors'].length > 0) {
    return msg['errors'].map((e) => String(e)).join('; ')
  }
  return ''
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}
