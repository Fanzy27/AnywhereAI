/**
 * Unified provider timeline event contract — the thin, engine-agnostic event vocabulary every device adapter
 * (Claude Agent SDK, Codex app-server, ACP dialects, DSH) emits into `TimelineAssembler`.
 *
 * Adapted from Orca's `provider-timeline-event.ts` (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.),
 * aligned with AnywhereAI's `SessionEventDraft` envelope (`agentPath`, `source`, durable `app_request` / `task_*`).
 */
import type { ApprovalOption, AppQuestion, EventSource } from './events.ts'
import type { DiffFile, ToolKind } from './agent-event.ts'
import type { FailureClass } from './failure.ts'

export interface ProviderPlanEntry { text: string; status: 'pending' | 'running' | 'done' }

export interface ProviderTimelineMeta {
  /** Sub-agent lineage (`[]` or omitted = root lane). */
  agentPath?: string[]
  /** Adapter-assigned monotonic source key for hub dedupe. */
  source?: EventSource
  /** Wall-clock ms; assembler fills `Date.now()` if omitted. */
  receivedAt?: number
}

export type ProviderTimelineEvent = ProviderTimelineMeta & (
  | { type: 'user.message'; input: string; inputId?: string; origin?: { kind: 'user' | 'notification' | 'automation'; source?: string } }
  | { type: 'turn.open'; turn?: number }
  | {
      type: 'turn.end'
      turn?: number
      outcome:
        | { kind: 'completed' }
        | { kind: 'aborted' }
        | { kind: 'failed'; failure: FailureClass; reason: string; status?: number; resetsAt?: string; credential?: 'missing' | 'rejected' }
    }
  | { type: 'text.delta'; text: string; messageId?: string; phase?: string }
  | { type: 'text.close'; id?: string }
  | { type: 'thought.delta'; text?: string; redacted?: boolean; messageId?: string }
  | {
      type: 'tool.open'
      callId: string
      tool: string
      toolName?: string
      toolKind?: ToolKind
      server?: string
      title?: string
      input?: unknown
      locations?: { path: string; line?: number }[]
    }
  | { type: 'tool.input.delta'; callId: string; delta: string }
  | { type: 'tool.input'; callId: string; input: unknown }
  | { type: 'tool.progress'; callId: string; output?: string; outputDelta?: string }
  | {
      type: 'tool.close'
      callId: string
      result: 'ok' | 'failed'
      output?: string
      diff?: DiffFile[]
      exitCode?: number | null
    }
  | {
      type: 'request.open'
      requestId: string
      requestKind: 'approval' | 'question' | 'unknown'
      requestType: string
      callId?: string
      action?: string
      detail?: string
      options?: ApprovalOption[]
      optionsSource?: 'native' | 'synthesized'
      questions?: AppQuestion[]
      persistent?: boolean
    }
  | {
      type: 'request.resolved'
      requestId: string
      by: 'user' | 'chief' | 'auto' | 'timeout'
      decision?: 'allow_once' | 'allow_always' | 'deny' | 'cancelled' | 'unknown'
      optionId?: string
      answers?: Record<string, string>
    }
  | { type: 'request.cancelled'; requestId: string }
  | { type: 'subagent.link'; parent: string; child: string; via: 'tool_call' }
  | {
      type: 'task.open'
      taskId: string
      taskType: string
      description?: string
      toolCallId?: string
      childSessionId?: string
      background?: boolean
      model?: string
      effort?: string
      cwd?: string
    }
  | {
      type: 'task.update'
      taskId: string
      status?: string
      description?: string
      error?: string
      model?: string
      effort?: string
      cwd?: string
    }
  | { type: 'task.close'; taskId: string; status: 'completed' | 'failed' | 'stopped'; summary?: string }
  | {
      type: 'usage'
      contextTokens?: number | null
      contextWindow?: number | null
      contextPercent?: number | null
      tokens?: { input: number; output: number; cached?: number; reasoning?: number }
      costUsd?: number
    }
  | { type: 'plan'; entries: ProviderPlanEntry[] }
  | { type: 'info'; model?: string; effort?: string; serviceTier?: string; goal?: Record<string, unknown> | null }
  | { type: 'compaction'; status: 'started' | 'completed' | 'aborted' | 'failed' }
  | { type: 'retry'; attempt: number; maxAttempts?: number; delayMs?: number; reason?: string }
  | { type: 'notice'; tone: 'info' | 'warn' | 'error'; code?: string; text?: string }
  | { type: 'state'; state: 'running' | 'waiting_user' | 'idle' | 'queued' | 'archived' }
  | { type: 'session.exited'; code?: number | null; signal?: string | null; reason?: string }
)
