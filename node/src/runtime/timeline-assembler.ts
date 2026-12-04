/**
 * Unified ProviderTimelineAssembler — converts every adapter's `ProviderTimelineEvent` stream into
 * durable, bounded, well-ordered `@anywhereai/protocol` `SessionEventDraft`s.
 *
 * Adapted from Orca's `src/main/native-chat/agent-session-timeline/provider-timeline-assembler.ts`
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.) and integrated with AnywhereAI's `DraftEmitter`.
 *
 * Centralizes what used to be duplicated across claude.ts / codex.ts / acp.ts / dsh:
 *  - Root turn lifecycle (`turn_started` / `turn_ended`, idempotent close on crash/exit).
 *  - Deterministic UTF-8 byte bounding of tool progress/outputs (`boundText` 128 KiB cap).
 *  - Pending request tracking (`app_request` / `app_resolved` / `app_request_cancelled`).
 *  - Background task & sub-agent count tracking for idle-reclaim protection.
 */
import {
  boundText,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  type ProviderTimelineEvent,
  type SessionEventDraft,
} from '@anywhereai/protocol'
import { DraftEmitter } from '../adapters/emitter.ts'

export interface TimelineAssemblerOptions {
  sessionId: string
  maxToolOutputBytes?: number
  now?: () => number
}

export class ProviderTimelineAssembler {
  readonly sessionId: string
  readonly emitter: DraftEmitter
  private readonly maxToolOutputBytes: number
  private turnActive = false
  private turnCount = 0
  private closed = false
  private readonly pendingReqs = new Map<string, readonly string[]>()
  private readonly activeTaskIds = new Set<string>()
  private readonly openTools = new Set<string>()

  constructor(opts: TimelineAssemblerOptions) {
    this.sessionId = opts.sessionId
    this.emitter = new DraftEmitter(opts.sessionId, opts.now)
    this.maxToolOutputBytes = opts.maxToolOutputBytes ?? DEFAULT_TOOL_OUTPUT_MAX_BYTES
  }

  get isTurnActive(): boolean { return this.turnActive }
  get currentTurn(): number { return this.turnCount }
  get isClosed(): boolean { return this.closed }
  get pendingRequestCount(): number { return this.pendingReqs.size }
  get activeTaskCount(): number { return this.activeTaskIds.size }
  state(): 'idle' | 'running' | 'closed' {
    if (this.closed) return 'closed'
    return this.turnActive ? 'running' : 'idle'
  }

  onEvent(cb: (draft: SessionEventDraft) => void): () => void {
    return this.emitter.onEvent(cb)
  }

