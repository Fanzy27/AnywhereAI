/**
 * Durable session event model.
 *
 * Source: OAR record stream (botiverse/oar, Apache-2.0): docs/spec/record-stream.md and
 * packages/oar/src/contracts/{records,tasks,failure,input,tool-output}.ts. The kinds below keep OAR's names and field
 * names (so mapping is 1:1 and lossless) and ADD hub-level kinds (marked "hub"). Re-declared as Zod, no runtime
 * dependency on @botiverse/oar. Envelope = OAR `RecordEnvelope` + a hub-assigned durable `seq`.
 *
 * seq semantics: `seq` is the *durable, per-session, strictly increasing* sequence assigned by the writer (device node
 * or hub). OAR's own `seq` restarts at 0 on every resume and several events of one frame share it, so it travels in
 * `source.seq` (+ `source.index`) and is never used as the cursor.
 */
import { z } from 'zod'
import { looseObject, Id, Seq, EpochMs, AgentPath, Json, LongText, ShortText } from './common.ts'
import { FailureClassSchema, TurnOutcomeSchema } from './failure.ts'
import { SessionStateSchema } from './session.ts'
import { SlashCommandDeclSchema, AgentModeDeclSchema } from './commands.ts'
import { WorkingModeSchema, TurnTriggerSchema, TurnYieldModeSchema } from './background-tasks.ts'
import {
  MESSAGE_QUOTE_REF_LIMIT,
  MESSAGE_REVIEW_COMMENT_LIMIT,
  MessageQuoteRefSchema,
  MessageReviewCommentSchema,
} from './review-annotations.ts'

// ── pieces ────────────────────────────────────────────────────────────────────────────────────────────────────────
export const InputOriginSchema = looseObject({ kind: z.enum(['user', 'notification', 'automation']), source: z.string().max(200).optional() })
export type InputOrigin = z.infer<typeof InputOriginSchema>

export const ToolOutputPartSchema = z.discriminatedUnion('type', [
  looseObject({ type: z.literal('text'), text: LongText }),
  looseObject({ type: z.literal('image'), mediaType: z.string().max(100), data: z.string() }),
  looseObject({ type: z.literal('other'), value: Json }),
])
export type ToolOutputPart = z.infer<typeof ToolOutputPartSchema>

export const ReasoningContentSchema = z.discriminatedUnion('kind', [
  looseObject({ kind: z.literal('text'), text: LongText }),
  looseObject({ kind: z.literal('redacted') }),
  looseObject({ kind: z.literal('empty') }),
])

export const TokenTotalsSchema = looseObject({
  input: z.number().min(0), output: z.number().min(0),
  reasoning: z.number().min(0).optional(), cacheRead: z.number().min(0).optional(), cacheWrite: z.number().min(0).optional(),
})
export const UsageReportSchema = looseObject({
  context: looseObject({ tokens: z.number().min(0).nullable(), contextWindow: z.number().min(0).nullable(), percent: z.number().nullable() }).optional(),
  tokens: TokenTotalsSchema.optional(),
  total: TokenTotalsSchema.optional(),
})

export const TaskTypeSchema = z.enum(['shell', 'agent', 'tool', 'workflow', 'other'])
export const TaskStatusSchema = z.enum(['pending', 'running', 'paused', 'completed', 'failed', 'stopped'])

/** What a runtime→app request asks (OAR `AppRequestKind`). Open vocabulary: unknown types stay `unknown` and are still shown. */
export const AppRequestKindSchema = z.enum(['approval', 'question', 'service', 'unknown'])
export type AppRequestKind = z.infer<typeof AppRequestKindSchema>
export const ApprovalDecisionSchema = z.enum(['allow_once', 'allow_always', 'deny'])
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>

/** A real option offered by the runtime. `nativeKind`/`nativeId` keep the runtime's own words so the answer can be sent back verbatim. */
export const ApprovalOptionSchema = looseObject({
  id: Id,
  kind: ApprovalDecisionSchema,
  name: z.string().max(500),
  nativeKind: z.string().max(100).optional(),
})
export type ApprovalOption = z.infer<typeof ApprovalOptionSchema>

