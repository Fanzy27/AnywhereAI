/**
 * `AgentEvent` v2: the display-level event the UI folds into a transcript.
 *
 * Source: platform/web/src/lib/agentEvents.ts (own, shape from platform/docs/agent-chat-reference.md §5, itself modelled on DSH
 * session events (MIT) and DS-Bot mobile API (Apache-2.0)). This is a strict ADD-ONLY SUPERSET of that type, so the web's
 * `foldEvents` accepts every v1 event unchanged. Additions close the gaps in fluidity-a-oar-aa.md §AnywhereAI缺口:
 *   - every event: optional `agentPath` (sub-agent lineage; `[]`/absent = root)               (gap 1, 5)
 *   - tool.start `inputPartial`; tool.update `input`/`inputPartial` (delta/complete merging)   (gap 2)
 *   - approval.request `requestKind`/`optionsSource`; approval.resolve decision `cancelled|unknown` + `by`; request.cancel  (gap 3)
 *   - new kinds: agent.link, task.*, input.state (queue/withdraw lifecycle), retry, info, notice, turn.end `failure`  (gap 1, 4, 7, 8)
 *   - thought.delta `redacted`                                                                   (gap 8)
 * The web app adopts the additions in task E; until then unknown kinds/fields are ignored by v1 folds.
 */
import { z } from 'zod'
import { looseObject, Id, EpochMs, Seq, AgentPath, Json, LongText, ShortText } from './common.ts'
import { ApprovalOptionSchema, AppQuestionSchema, PlanEntrySchema, AppRequestKindSchema } from './events.ts'
import {
  MESSAGE_QUOTE_REF_LIMIT,
  MESSAGE_REVIEW_COMMENT_LIMIT,
  MessageQuoteRefSchema,
  MessageReviewCommentSchema,
} from './review-annotations.ts'
import { FailureClassSchema } from './failure.ts'
import { SessionStateSchema } from './session.ts'
import { SlashCommandDeclSchema, AgentModeDeclSchema } from './commands.ts'
import { WorkingModeSchema, TurnTriggerSchema, TurnYieldModeSchema } from './background-tasks.ts'

const OpenFailureClassSchema = FailureClassSchema.or(z.string().min(1).max(60).transform((): 'unknown' => 'unknown'))

export const ToolKindSchema = z.enum(['read', 'edit', 'run', 'search', 'web', 'other'])
export type ToolKind = z.infer<typeof ToolKindSchema>
export const DiffFileSchema = looseObject({ path: z.string(), oldText: z.string().nullable(), newText: z.string() })
export type DiffFile = z.infer<typeof DiffFileSchema>
export const UserAttachmentSchema = looseObject({
  id: Id, name: z.string(), kind: z.enum(['image', 'file', 'paste']),
  mediaType: z.string().max(100).optional(), size: z.number().optional(), ref: z.string().max(2_000).optional(),
  preview: z.string().optional(), content: z.string().optional(),
})
const Locations = z.array(looseObject({ path: z.string(), line: z.number().int().optional() })).optional()

const base = { at: EpochMs, seq: Seq.optional(), agentPath: AgentPath.optional() }
const ev = <T extends string, S extends z.ZodRawShape>(t: T, shape: S) => looseObject({ t: z.literal(t), ...base, ...shape })