  /** Apply one engine-agnostic `ProviderTimelineEvent` and emit the corresponding protocol `SessionEventDraft`(s). */
  apply(ev: ProviderTimelineEvent): SessionEventDraft[] {
    const path = ev.agentPath ?? []
    const root = path.length === 0
    const emitted: SessionEventDraft[] = []
    const push = (body: Record<string, unknown>, customPath: readonly string[] = path): void => {
      emitted.push(this.emitter.emit(body as { kind: string; [k: string]: unknown }, customPath))
    }

    switch (ev.type) {
      case 'user.message': {
        push({
          kind: 'user_message',
          input: ev.input,
          ...(ev.inputId ? { inputId: ev.inputId } : {}),
          ...(ev.origin ? { origin: ev.origin } : {}),
          evidence: 'conversation',
        })
        break
      }

      case 'turn.open': {
        if (root) {
          if (this.turnActive) break
          this.turnActive = true
          this.turnCount = ev.turn ?? this.turnCount + 1
          push({ kind: 'turn_started', turn: this.turnCount })
        }
        break
      }

      case 'turn.end': {
        if (root) {
          const turn = ev.turn ?? (this.turnCount || 1)
          this.turnActive = false
          this.openTools.clear()
          push({ kind: 'turn_ended', turn, outcome: ev.outcome })
        }
        break
      }

      case 'text.delta': {
        if (!ev.text) break
        push({
          kind: 'text_delta',
          text: ev.text,
          ...(ev.messageId ? { messageId: ev.messageId } : {}),
          ...(ev.phase ? { phase: ev.phase } : {}),
        })
        break
      }

      case 'text.close': {
        if (ev.id) push({ kind: 'text_end', id: ev.id })
        break
      }

      case 'thought.delta': {
        push({
          kind: 'reasoning',
          ...(ev.messageId ? { messageId: ev.messageId } : {}),
          content: ev.redacted ? { kind: 'redacted' } : { kind: 'text', text: ev.text ?? '' },
        })
        break
      }

      case 'tool.open': {
        this.openTools.add(ev.callId)
        const serializedInput = serializeToolInput(ev.input, this.maxToolOutputBytes)
        push({
          kind: 'tool_call_started',
          callId: ev.callId,
          tool: ev.tool,
          ...(ev.toolName ? { toolName: ev.toolName } : {}),
          ...(ev.toolKind ? { toolKind: ev.toolKind } : {}),
          ...(ev.server ? { server: ev.server } : {}),
          ...(ev.title ? { title: ev.title } : {}),
          ...(serializedInput !== undefined ? { input: serializedInput } : {}),
          ...(ev.locations && ev.locations.length > 0 ? { locations: ev.locations } : {}),
        })
        break
      }

      case 'tool.input.delta': {
        const boundedDelta = boundText(ev.delta, this.maxToolOutputBytes, { mode: 'head' }).text
        push({ kind: 'tool_call_input_delta', callId: ev.callId, delta: boundedDelta })
        break
      }

      case 'tool.input': {
        const serializedInput = serializeToolInput(ev.input, this.maxToolOutputBytes)
        if (serializedInput !== undefined) {
          push({ kind: 'tool_call_input', callId: ev.callId, input: serializedInput })
        }
        break
      }

      case 'tool.progress': {
        const boundedOut = ev.output !== undefined ? boundText(ev.output, this.maxToolOutputBytes).text : undefined
        const boundedDelta = ev.outputDelta !== undefined ? boundText(ev.outputDelta, this.maxToolOutputBytes).text : undefined
        push({
          kind: 'tool_call_progress',
          callId: ev.callId,
          ...(boundedOut !== undefined ? { output: boundedOut } : {}),
          ...(boundedDelta !== undefined ? { outputDelta: boundedDelta } : {}),
        })
        break
      }

      case 'tool.close': {
        this.openTools.delete(ev.callId)
        const bounded = ev.output !== undefined ? boundText(ev.output, this.maxToolOutputBytes) : undefined
        push({
          kind: 'tool_call_ended',
          callId: ev.callId,
          result: ev.result,
          ...(bounded !== undefined ? { content: [{ type: 'text', text: bounded.text }] } : {}),
          ...(ev.diff && ev.diff.length > 0 ? { diff: ev.diff } : {}),
          ...(ev.exitCode !== undefined ? { exitCode: ev.exitCode } : {}),
        })
        break
      }

      case 'request.open': {
        this.pendingReqs.set(ev.requestId, [...path])
        push({
          kind: 'app_request',
          requestId: ev.requestId,
          type: ev.requestType,
          requestKind: ev.requestKind,
          ...(ev.callId ? { callId: ev.callId } : {}),
          ...(ev.action ? { action: ev.action } : {}),
          ...(ev.detail ? { detail: ev.detail } : {}),
          ...(ev.options ? { options: ev.options } : {}),
          ...(ev.optionsSource ? { optionsSource: ev.optionsSource } : {}),
          ...(ev.questions ? { questions: ev.questions } : {}),
          ...(ev.persistent !== undefined ? { persistent: ev.persistent } : {}),
        })
        break
      }

      case 'request.resolved': {
        this.pendingReqs.delete(ev.requestId)
        push({
          kind: 'app_resolved',
          requestId: ev.requestId,
          by: ev.by,
          ...(ev.decision ? { decision: ev.decision } : {}),
          ...(ev.optionId ? { optionId: ev.optionId } : {}),
          ...(ev.answers ? { answers: ev.answers } : {}),
        })
        break
      }

      case 'request.cancelled': {
        this.pendingReqs.delete(ev.requestId)
        push({ kind: 'app_request_cancelled', requestId: ev.requestId })
        break
      }

      case 'subagent.link': {
        push({ kind: 'session_linked', parent: ev.parent, child: ev.child, via: ev.via })
        break
      }

      case 'task.open': {
        this.activeTaskIds.add(ev.taskId)
        push({
          kind: 'task_started',
          taskId: ev.taskId,
          taskType: ev.taskType,
          ...(ev.description ? { description: ev.description } : {}),
          ...(ev.toolCallId ? { toolCallId: ev.toolCallId } : {}),
          ...(ev.childSessionId ? { childSessionId: ev.childSessionId } : {}),
          ...(ev.background !== undefined ? { background: ev.background } : {}),
          ...(ev.model ? { model: ev.model } : {}),
          ...(ev.effort ? { effort: ev.effort } : {}),
          ...(ev.cwd ? { cwd: ev.cwd } : {}),
        })
        break
      }

      case 'task.update': {
        push({
          kind: 'task_updated',
          taskId: ev.taskId,
          ...(ev.status ? { status: ev.status } : {}),
          ...(ev.description ? { description: ev.description } : {}),
          ...(ev.error ? { error: ev.error } : {}),
          ...(ev.model ? { model: ev.model } : {}),
          ...(ev.effort ? { effort: ev.effort } : {}),
          ...(ev.cwd ? { cwd: ev.cwd } : {}),
        })
        break
      }

      case 'task.close': {
        this.activeTaskIds.delete(ev.taskId)
        push({
          kind: 'task_ended',
          taskId: ev.taskId,
          status: ev.status,
          ...(ev.summary ? { summary: ev.summary } : {}),
        })
        break
      }

      case 'usage': {
        const pct = ev.contextPercent ?? (
          ev.contextTokens != null && ev.contextWindow != null && ev.contextWindow > 0
            ? Math.round((ev.contextTokens / ev.contextWindow) * 1000) / 10
            : null
        )
        push({
          kind: 'usage',
          usage: {
            context: {
              tokens: ev.contextTokens ?? null,
              contextWindow: ev.contextWindow ?? null,
              percent: pct,
            },
            ...(ev.tokens ? { tokens: ev.tokens } : {}),
          },
        })
        break
      }

      case 'plan': {
        push({ kind: 'plan', entries: ev.entries })
        break
      }

      case 'info': {
        if (ev.model !== undefined) push({ kind: 'model', model: ev.model })
        if (ev.effort !== undefined) push({ kind: 'effort', effort: ev.effort })
        if (ev.serviceTier !== undefined) push({ kind: 'service_tier', serviceTier: ev.serviceTier })
        if (ev.goal !== undefined) push({ kind: 'goal_changed', goal: ev.goal })
        break
      }

      case 'compaction': {
        if (ev.status === 'started') push({ kind: 'compaction_started' })
        else push({ kind: 'compaction_ended', outcome: ev.status })
        break
      }

      case 'retry': {
        push({
          kind: 'retry',
          attempt: ev.attempt,
          ...(ev.maxAttempts !== undefined ? { maxAttempts: ev.maxAttempts } : {}),
          ...(ev.delayMs !== undefined ? { delayMs: ev.delayMs } : {}),
          ...(ev.reason ? { reason: ev.reason } : {}),
        })
        break
      }

      case 'notice': {
        push({
          kind: 'notice',
          tone: ev.tone,
          ...(ev.code ? { code: ev.code } : {}),
          ...(ev.text ? { text: ev.text } : {}),
        })
        break
      }

      case 'state': {
        push({ kind: 'state_changed', state: ev.state })
        break
      }

      case 'session.exited': {
        if (root) {
          if (this.closed) break
          // Cancel any unanswered requests so the hub inbox does not leave ghosts, preserving subagent agentPath
          for (const [reqId, reqPath] of [...this.pendingReqs.entries()]) {
            this.pendingReqs.delete(reqId)
            push({ kind: 'app_request_cancelled', requestId: reqId }, reqPath)
          }
          if (this.turnActive) {
            this.turnActive = false
            push({
              kind: 'turn_ended',
              turn: this.turnCount || 1,
              outcome: ev.code === 0
                ? { kind: 'completed' }
                : { kind: 'failed', failure: 'runtime_exited', reason: ev.reason ?? `process exited (${String(ev.code ?? ev.signal ?? 'unknown')})` },
            }, [])
          }
          this.closed = true
          this.activeTaskIds.clear()
          this.openTools.clear()
          push({
            kind: 'exited',
            code: ev.code ?? null,
            ...(ev.signal ? { signal: ev.signal } : {}),
            ...(ev.reason ? { reason: ev.reason } : {}),
          }, [])
        }
        break
      }
    }

    return emitted
  }
}

function serializeToolInput(input: unknown, maxBytes: number): string | undefined {
  if (input === undefined || input === null) return undefined
  let raw: string
  if (typeof input === 'string') {
    raw = input
  } else {
    try {
      raw = JSON.stringify(input) ?? ''
    } catch {
      raw = String(input)
    }
  }
  if (!raw || raw === '{}' || raw === 'null') return undefined
  return boundText(raw, maxBytes, { mode: 'head' }).text
}