export const AppQuestionSchema = looseObject({
  id: Id,
  text: z.string().max(10_000),
  header: z.string().max(500).optional(),
  options: z.array(looseObject({ id: Id, label: z.string().max(2_000), hint: z.string().max(2_000).optional() })).max(100),
  multi: z.boolean().optional(),
  secret: z.boolean().optional(),
  /** Free-text answer allowed besides the options. */
  allowOther: z.boolean().optional(),
  /** Native JSON schema of the requested form, when the runtime sent one (MCP/ACP elicitation). */
  schema: Json.optional(),
})
export type AppQuestion = z.infer<typeof AppQuestionSchema>

export const PlanEntrySchema = looseObject({ text: z.string().max(2_000), status: z.enum(['pending', 'running', 'done']) })

// ── event bodies (discriminated by `kind`) ───────────────────────────────────────────────────────────────────────
const k = <K extends string>(kind: K) => z.literal(kind)

export const EVENT_BODY_SCHEMAS = [
  // input / turn lifecycle
  looseObject({
    kind: k('user_message'), input: LongText, inputId: Id.optional(), nativeMessageId: Id.optional(), turnId: Id.optional(),
    evidence: z.enum(['acknowledged', 'turn_item', 'conversation']),
    /** hub: who injected it (OAR origin; `automation`+source `chief` shows as "Chief →"). */
    origin: InputOriginSchema.optional(),
    attachments: z.array(looseObject({
      id: Id, name: z.string().max(500), kind: z.enum(['image', 'file', 'paste']),
      mediaType: z.string().max(100).optional(), size: z.number().min(0).optional(), ref: z.string().max(2_000).optional(),
    })).max(50).optional(),
    reviewComments: z.array(MessageReviewCommentSchema).max(MESSAGE_REVIEW_COMMENT_LIMIT).optional(),
    quoteRefs: z.array(MessageQuoteRefSchema).max(MESSAGE_QUOTE_REF_LIMIT).optional(),
  }),
  looseObject({ kind: k('turn_started'), requestId: Id.optional(), input: LongText.optional(), /** hub-assigned turn number */ turn: z.number().int().min(0).optional(), trigger: TurnTriggerSchema.optional() }),
  looseObject({ kind: k('turn_active'), inputId: Id.optional() }),
  /** Foreground model call finished while finite background work / monitors remain active — logical turn stays open. */
  looseObject({ kind: k('turn_yielded'), mode: TurnYieldModeSchema, activeTasks: z.number().int().min(0).optional() }),
  looseObject({ kind: k('turn_ended'), outcome: TurnOutcomeSchema, inputId: Id.optional(), inputIds: z.array(Id).max(100).optional(), turn: z.number().int().min(0).optional() }),
  looseObject({ kind: k('input_queued'), inputId: Id }),
  looseObject({ kind: k('input_handled'), requestId: Id, inputId: Id.optional() }),
  looseObject({
    kind: k('input_dropped'), reason: z.enum(['turn_interrupted', 'runtime_refused']), requestId: Id.optional(), inputId: Id.optional(),
    failure: FailureClassSchema.or(z.string().min(1).max(60).transform((): 'unknown' => 'unknown')).optional(), message: ShortText.optional(),
  }),
  looseObject({ kind: k('input_withdrawn'), requestId: Id, inputId: Id }),
  looseObject({ kind: k('control_rejected'), requestId: Id, action: z.string().max(40), code: z.string().max(60), reason: z.string().max(4_000) }),
  // content
  looseObject({ kind: k('text_delta'), text: LongText, messageId: Id.optional(), phase: z.string().max(60).optional() }),
  looseObject({ kind: k('reasoning'), content: ReasoningContentSchema, messageId: Id.optional() }),
  looseObject({
    kind: k('tool_call_started'), callId: Id, tool: z.string().max(200), server: z.string().max(200).optional(),
    toolName: z.string().max(200).optional(), input: LongText.optional(),
    /** hub/device-side additions (not from OAR): UI tool class, one-line title, file locations. */
    toolKind: z.enum(['read', 'edit', 'run', 'search', 'web', 'other']).optional(), title: z.string().max(2_000).optional(),
    locations: z.array(looseObject({ path: z.string().max(4_096), line: z.number().int().optional() })).max(100).optional(),
  }),
  looseObject({ kind: k('tool_call_input'), callId: Id, input: LongText }),
  looseObject({ kind: k('tool_call_input_delta'), callId: Id, delta: LongText }),
  looseObject({ kind: k('tool_call_progress'), callId: Id, output: LongText.optional(), outputDelta: LongText.optional() }),
  looseObject({
    kind: k('tool_call_ended'), callId: Id, content: z.array(ToolOutputPartSchema).max(500).optional(),
    result: z.enum(['ok', 'failed']).optional(), exitCode: z.number().int().nullable().optional(),
    /** device-side addition: file diffs produced by the call. */
    diff: z.array(looseObject({ path: z.string().max(4_096), oldText: z.string().nullable(), newText: z.string() })).max(200).optional(),
  }),
  // sub-agents / tasks
  looseObject({ kind: k('session_linked'), parent: Id, child: Id, via: k('tool_call') }),
  looseObject({
    kind: k('task_started'), taskId: Id, taskType: TaskTypeSchema, nativeType: z.string().max(100).optional(), description: ShortText.optional(),
    toolCallId: Id.optional(), childSessionId: Id.optional(), background: z.boolean().optional(), ambient: z.boolean().optional(),
    persistent: z.boolean().optional(), stoppable: z.boolean().optional(),
    model: z.string().max(200).optional(), effort: z.string().max(60).optional(), cwd: z.string().max(4096).optional(),
  }),
  looseObject({ kind: k('task_updated'), taskId: Id, status: TaskStatusSchema.optional(), background: z.boolean().optional(), nativeType: z.string().max(100).optional(), persistent: z.boolean().optional(), stoppable: z.boolean().optional(), description: ShortText.optional(), error: ShortText.optional(), model: z.string().max(200).optional(), effort: z.string().max(60).optional(), cwd: z.string().max(4096).optional() }),
  looseObject({ kind: k('task_ended'), taskId: Id, status: z.enum(['completed', 'failed', 'stopped']), summary: LongText.optional(), outputFile: z.string().max(4_096).optional() }),
  // compaction / retry / meta
  looseObject({ kind: k('compaction_started'), compactionId: Id.optional(), trigger: z.string().max(100).optional() }),
  looseObject({
    kind: k('compaction_ended'), compactionId: Id.optional(), outcome: z.enum(['completed', 'aborted', 'failed']),
    trigger: z.string().max(100).optional(), reason: ShortText.optional(), requestId: Id.optional(),
  }),
  looseObject({ kind: k('retry'), attempt: z.number().int().min(0), maxAttempts: z.number().int().min(0).optional(), delayMs: z.number().min(0).optional(), reason: ShortText.optional() }),
  looseObject({ kind: k('usage'), usage: UsageReportSchema }),
  looseObject({ kind: k('model'), model: z.string().max(200) }),
  looseObject({ kind: k('effort'), effort: z.string().max(60) }),
  looseObject({ kind: k('service_tier'), serviceTier: z.string().max(60) }),
  looseObject({ kind: k('goal_changed'), goal: z.record(z.string(), Json).nullable() }),
  /** The ENGINE's own name for this conversation (DSH session-title, Codex thread/name/updated). Node-side only: the node
   *  turns it into a `core.session.upsert` title and never appends it to the timeline. */
  looseObject({ kind: k('session_title'), title: z.string().min(1).max(500), source: z.string().max(60).optional() }),
  // runtime → app requests
  looseObject({
    kind: k('app_request'), requestId: Id, /** native method/subtype, kept verbatim */ type: z.string().max(200),
    requestKind: AppRequestKindSchema,
    /** DS-Bot questions can end their turn while awaiting an answer. */
    persistent: z.boolean().optional(),
    action: ShortText.optional(), detail: ShortText.optional(), callId: Id.optional(),
    /** approval: the runtime's real options (`optionsSource: native`) or the minimal allow/deny pair we synthesise when the runtime names none. */
    options: z.array(ApprovalOptionSchema).max(20).optional(),
    optionsSource: z.enum(['native', 'synthesized']).optional(),
    /** question: typed questions. */
    questions: z.array(AppQuestionSchema).max(50).optional(),
  }),
  /** OAR answered a request automatically (OAR's `answered` response). `decision` is read from the answer when possible, never invented. */
  looseObject({
    kind: k('app_answered'), requestId: Id,
    by: z.literal('auto').optional(),
    decision: z.enum(['allow_once', 'allow_always', 'deny', 'cancelled', 'unknown']).optional(),
    optionId: Id.optional(),
  }),
  looseObject({ kind: k('app_request_cancelled'), requestId: Id }),
  // lifecycle
  looseObject({ kind: k('released'), reason: z.enum(['abort_fallback', 'dispose']), nativeTurnMayContinue: z.boolean(), workStartedAfterCleanupMayContinue: z.boolean() }),
  looseObject({ kind: k('exited'), code: z.number().int().nullable(), reason: ShortText.optional() }),
  // ── hub kinds ──
  /** hub: a human/Chief answered an app_request (recorded so reload shows the same history). */
  looseObject({
    kind: k('app_resolved'), requestId: Id, by: z.enum(['user', 'chief', 'timeout']),
    decision: ApprovalDecisionSchema.optional(), optionId: Id.optional(), answers: z.record(z.string(), z.string()).optional(),
    /** The user's reply that went to the engine with the decision (only when the engine took it natively). */
    message: z.string().max(8_000).optional(),
  }),
  /**
   * hub: a document was written (commit / revert). Appended to the timeline of the writer's session through the normal append path, so it has a durable
   * `seq` and a client that missed it gets it from `events.after`. `change` follows document_revisions.change_type; `session` is the writer's session label.
   */
  looseObject({
    kind: k('doc_written'), path: z.string().min(1).max(512), revision: z.number().int().min(1), changesetId: Id,
    change: z.enum(['create', 'update', 'delete', 'revert']), session: Id.optional(),
  }),
  looseObject({ kind: k('state_changed'), state: SessionStateSchema, workingMode: WorkingModeSchema.optional() }),
  looseObject({ kind: k('plan'), entries: z.array(PlanEntrySchema).max(200) }),
  /** hub: a complete message (legacy ChatMsg rows, Chief cards). */
  looseObject({
    kind: k('message'), id: Id, role: z.enum(['user', 'agent']), text: LongText, agentId: Id.optional(), from: z.enum(['you', 'chief']).optional(),
    result: z.boolean().optional(), card: Json.optional(), executedOn: Json.optional(),
  }),
  looseObject({ kind: k('text_end'), id: Id }),
  looseObject({ kind: k('result_marked'), messageId: Id, on: z.boolean() }),
  looseObject({ kind: k('notice'), tone: z.enum(['info', 'warn', 'error']), code: z.string().max(100).optional(), text: ShortText.optional(), details: Json.optional() }),
  /** Adaptive commands/modes discovery update pushed by a runtime or node. */
  looseObject({ kind: k('commands_updated'), commands: z.array(SlashCommandDeclSchema).max(500), modes: z.array(AgentModeDeclSchema).max(64).optional() }),
  /** Session mode / plan mode / permission mode transition pushed by a runtime or node. */
  looseObject({ kind: k('mode_changed'), planMode: z.boolean().optional(), modeId: z.string().min(1).max(120).optional(), permissionMode: z.enum(['read', 'write', 'full']).optional(), reason: ShortText.optional() }),
  /** Result of executing a `/` command inside a session. */
  looseObject({ kind: k('command_result'), command: z.string().min(1).max(200), args: z.string().max(100_000).optional(), ok: z.boolean(), output: LongText.optional(), error: ShortText.optional(), planMode: z.boolean().optional(), modeId: z.string().min(1).max(120).optional() }),
  /** An OAR event kind this version does not know; kept verbatim so nothing is lost (fromOar). */
  looseObject({ kind: k('unknown_runtime_event'), originalKind: z.string().max(100), raw: Json }),
] as const