export const AgentEventSchema = z.discriminatedUnion('t', [
  ev('doc.write', {
    path: z.string(), revision: z.number().int().min(1), changesetId: Id, change: z.enum(['create', 'update', 'delete', 'revert']),
    session: z.string().optional(),
  }),
  ev('user', {
    id: Id, text: LongText, from: z.enum(['you', 'chief']).optional(), attachments: z.array(UserAttachmentSchema).optional(), inputId: Id.optional(),
    reviewComments: z.array(MessageReviewCommentSchema).max(MESSAGE_REVIEW_COMMENT_LIMIT).optional(),
    quoteRefs: z.array(MessageQuoteRefSchema).max(MESSAGE_QUOTE_REF_LIMIT).optional(),
    /** `automation` = a hub/runtime injection (wake batch, agent message, sub-agent settlement), not the human's own words. */
    origin: looseObject({ kind: z.enum(['user', 'notification', 'automation']), source: z.string().max(200).optional() }).optional(),
  }),
  ev('message', { id: Id, role: z.enum(['user', 'agent']), text: LongText, agentId: Id.optional(), from: z.enum(['you', 'chief']).optional(), result: z.boolean().optional(), card: Json.optional(), executedOn: Json.optional() }),
  ev('turn.start', { turn: z.number().int(), trigger: TurnTriggerSchema.optional() }),
  ev('turn.yield', { turn: z.number().int(), mode: TurnYieldModeSchema, activeTasks: z.number().int().min(0).optional() }),
  ev('turn.end', {
    turn: z.number().int(), reason: z.enum(['done', 'cancelled', 'error', 'overflow']), error: ShortText.optional(),
    failure: looseObject({ class: OpenFailureClassSchema, status: z.number().int().optional(), resetsAt: z.string().optional(), credential: z.enum(['missing', 'rejected']).optional() }).optional(),
  }),
  ev('text.delta', { id: Id, text: LongText }),
  ev('text.end', { id: Id }),
  ev('thought.delta', { id: Id, text: LongText, redacted: z.boolean().optional() }),
  ev('tool.start', {
    callId: Id, name: z.string(), kind: ToolKindSchema, server: z.string().optional(), rawTool: z.string().optional(),
    title: z.string().optional(), input: z.unknown().optional(), inputPartial: z.boolean().optional(), locations: Locations,
  }),
  ev('tool.update', {
    callId: Id, status: z.enum(['running', 'done', 'failed']).optional(), output: LongText.optional(), diff: z.array(DiffFileSchema).optional(),
    exitCode: z.number().int().optional(), input: z.unknown().optional(), inputPartial: z.boolean().optional(),
    outputTruncated: z.boolean().optional(), outputBytes: z.number().int().min(0).optional(),
  }),
  ev('plan', { entries: z.array(PlanEntrySchema) }),
  ev('approval.request', {
    requestId: Id, callId: Id.optional(), action: z.string(), detail: z.string().optional(), options: z.array(ApprovalOptionSchema),
    requestKind: AppRequestKindSchema.optional(), optionsSource: z.enum(['native', 'synthesized']).optional(),
  }),
  ev('approval.resolve', { requestId: Id, decision: z.enum(['allow_once', 'allow_always', 'deny', 'cancelled', 'unknown']), by: z.enum(['user', 'chief', 'auto', 'timeout']).optional(), optionId: Id.optional(), message: z.string().max(8_000).optional() }),
  ev('question.request', { requestId: Id, questions: z.array(AppQuestionSchema), persistent: z.boolean().optional() }),
  ev('question.resolve', { requestId: Id, answers: z.record(z.string(), z.string()), declined: z.boolean().optional(), by: z.enum(['user', 'chief', 'auto', 'timeout']).optional() }),
  ev('request.cancel', { requestId: Id }),
  ev('usage', { used: z.number().optional(), window: z.number().optional(), tokens: looseObject({ input: z.number(), output: z.number() }).optional() }),
  ev('compaction', { status: z.enum(['started', 'done', 'aborted', 'cancelled', 'failed']) }),
  ev('state', { state: z.enum(['running', 'waiting_user', 'idle']), workingMode: WorkingModeSchema.optional() }),
  ev('result', { messageId: Id, on: z.boolean() }),
  // ── additions ──
  ev('agent.link', { parent: Id, child: Id, via: z.literal('tool_call') }),
  ev('task.start', { taskId: Id, taskType: z.string(), nativeType: z.string().max(100).optional(), description: z.string().optional(), toolCallId: Id.optional(), childSessionId: Id.optional(), background: z.boolean().optional(), persistent: z.boolean().optional(), stoppable: z.boolean().optional(), model: z.string().optional(), effort: z.string().optional(), cwd: z.string().optional() }),
  ev('task.update', { taskId: Id, status: z.string().optional(), background: z.boolean().optional(), nativeType: z.string().max(100).optional(), persistent: z.boolean().optional(), stoppable: z.boolean().optional(), description: z.string().optional(), error: z.string().optional(), model: z.string().optional(), effort: z.string().optional(), cwd: z.string().optional() }),
  ev('task.end', { taskId: Id, status: z.enum(['completed', 'failed', 'stopped']), summary: z.string().optional() }),
  ev('input.state', { inputId: Id.optional(), requestId: Id.optional(), state: z.enum(['queued', 'handled', 'dropped', 'withdrawn']), reason: z.string().optional(), failure: OpenFailureClassSchema.optional() }),
  ev('retry', { attempt: z.number().int(), maxAttempts: z.number().int().optional(), delayMs: z.number().optional(), reason: z.string().optional() }),
  ev('info', { model: z.string().optional(), effort: z.string().optional(), serviceTier: z.string().optional(), goal: z.record(z.string(), Json).nullable().optional() }),
  ev('notice', { tone: z.enum(['info', 'warn', 'error', 'stopped', 'overflow']), code: z.string().optional(), text: z.string().optional(), details: Json.optional() }),
  ev('session.state', { state: SessionStateSchema, workingMode: WorkingModeSchema.optional() }),
  ev('commands.updated', { commands: z.array(SlashCommandDeclSchema).max(500), modes: z.array(AgentModeDeclSchema).max(64).optional() }),
  ev('mode.changed', { planMode: z.boolean().optional(), modeId: z.string().min(1).max(120).optional(), permissionMode: z.enum(['read', 'write', 'full']).optional(), reason: ShortText.optional() }),
  ev('command.result', { command: z.string().min(1).max(200), args: z.string().max(100_000).optional(), ok: z.boolean(), output: LongText.optional(), error: ShortText.optional(), planMode: z.boolean().optional(), modeId: z.string().min(1).max(120).optional() }),
])
export type AgentEvent = z.infer<typeof AgentEventSchema>
