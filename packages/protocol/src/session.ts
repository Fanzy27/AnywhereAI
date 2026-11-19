/** Session metadata (platform/docs/sessions.md §2 + web `Session`). Own work. */
import { z } from 'zod'
import { looseObject, Id, EpochMs, Seq } from './common.ts'

/** Closed state machine (version.ts rule 4): unknown values are rejected. */
export const SessionStateSchema = z.enum(['running', 'waiting_user', 'idle', 'queued', 'archived'])
export type SessionState = z.infer<typeof SessionStateSchema>
export const StartedBySchema = z.enum(['you', 'chief', 'device'])
export const SessionPrivacySchema = z.enum(['normal', 'private', 'sensitive'])
/** `ask-fork` sessions are hub-internal fork sessions for `agent_ask` and are hidden from user lists. */
export const SessionKindSchema = z.enum(['normal', 'ask-fork'])

export const SessionMetaSchema = looseObject({
  id: Id,
  agentId: Id,
  deviceId: Id.nullable().optional(),
  title: z.string().max(500),
  cwd: z.string().max(4_096).optional(),
  /** The engine's own session id, used to resume. */
  engineRef: z.string().max(500).optional(),
  state: SessionStateSchema,
  startedBy: StartedBySchema,
  /** Holds the write lease for `cwd`. */
  writes: z.boolean(),
  taskId: Id.optional(),
  /** Messages waiting for the current turn to finish. */
  queued: z.number().int().min(0).optional(),
  privacy: SessionPrivacySchema.optional(),
  kind: SessionKindSchema.optional(),
  parentSessionId: Id.optional(),
  createdAt: EpochMs.optional(),
  /** Last activity (epoch ms); drives ordering. */
  lastAt: EpochMs.optional(),
  /** Highest durable event seq stored for this session. */
  lastSeq: Seq.optional(),
  /** Number of completed turns. */
  turnCount: z.number().int().min(0).optional(),
})
export type SessionMeta = z.infer<typeof SessionMetaSchema>
