/**
 * Input delivery / queue types. Semantics: OAR `Session.deliver(input,{when,origin})` (oar docs/spec/conversation.md,
 * Apache-2.0) and the server-owned queue state of Agents-Anywhere (docs/api/session-message-queue.md, Apache-2.0:
 * full-state `revision`, idempotent `clientMessageId`, cap 20). Re-declared in Zod; no copied code.
 */
import { z } from 'zod'
import { looseObject, Id, Uuid, LongText, Seq, EpochMs } from './common.ts'
import { InputOriginSchema } from './events.ts'
export { ATTACHMENT_LIMITS } from './limits.ts'

/** When to deliver: now (idle→prompt, running→steer, no steer→queue) | after_turn | when_idle | interrupt (steer, else bounded abort+merge). */
export const DeliverWhenSchema = z.enum(['now', 'after_turn', 'when_idle', 'interrupt'])
export type DeliverWhen = z.infer<typeof DeliverWhenSchema>

export const InputAttachmentSchema = looseObject({
  id: Id, name: z.string().max(500), kind: z.enum(['image', 'file', 'paste']),
  mediaType: z.string().max(100).optional(), size: z.number().min(0).optional(),
  /** Hub-side blob reference; the node fetches it. Inline data is not allowed on the wire. */
  ref: z.string().max(2_000).optional(),
})
export type InputAttachment = z.infer<typeof InputAttachmentSchema>

export const DeliverParamsSchema = looseObject({
  sessionId: Id,
  /** UUID; retries of one logical input MUST reuse it (OAR rule). */
  inputId: Uuid,
  text: LongText,
  attachments: z.array(InputAttachmentSchema).max(50).optional(),
  when: DeliverWhenSchema.default('now'),
  /** Recorded in the request only (not sent to the runtime); UI uses it to tell typed from injected input. */
  origin: InputOriginSchema.optional(),
  /** Idempotency of the outer call (same key + same params => one delivery). */
  clientMessageId: Id.optional(),
})
export type DeliverParams = z.infer<typeof DeliverParamsSchema>

/** Where the input landed. `rejected` carries OAR's code/reason; the caller still owns the input. */
export const DeliverResultSchema = looseObject({
  sessionId: Id,
  inputId: Uuid,
  landed: z.enum(['prompt', 'steer', 'queue', 'rejected']),
  queued: z.boolean(),
  /** OAR rejection code (`busy`, `unsupported`, `runtime_exited`, ...), only when landed = rejected. */
  code: z.string().max(60).optional(),
  reason: z.string().max(4_000).optional(),
  ledgerId: Id.optional(),
})
export type DeliverResult = z.infer<typeof DeliverResultSchema>

export const QUEUE_LIMIT = 20

export const QueueItemSchema = looseObject({
  inputId: Uuid,
  clientMessageId: Id.optional(),
  status: z.enum(['queued', 'sending', 'failed']),
  position: z.number().int().min(0),
  when: DeliverWhenSchema.optional(),
  origin: InputOriginSchema.optional(),
  interruptRequested: z.boolean().optional(),
  /** First chars only; full text lives in the event log. */
  preview: z.string().max(400).optional(),
  enqueuedAt: EpochMs.optional(),
  /** `queue_dispatch_unknown`: crashed while sending; never auto-resent (dev-standards §4.7). */
  failure: z.string().max(100).optional(),
})
/** Whole queue, pushed in full; clients keep the highest `revision` (no separate seq, resent on recovery). */
export const SessionQueueStateSchema = looseObject({ sessionId: Id, revision: Seq, items: z.array(QueueItemSchema).max(QUEUE_LIMIT) })
export type SessionQueueState = z.infer<typeof SessionQueueStateSchema>

/** Withdraw a held input (OAR `withdraw`): accepted only if not yet sent. */
export const WithdrawParamsSchema = looseObject({ sessionId: Id, inputId: Uuid })
export const WithdrawResultSchema = looseObject({
  withdrawn: z.boolean(),
  code: z.string().max(60).optional(),
  queue: SessionQueueStateSchema.optional(),
})

/** Edit a still-queued input's text (`node.session.queue_edit`): accepted only while still queued. */
export const QueueEditParamsSchema = looseObject({ sessionId: Id, inputId: Uuid, text: LongText.min(1) })
export type QueueEditParams = z.infer<typeof QueueEditParamsSchema>
export const QueueEditResultSchema = looseObject({
  updated: z.boolean(),
  code: z.string().max(60).optional(),
  queue: SessionQueueStateSchema.optional(),
})
export type QueueEditResult = z.infer<typeof QueueEditResultSchema>

/** Immediately promote a still-queued input (`node.session.queue_steer`): prompt if idle, else steer if supported. */
export const QueueSteerParamsSchema = looseObject({ sessionId: Id, inputId: Uuid })
export type QueueSteerParams = z.infer<typeof QueueSteerParamsSchema>
export const QueueSteerResultSchema = looseObject({
  steered: z.boolean(),
  landed: z.enum(['prompt', 'steer']).optional(),
  code: z.string().max(60).optional(),
  queue: SessionQueueStateSchema.optional(),
})
export type QueueSteerResult = z.infer<typeof QueueSteerResultSchema>