export const EventBodySchema = z.discriminatedUnion('kind', EVENT_BODY_SCHEMAS)
export type EventBody = z.infer<typeof EventBodySchema>
export type EventKind = EventBody['kind']
export const EVENT_KINDS: readonly EventKind[] = EVENT_BODY_SCHEMAS.map((s) => s.shape.kind.value)

// ── envelope ──────────────────────────────────────────────────────────────────────────────────────────────────────
/** Where the event came from in the producing stream (OAR record seq; several events of one frame share `seq`, `index` orders them). */
export const EventSourceSchema = looseObject({ streamId: Id.optional(), seq: Seq, index: z.number().int().min(0).optional() })
export type EventSource = z.infer<typeof EventSourceSchema>

const envelopeFields = {
  sessionId: Id,
  /** Sub-agent lineage; `[]` = root agent. Identity of a tool call is the composite (agentPath, callId). */
  agentPath: AgentPath,
  receivedAt: EpochMs,
  spanId: Id.optional(),
  source: EventSourceSchema.optional(),
  /** Frame was trimmed by OAR `retainedBytes`: tool input/output may be missing. */
  elided: z.literal(true).optional(),
}
/** Envelope of an event that has not been given its durable seq yet (what mappers and device nodes produce). */
export const DraftEnvelopeSchema = looseObject(envelopeFields)
export const EventEnvelopeSchema = looseObject({
  ...envelopeFields,
  seq: Seq,
  /** Optional first durable seq included when a transport coalesced adjacent same-item deltas into `[coalescedFromSeq..seq]`. */
  coalescedFromSeq: Seq.optional(),
})
export type DraftEnvelope = z.infer<typeof DraftEnvelopeSchema>
export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>

