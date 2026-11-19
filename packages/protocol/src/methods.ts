/**
 * Method catalogue: which request/notification methods exist, their direction, auth need and param/result schemas.
 * Own design. Method set follows sessions.md §5 and super-agent-tools.md §6.3.
 * `core.*` = device → hub, `node.*` = hub → device. A node only executes tools it declared in `NodeHello.tools` and
 * never runs a hub-supplied command line (dev-standards §2).
 */
import { z } from 'zod'
import { looseObject, Id, Seq, EpochMs, Json, JsonObject, LongText } from './common.ts'
import { NodeHelloSchema } from './node-hello.ts'
import { SessionMetaSchema } from './session.ts'
import { SessionEventDraftSchema } from './events.ts'
import { SessionQueueStateSchema, DeliverParamsSchema, DeliverResultSchema, WithdrawParamsSchema, WithdrawResultSchema } from './deliver.ts'
import { LeaseAcquireParamsSchema, LeaseAcquireResultSchema, LeaseReleaseParamsSchema, LeaseReleaseResultSchema } from './lease.ts'
import { DigestPullParamsSchema, DigestPullResultSchema, DigestPushParamsSchema } from './digest.ts'
import { PairParamsSchema, PairResultSchema, HelloParamsSchema, HelloResultSchema, PairingCreateParamsSchema, PairingCreateResultSchema, AuthRevokedParamsSchema } from './handshake.ts'
import { PresenceSchema, AskModeSchema } from './node-hello.ts'
import { LIMITS } from './limits.ts'
import { EventsAfterRequestSchema, EventsAfterResponseSchema } from './recovery.ts'

// ── event ingestion ────────────────────────────────────────────────────────────────────────────────────────────────
/** Every appended draft MUST carry `source` so replays after a reconnect are de-duplicated by (streamId, source.seq, source.index). */
const AppendDraft = SessionEventDraftSchema.refine((e) => e.source !== undefined, { message: 'source is required for appended events', path: ['source'] })
export const EventsAppendParamsSchema = looseObject({ sessionId: Id, events: z.array(AppendDraft).min(1).max(LIMITS.maxBatchEvents) })
export const EventsAppendResultSchema = looseObject({
  /** Highest durable seq after this batch. */
  lastSeq: Seq,
  accepted: z.number().int().min(0),
  /** Already stored (idempotent replay), skipped. */
  duplicates: z.number().int().min(0),
})

// ── session operations (hub → device) ────────────────────────────────────────────────────────────────────────────
export const SessionListParamsSchema = looseObject({ agentId: Id, cwd: z.string().max(4_096).optional(), cursor: z.string().max(500).optional(), limit: z.number().int().min(1).max(200).default(50) })
export const SessionListResultSchema = looseObject({ sessions: z.array(SessionMetaSchema).max(200), nextCursor: z.string().max(500).optional() })

export const SessionOpenParamsSchema = looseObject({
  agentId: Id, mode: z.enum(['new', 'resume', 'attach']), cwd: z.string().max(4_096).optional(), title: z.string().max(500).optional(),
  writes: z.boolean().default(false), taskId: Id.optional(), engineRef: z.string().max(500).optional(), sessionId: Id.optional(),
  startedBy: z.enum(['you', 'chief', 'device']).optional(),
})
export const SessionOpenResultSchema = looseObject({ session: SessionMetaSchema, engineRef: z.string().max(500).optional() })

export const SessionStopParamsSchema = looseObject({ sessionId: Id, dropQueue: z.boolean().default(false), reason: z.string().max(500).optional() })
export const SessionStopResultSchema = looseObject({ stopped: z.boolean(), droppedInputs: z.number().int().min(0) })

export const SessionArchiveParamsSchema = looseObject({ sessionId: Id })
export const SessionArchiveResultSchema = looseObject({ archived: z.boolean() })

