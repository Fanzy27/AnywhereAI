/**
 * Session digest ledger types (super-agent-tools.md §3). Own work, derived from the SQL model in that design doc.
 * Digest records only the final reply of each turn; intermediate trajectory is never stored here.
 */
import { z } from 'zod'
import { looseObject, Id, EpochMs, Seq } from './common.ts'
import { LIMITS } from './limits.ts'
import { SessionPrivacySchema, SessionStateSchema, StartedBySchema } from './session.ts'

export const DigestStateSchema = z.enum(['fresh', 'stale', 'degraded'])
export const TurnOutcomeLabelSchema = z.enum(['done', 'stopped', 'failed', 'interrupted', 'waiting_user'])
const L = LIMITS.digest

export const DigestEntrySchema = looseObject({
  sessionId: Id,
  /** Turn ordinal within the session; (sessionId, turn) is the idempotency key. */
  turn: z.number().int().min(0),
  /** Engine turn id / event seq range for transcript lookback. */
  turnRef: looseObject({ fromSeq: Seq.optional(), toSeq: Seq.optional(), engineTurnId: z.string().max(200).optional() }).optional(),
  /** `you` | `chief` | `agent:<id>` | `automation` | `notification` */
  queryOrigin: z.string().max(200).optional(),
  queryText: z.string().max(L.queryText * 4).optional(),
  querySummary: z.string().max(L.querySummary * 4).optional(),
  replyText: z.string().max(L.replyText * 4),
  replySummary: z.string().max(L.replySummary * 4).optional(),
  replyLen: z.number().int().min(0),
  replyTruncated: z.boolean(),
  outcome: TurnOutcomeLabelSchema,
  filesTouched: looseObject({ paths: z.array(z.string().max(4_096)).max(20), total: z.number().int().min(0) }).optional(),
  toolsUsed: z.record(z.string(), z.number().int().min(0)).optional(),
  startedAt: EpochMs.optional(),
  endedAt: EpochMs.optional(),
  tokens: looseObject({ in: z.number().min(0), out: z.number().min(0) }).optional(),
  redacted: z.boolean().optional(),
})
export type DigestEntry = z.infer<typeof DigestEntrySchema>

export const DigestHeadSchema = looseObject({
  sessionId: Id,
  agentId: Id,
  deviceId: Id.nullable().optional(),
  engineRef: z.string().max(500).optional(),
  cwd: z.string().max(4_096).optional(),
  title: z.string().max(500).optional(),
  startedBy: StartedBySchema.optional(),
  taskId: Id.optional(),
  projectId: Id.nullable().optional(),
  privacy: SessionPrivacySchema,
  state: SessionStateSchema.optional(),
  turnCount: z.number().int().min(0),
  rollingSummary: z.string().max(L.rollingSummary * 4).optional(),
  topics: z.array(z.string().max(100)).max(8).optional(),
  lastTurnAt: EpochMs.optional(),
  /** Highest event seq already ingested (idempotency / gap repair). */
  lastEventSeq: Seq,
  digestState: DigestStateSchema,
})
export type DigestHead = z.infer<typeof DigestHeadSchema>

/** `node.session.digest_pull`: hub → device, back-fill turns after `sinceSeq` (sets digestState=degraded until complete). */
export const DigestPullParamsSchema = looseObject({ sessionId: Id.optional(), sinceSeq: Seq, limit: z.number().int().min(1).max(200).optional() })
export const DigestPullResultSchema = looseObject({ entries: z.array(DigestEntrySchema).max(200), throughSeq: Seq, hasMore: z.boolean() })

/** Hub-side digest push from a device (`core.digest.push`). */
export const DigestPushParamsSchema = looseObject({ head: DigestHeadSchema.optional(), entries: z.array(DigestEntrySchema).max(200) })

export const AgentDigestQuerySchema = looseObject({
  session: Id.optional(), agent: Id.optional(), cwd: z.string().max(4_096).optional(), task: Id.optional(), topic: z.string().max(200).optional(),
  state: SessionStateSchema.optional(), since: EpochMs.optional(), limit: z.number().int().min(1).max(50).default(10),
  detail: z.enum(['head', 'entries', 'full']).default('entries'),
})
export type AgentDigestQuery = z.infer<typeof AgentDigestQuerySchema>
