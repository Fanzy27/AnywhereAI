/**
 * Directory write lease (sessions.md §3 rule 2; node is the final arbiter, `node.lease.*`). Own work.
 * Failure is reported with error code E_WRITE_LEASE_TAKEN and `details` = LeaseTakenDetails (never pre-empt).
 */
import { z } from 'zod'
import { looseObject, Id, EpochMs } from './common.ts'

export const LeaseSchema = looseObject({
  leaseId: Id,
  deviceId: Id,
  /** Normalised absolute directory on the device. */
  cwd: z.string().min(1).max(4_096),
  sessionId: Id,
  acquiredAt: EpochMs,
  /** Absent = held until the session is archived or the lease is released. */
  expiresAt: EpochMs.optional(),
})
export type Lease = z.infer<typeof LeaseSchema>

export const LeaseAcquireParamsSchema = looseObject({ cwd: z.string().min(1).max(4_096), sessionId: Id, ttlMs: z.number().int().min(1_000).optional() })
export const LeaseAcquireResultSchema = looseObject({ lease: LeaseSchema })
export const LeaseReleaseParamsSchema = looseObject({
  leaseId: Id.optional(), sessionId: Id.optional(), reason: z.enum(['archived', 'manual', 'expired', 'session_ended']),
}).refine((v) => v.leaseId !== undefined || v.sessionId !== undefined, 'leaseId or sessionId required')
export const LeaseReleaseResultSchema = looseObject({ released: z.boolean() })

export const LeaseTakenDetailsSchema = looseObject({ holder: looseObject({ sessionId: Id, title: z.string().max(500).optional(), leaseId: Id.optional() }) })
export type LeaseTakenDetails = z.infer<typeof LeaseTakenDetailsSchema>