/** Answer a pending `app_request`. Whether the runtime can receive a human answer is an adapter capability; otherwise E_UNSUPPORTED_METHOD-like details. */
export const SessionAnswerParamsSchema = looseObject({
  sessionId: Id, requestId: Id, by: z.enum(['user', 'chief']),
  decision: z.enum(['allow_once', 'allow_always', 'deny']).optional(), optionId: Id.optional(), answers: z.record(z.string(), z.string()).optional(),
})
export const SessionAnswerResultSchema = looseObject({ accepted: z.boolean() })

export const SessionForkParamsSchema = looseObject({ sessionId: Id, boundary: z.enum(['last_turn_end', 'now']).default('last_turn_end'), writes: z.literal(false).default(false) })
export const SessionForkResultSchema = looseObject({ forkRef: Id })
export const BasedOnSchema = looseObject({ turn: z.number().int().min(0), asOf: EpochMs, includesInflight: z.boolean() })
export const SessionAskParamsSchema = looseObject({
  sessionId: Id, forkRef: Id.optional(), question: z.string().min(1).max(20_000), mode: AskModeSchema,
  timeoutMs: z.number().int().min(1_000).max(600_000).default(90_000), maxReplyChars: z.number().int().min(1).max(20_000).default(2_000), allowTools: z.boolean().default(false),
})
export const SessionAskResultSchema = looseObject({ answer: LongText, modeUsed: AskModeSchema, basedOn: BasedOnSchema, forkRef: Id.optional() })

export const SessionTranscriptParamsSchema = looseObject({
  sessionId: Id, tail: z.number().int().min(1).max(500).optional(), fromSeq: Seq.optional(), toSeq: Seq.optional(),
  includeTools: z.boolean().default(false), maxChars: z.number().int().min(100).max(200_000).default(6_000),
})
export const SessionTranscriptResultSchema = looseObject({ events: z.array(z.json()).max(LIMITS.maxPageEvents), truncated: z.boolean() })

export const ToolCallParamsSchema = looseObject({ tool: z.string().min(1).max(100), args: JsonObject, requestId: Id })
export const ToolCallResultSchema = looseObject({ result: Json.optional() })

// ── misc ──────────────────────────────────────────────────────────────────────────────────────────────────────────
export const PingParamsSchema = looseObject({ t: EpochMs.optional() })
export const PingResultSchema = looseObject({ t: EpochMs.optional(), serverTime: EpochMs })
export const NodeUpdateParamsSchema = looseObject({ node: NodeHelloSchema })
export const NodeUpdateResultSchema = looseObject({ revision: Seq })
export const SessionUpsertParamsSchema = looseObject({ session: SessionMetaSchema })
export const SessionUpsertResultSchema = looseObject({ session: SessionMetaSchema })
export const SessionsSyncParamsSchema = looseObject({ agentId: Id, sessions: z.array(SessionMetaSchema).max(500), complete: z.boolean().default(false) })
export const SessionsSyncResultSchema = looseObject({ count: z.number().int().min(0) })
export const DigestPushResultSchema = looseObject({ accepted: z.number().int().min(0) })
export const HubClosingParamsSchema = looseObject({ reason: z.string().max(200), reconnectAfterMs: z.number().int().min(0).optional() })

export type Direction = 'device_to_hub' | 'hub_to_device'
export interface MethodSpec {
  readonly direction: Direction
  readonly params: z.ZodType
  readonly result: z.ZodType
  /** Needs an authenticated connection (everything except pairing and the first hello). */
  readonly auth: 'none' | 'device'
  /** Has external side effects: after a disconnect the outcome is "unverified" (E_OUTCOME_UNKNOWN), never auto-retried. */
  readonly sideEffects: boolean
}
const m = <P extends z.ZodType, R extends z.ZodType>(direction: Direction, params: P, result: R, auth: MethodSpec['auth'], sideEffects: boolean) => ({ direction, params, result, auth, sideEffects })