/**
 * Each kind's schema is extended with the envelope fields (not intersected: intersections cannot merge normalised values such
 * as the failure-class fallback). The exported schemas are typed as `ZodType<SessionEvent...>` because `.map` loses the tuple type.
 */
const withEnvelope = (shape: typeof envelopeFields & { seq?: typeof Seq; coalescedFromSeq?: z.ZodOptional<typeof Seq> }) =>
  z.discriminatedUnion('kind', EVENT_BODY_SCHEMAS.map((s) => s.extend(shape)) as unknown as typeof EVENT_BODY_SCHEMAS)
export const SessionEventDraftSchema = withEnvelope(envelopeFields) as unknown as z.ZodType<EventBody & DraftEnvelope>
export const SessionEventSchema = withEnvelope({ ...envelopeFields, seq: Seq, coalescedFromSeq: Seq.optional() }) as unknown as z.ZodType<EventBody & EventEnvelope>
/** Event as produced by a mapper/device, before the writer assigns `seq`. */
export type SessionEventDraft = EventBody & DraftEnvelope
/** Durable event: body + envelope with `seq`. */
export type SessionEvent = EventBody & EventEnvelope

/** Assign the durable seq to a draft (pure). */
export function sealEvent(draft: SessionEventDraft, seq: number): SessionEvent {
  return { ...draft, seq } as SessionEvent
}

export type DecodedEvent =
  | { ok: true; known: true; event: SessionEvent }
  | { ok: true; known: false; kind: string; envelope: EventEnvelope; raw: Record<string, unknown> }
  | { ok: false; error: z.ZodError }

/**
 * Tolerant decode (version.ts rule 3): a malformed *known* kind is an error; an *unknown* kind with a valid envelope is
 * returned as `known:false` so callers can store/forward it and skip it for display.
 */
export function decodeSessionEvent(input: unknown): DecodedEvent {
  const env = EventEnvelopeSchema.safeParse(input)
  if (!env.success) return { ok: false, error: env.error }
  const kind = (input as { kind?: unknown }).kind
  if (typeof kind !== 'string') {
    return { ok: false, error: new z.ZodError([{ code: 'custom', path: ['kind'], message: 'kind must be a string', input: kind }]) }
  }
  if (!(EVENT_KINDS as readonly string[]).includes(kind)) {
    return { ok: true, known: false, kind, envelope: env.data, raw: input as Record<string, unknown> }
  }
  const parsed = SessionEventSchema.safeParse(input)
  return parsed.success ? { ok: true, known: true, event: parsed.data } : { ok: false, error: parsed.error }
}
