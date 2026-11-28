/**
 * Honest autonomy calibration, per-source policy view, and Agent x Device permission matrix summary. Own work.
 */
import type { ExtractionPolicy, PermissionTier, PolicyRule } from '@anywhereai/protocol'
import { PolicyLevel } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Config } from '../config.ts'
import type { Hub } from '../hub/hub.ts'

export interface AutonomySummary {
  windowDays: number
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
  devices: Array<{
    deviceId: string
    name: string
    platform: string
    online: boolean
    chiefTier: PermissionTier
    agents: Array<{
      agentId: string
      name: string
      kind: string
      tier: PermissionTier
      inherited: boolean
    }>
  }>
}

const parseLevel = (v: string | undefined): ExtractionPolicy['defaultLevel'] =>
  v && PolicyLevel.safeParse(v).success ? (v as ExtractionPolicy['defaultLevel']) : 'approve'

const parseTier = (v: string | undefined, fallback: PermissionTier): PermissionTier =>
  v === 'none' || v === 'read' || v === 'act' ? v : fallback

export async function buildAutonomySummary(
  db: Db,
  hub: Hub,
  cfg: Config,
  windowDays: number,
  now = Date.now(),
): Promise<AutonomySummary> {
  const cutoff = now - windowDays * 86_400_000

  const candStats = (await db.query<{ approved: number; rejected: number }>(
    `SELECT
       count(*) FILTER (WHERE status IN ('applied','approved') AND decided_by = 'user')::int AS approved,
       count(*) FILTER (WHERE status = 'rejected' AND decided_by = 'user')::int AS rejected
     FROM candidates
     WHERE COALESCE(decided_at, 0) >= $1`,
    [cutoff],
  )).rows[0]

  const propStats = (await db.query<{ approved: number; rejected: number }>(
    `SELECT
       count(*) FILTER (WHERE status IN ('approved','dispatched','running','awaiting_acceptance','done','failed'))::int AS approved,
       count(*) FILTER (WHERE status = 'rejected')::int AS rejected
     FROM proposals
     WHERE updated_at >= $1 AND status IN ('approved','dispatched','running','awaiting_acceptance','done','failed','rejected')`,
    [cutoff],
  )).rows[0]

  const accStats = (await db.query<{ accepted: number; rejected: number }>(
    `SELECT
       count(*) FILTER (WHERE status = 'accepted' AND decided_by = 'user')::int AS accepted,
       count(*) FILTER (WHERE status = 'rejected' AND decided_by = 'user')::int AS rejected
     FROM acceptances
     WHERE COALESCE(decided_at, 0) >= $1 AND status IN ('accepted','rejected')`,
    [cutoff],
  )).rows[0]

  const autoStats = (await db.query<{ auto_applied: number; auto_undone: number }>(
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

  const candApproved = candStats?.approved ?? 0
  const candRejected = candStats?.rejected ?? 0
  const propApproved = propStats?.approved ?? 0
  const propRejected = propStats?.rejected ?? 0
  const accAccepted = accStats?.accepted ?? 0
  const accRejected = accStats?.rejected ?? 0

  const approvedCount = candApproved + propApproved + accAccepted
  const reviewedTotal = approvedCount + candRejected + propRejected + accRejected
  const approvalRate = reviewedTotal > 0 ? Math.round((approvedCount / reviewedTotal) * 100) : null

  const sourceRows = (await db.query<{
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

  const devRows = (await db.query<{
    id: string
    name: string
    platform: string
    info: { internal?: boolean } | null
    node_hello: { agents?: Array<{ id: string; name?: string; kind: string }> } | null
    has_device_token: boolean
    has_user_client_token: boolean
    has_agent_token: boolean
    chief_tier: string | null
  }>(
    `SELECT d.id, d.name, d.platform, d.info, d.node_hello,
            COALESCE(BOOL_OR(t.role = 'device'), false) AS has_device_token,
            COALESCE(BOOL_OR(t.role = 'client' AND NOT COALESCE(t.agent_scope, false)), false) AS has_user_client_token,
            COALESCE(BOOL_OR(COALESCE(t.agent_scope, false)), false) AS has_agent_token,
            dat.tier AS chief_tier
       FROM devices d
       LEFT JOIN device_tokens t ON t.device_id = d.id
       LEFT JOIN device_agent_tier dat ON dat.device_id = d.id
      WHERE d.revoked_at IS NULL
      GROUP BY d.id, dat.tier
      ORDER BY d.created_at DESC, d.id ASC`,
  )).rows.filter((d) => {
    if (d.info?.internal === true) return false
    if (d.node_hello === null && !d.has_device_token && !d.has_user_client_token && d.has_agent_token) return false
    return true
  })

  const agentTierRows = (await db.query<{ device_id: string; agent_id: string; tier: string }>(
    `SELECT device_id, agent_id, tier FROM agent_device_tiers`,
  )).rows
  const agentTierMap = new Map<string, PermissionTier>()
  for (const r of agentTierRows) {
    agentTierMap.set(`${r.device_id}\u0000${r.agent_id}`, parseTier(r.tier, cfg.AA_CHIEF_DEFAULT_TIER))
  }

  const devices = devRows.map((d) => {
    const chiefTier = parseTier(d.chief_tier ?? undefined, cfg.AA_CHIEF_DEFAULT_TIER)
    const agents = (d.node_hello?.agents ?? []).map((ag) => {
      const override = agentTierMap.get(`${d.id}\u0000${ag.id}`)
      return {
        agentId: ag.id,
        name: ag.name ?? ag.id,
        kind: ag.kind,
        tier: override ?? chiefTier,
        inherited: override === undefined,
      }
    })
    return {
      deviceId: d.id,
      name: d.name,
      platform: d.platform,
      online: hub.isOnline(d.id),
      chiefTier,
      agents,
    }
  })

  return {
    windowDays,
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