export const METHODS = {
  // device → hub
  'core.pair': m('device_to_hub', PairParamsSchema, PairResultSchema, 'none', false),
  'core.hello': m('device_to_hub', HelloParamsSchema, HelloResultSchema, 'none', false),
  'core.ping': m('device_to_hub', PingParamsSchema, PingResultSchema, 'device', false),
  'core.pairing.create': m('device_to_hub', PairingCreateParamsSchema, PairingCreateResultSchema, 'device', true),
  'core.node.update': m('device_to_hub', NodeUpdateParamsSchema, NodeUpdateResultSchema, 'device', false),
  'core.events.append': m('device_to_hub', EventsAppendParamsSchema, EventsAppendResultSchema, 'device', false),
  'core.events.after': m('device_to_hub', EventsAfterRequestSchema, EventsAfterResponseSchema, 'device', false),
  'core.session.upsert': m('device_to_hub', SessionUpsertParamsSchema, SessionUpsertResultSchema, 'device', false),
  'core.sessions.sync': m('device_to_hub', SessionsSyncParamsSchema, SessionsSyncResultSchema, 'device', false),
  'core.digest.push': m('device_to_hub', DigestPushParamsSchema, DigestPushResultSchema, 'device', false),
  // hub → device
  'node.ping': m('hub_to_device', PingParamsSchema, PingResultSchema, 'device', false),
  'node.session.list': m('hub_to_device', SessionListParamsSchema, SessionListResultSchema, 'device', false),
  'node.session.open': m('hub_to_device', SessionOpenParamsSchema, SessionOpenResultSchema, 'device', true),
  'node.session.send': m('hub_to_device', DeliverParamsSchema, DeliverResultSchema, 'device', true),
  'node.session.withdraw': m('hub_to_device', WithdrawParamsSchema, WithdrawResultSchema, 'device', true),
  'node.session.answer': m('hub_to_device', SessionAnswerParamsSchema, SessionAnswerResultSchema, 'device', true),
  'node.session.stop': m('hub_to_device', SessionStopParamsSchema, SessionStopResultSchema, 'device', true),
  'node.session.archive': m('hub_to_device', SessionArchiveParamsSchema, SessionArchiveResultSchema, 'device', true),
  'node.session.fork': m('hub_to_device', SessionForkParamsSchema, SessionForkResultSchema, 'device', true),
  'node.session.ask': m('hub_to_device', SessionAskParamsSchema, SessionAskResultSchema, 'device', false),
  'node.session.transcript': m('hub_to_device', SessionTranscriptParamsSchema, SessionTranscriptResultSchema, 'device', false),
  'node.session.digest_pull': m('hub_to_device', DigestPullParamsSchema, DigestPullResultSchema, 'device', false),
  'node.lease.acquire': m('hub_to_device', LeaseAcquireParamsSchema, LeaseAcquireResultSchema, 'device', true),
  'node.lease.release': m('hub_to_device', LeaseReleaseParamsSchema, LeaseReleaseResultSchema, 'device', true),
  'node.tool.call': m('hub_to_device', ToolCallParamsSchema, ToolCallResultSchema, 'device', true),
} as const satisfies Record<string, MethodSpec>
export type MethodName = keyof typeof METHODS
export const METHOD_NAMES = Object.keys(METHODS) as MethodName[]
export type ParamsOf<M extends MethodName> = z.infer<(typeof METHODS)[M]['params']>
export type ResultOf<M extends MethodName> = z.infer<(typeof METHODS)[M]['result']>
export function isKnownMethod(name: string): name is MethodName { return Object.hasOwn(METHODS, name) }

export const NOTIFICATIONS = {
  'core.presence.update': { direction: 'device_to_hub', params: looseObject({ presence: PresenceSchema }) },
  'core.queue.update': { direction: 'device_to_hub', params: SessionQueueStateSchema },
  'node.auth.revoked': { direction: 'hub_to_device', params: AuthRevokedParamsSchema },
  'node.hub.closing': { direction: 'hub_to_device', params: HubClosingParamsSchema },
} as const satisfies Record<string, { direction: Direction; params: z.ZodType }>
export type NotificationName = keyof typeof NOTIFICATIONS
export function isKnownNotification(name: string): name is NotificationName { return Object.hasOwn(NOTIFICATIONS, name) }
