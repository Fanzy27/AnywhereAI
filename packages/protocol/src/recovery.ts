/**
 * Cursor recovery, snapshot and history pagination.
 * Adapted from Agents-Anywhere (Apache-2.0): contracts/protocol/1.1 event-recovery-response (`cursor` `seq:N`,
 * `nextCursor`, `snapshotRequired`, `serverTime`) and session-snapshot-response; docs/api/realtime.md and
 * docs/session-cache.md for the rules; changes: Zod, `asOfSeq` watermark, explicit `snapshotRequired.reason`, our event model.
 *
 * Rules (normative):
 *  - A gap in seq does NOT by itself require a snapshot; `events.after` replays what exists.
 *  - `snapshotRequired` only when recovery is impossible: after > current, after < resetSeq, unstable read, too many events.
 *  - History pages (`beforeOrderSeq`) never advance the live cursor. orderSeq == event `seq` in our model.
 *  - A snapshot is consistent as of `asOfSeq`; live events with seq > asOfSeq apply on top.
 */
import { z } from 'zod'
import { looseObject, Id, Seq, EpochMs, Cursor } from './common.ts'
import { LIMITS } from './limits.ts'
import { SessionEventSchema, AppQuestionSchema } from './events.ts'
import { SessionMetaSchema } from './session.ts'
import { SessionQueueStateSchema } from './deliver.ts'

export const SnapshotRequiredReasonSchema = z.enum(['after_beyond_current', 'before_reset', 'unstable_read', 'too_many_events', 'session_reset'])
export type SnapshotRequiredReason = z.infer<typeof SnapshotRequiredReasonSchema>

const pageLimit = z.number().int().min(1).max(LIMITS.maxPageEvents)

export const EventsAfterRequestSchema = looseObject({
  sessionId: Id,
  after: Cursor,
  limit: pageLimit.default(LIMITS.defaultPageEvents),
  /** Optional client-known timeline generation; mismatch triggers `snapshotRequired: true, reason: 'session_reset'`. */
  timelineRev: z.number().int().min(0).optional(),
})
export type EventsAfterRequest = z.infer<typeof EventsAfterRequestSchema>

export const EventsAfterResponseSchema = looseObject({
  sessionId: Id,
  events: z.array(SessionEventSchema).max(LIMITS.maxPageEvents),
  /** Cursor to resume from (= last returned seq, or the request cursor when none). */
  nextCursor: Cursor,
  /** More events exist after `nextCursor`; call again. */
  hasMore: z.boolean(),
  /** Highest durable seq at read time. */
  asOfSeq: Seq,
  snapshotRequired: z.boolean().default(false),
  snapshotRequiredReason: SnapshotRequiredReasonSchema.optional(),
  serverTime: EpochMs,
  /** Replayed even when `after == asOfSeq`, because they do not advance seq. */
  queue: SessionQueueStateSchema.optional(),
})
export type EventsAfterResponse = z.infer<typeof EventsAfterResponseSchema>

export const SnapshotRequestSchema = looseObject({ sessionId: Id, limit: pageLimit.default(LIMITS.defaultPageEvents) })
/** Summary of a pending app_request exposed in snapshots so a client joining after the request was raised can render and answer it. */
export const PendingRequestSummarySchema = looseObject({
  id: Id,
  /** 'approval' | 'question' | unknown subtypes kept as-is */
  kind: z.string().max(200),
  options: z.array(looseObject({ id: Id, kind: z.string().max(100), name: z.string().max(500) })).max(20).optional(),
  questions: z.array(AppQuestionSchema.extend({ options: AppQuestionSchema.shape.options.default([]) })).max(50).optional(),
  action: z.string().max(4000).optional(),
  detail: z.string().max(4000).optional(),
  persistent: z.boolean().optional(),
})
export type PendingRequestSummary = z.infer<typeof PendingRequestSummarySchema>

export const SnapshotResponseSchema = looseObject({
  session: SessionMetaSchema,
  /** Watermark: the snapshot reflects every event with seq <= asOfSeq. */
  asOfSeq: Seq,
  cursor: Cursor,
  /** Latest window of events (ascending seq). */
  events: z.array(SessionEventSchema).max(LIMITS.maxPageEvents),
  hasMoreBefore: z.boolean(),
  /** seq of the oldest event in `events`; use as `beforeOrderSeq` to page back. */
  oldestOrderSeq: Seq.nullable(),
  queue: SessionQueueStateSchema.optional(),
  /** app_request ids still waiting for an answer as of asOfSeq (kept for backward compat). */
  pendingRequests: z.array(Id).max(100).optional(),
  /** Richer summaries of pending app_requests (id + kind + options/questions) so clients can render and answer after joining. */
  pendingRequestDetails: z.array(PendingRequestSummarySchema).max(100).optional(),
  serverTime: EpochMs,
})
export type SnapshotResponse = z.infer<typeof SnapshotResponseSchema>

export const HistoryRequestSchema = looseObject({ sessionId: Id, beforeOrderSeq: Seq, limit: pageLimit.default(LIMITS.defaultPageEvents) })
export const HistoryResponseSchema = looseObject({
  sessionId: Id,
  /** Ascending seq. */
  events: z.array(SessionEventSchema).max(LIMITS.maxPageEvents),
  hasMore: z.boolean(),
  /** Pass as the next `beforeOrderSeq`; null when the start of the session was reached. */
  nextBeforeOrderSeq: Seq.nullable(),
  /** History reading never moves the live cursor. */
  cursorAdvance: z.literal('none').default('none'),
})
