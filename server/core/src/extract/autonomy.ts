/**
 * Honest autonomy calibration, per-source policy view, and Agent x Device permission matrix summary. Own work.
 */
import type { ExtractionPolicy, PermissionTier, PolicyRule } from '@anywhereai/protocol'
import { PolicyLevel } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Config } from '../config.ts'
import type { Hub } from '../hub/hub.ts'
import { buildPermissionsMatrix, type PermissionsMatrixDevice } from '../kernel/permissions.ts'

export interface AutonomySummary {
  windowDays: number
  sourcesPluginEnabled: boolean
  calibration: {
    reviewedTotal: number
    approvedCount: number
    approvalRate: number | null
    autoAppliedCount: number
    autoUndoneCount: number
    acceptancesAccepted: number
    acceptancesRejected: number
  }
  sources: Array<{
    sourceId: string
    name: string
    kind: string
    paused: boolean
    cloudAnalysis: boolean
    policy: ExtractionPolicy & { dailyCap: number }
  }>
  devices: PermissionsMatrixDevice[]
}

const parseLevel = (v: string | undefined): ExtractionPolicy['defaultLevel'] =>
  v && PolicyLevel.safeParse(v).success ? (v as ExtractionPolicy['defaultLevel']) : 'approve'

export async function buildAutonomySummary(
  db: Db,
  hub: Hub,
  cfg: Config,
  windowDays: number,
  now = Date.now(),
): Promise<AutonomySummary> {
  const cutoff = now - windowDays * 86_400_000
  const sourcesPluginEnabled = hub.plugins.isActiveOrUnbootstrapped('anywhere.sources')
  const inboxPluginEnabled = hub.plugins.isActiveOrUnbootstrapped('anywhere.inbox')

  const candStats = sourcesPluginEnabled
    ? (await db.query<{ approved: number; rejected: number }>(
        `SELECT
           count(*) FILTER (WHERE status IN ('applied','approved') AND decided_by = 'user')::int AS approved,
           count(*) FILTER (WHERE status = 'rejected' AND decided_by = 'user')::int AS rejected
         FROM candidates
         WHERE COALESCE(decided_at, 0) >= $1`,
        [cutoff],
      )).rows[0]
    : { approved: 0, rejected: 0 }

  const propStats = inboxPluginEnabled
    ? (await db.query<{ approved: number; rejected: number }>(
        `SELECT
           count(*) FILTER (WHERE status IN ('approved','dispatched','running','awaiting_acceptance','done','failed'))::int AS approved,
           count(*) FILTER (WHERE status = 'rejected')::int AS rejected
         FROM proposals
         WHERE updated_at >= $1 AND status IN ('approved','dispatched','running','awaiting_acceptance','done','failed','rejected')`,
        [cutoff],
      )).rows[0]
    : { approved: 0, rejected: 0 }

  const accStats = inboxPluginEnabled
    ? (await db.query<{ accepted: number; rejected: number }>(
        `SELECT
           count(*) FILTER (WHERE status = 'accepted' AND decided_by = 'user')::int AS accepted,
           count(*) FILTER (WHERE status = 'rejected' AND decided_by = 'user')::int AS rejected
         FROM acceptances
         WHERE COALESCE(decided_at, 0) >= $1 AND status IN ('accepted','rejected')`,
        [cutoff],
      )).rows[0]
    : { accepted: 0, rejected: 0 }

  const autoStats = sourcesPluginEnabled
    ? (await db.query<{ auto_applied: number; auto_undone: number }>(
        `SELECT
           count(*)::int AS auto_applied,
           count(*) FILTER (WHERE ch.reverted_at IS NOT NULL)::int AS auto_undone
         FROM candidates c
         LEFT JOIN changesets ch ON ch.id = c.applied_changeset_id
         WHERE c.status = 'applied'
           AND c.decided_by = 'system'
           AND COALESCE(c.decided_at, 0) >= $1`,
        [cutoff],
      )).rows[0]
    : { auto_applied: 0, auto_undone: 0 }

  const candApproved = candStats?.approved ?? 0
  const candRejected = candStats?.rejected ?? 0
  const propApproved = propStats?.approved ?? 0
  const propRejected = propStats?.rejected ?? 0
  const accAccepted = accStats?.accepted ?? 0
  const accRejected = accStats?.rejected ?? 0

  const approvedCount = candApproved + propApproved + accAccepted
  const reviewedTotal = approvedCount + candRejected + propRejected + accRejected
  const approvalRate = reviewedTotal > 0 ? Math.round((approvedCount / reviewedTotal) * 100) : null

  const sourceRows = sourcesPluginEnabled
    ? (await db.query<{
        id: string
        name: string
        kind: string
        paused: boolean
        cloud_analysis: boolean
        default_level: string | null
        rules: PolicyRule[] | null
        daily_cap: number | null
        policy_updated_at: number | null
      }>(
        `SELECT s.id, s.name, s.kind, s.paused, s.cloud_analysis,
                p.default_level, p.rules, p.daily_cap, p.updated_at AS policy_updated_at
           FROM information_sources s
           LEFT JOIN extraction_policies p ON p.source_id = s.id
          ORDER BY s.created_at ASC, s.id ASC`,
      )).rows
    : []

  const sources = sourceRows.map((s) => ({
    sourceId: s.id,
    name: s.name,
    kind: s.kind,
    paused: s.paused,
    cloudAnalysis: s.cloud_analysis,
    policy: {
      sourceId: s.id,
      defaultLevel: parseLevel(s.default_level ?? undefined),
      rules: Array.isArray(s.rules) ? s.rules : [],
      dailyCap: typeof s.daily_cap === 'number' ? s.daily_cap : 20,
      ...(s.policy_updated_at !== null && s.policy_updated_at !== undefined ? { updatedAt: Number(s.policy_updated_at) } : {}),
    },
  }))

  const { devices } = await buildPermissionsMatrix(db, hub, cfg)

  return {
    windowDays,
    sourcesPluginEnabled,
    calibration: {
      reviewedTotal,
      approvedCount,
      approvalRate,
      autoAppliedCount: autoStats?.auto_applied ?? 0,
      autoUndoneCount: autoStats?.auto_undone ?? 0,
      acceptancesAccepted: accAccepted,
      acceptancesRejected: accRejected,
    },
    sources,
    devices,
  }
}
