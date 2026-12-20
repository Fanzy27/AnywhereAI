/**
 * Kernel Agent x Device permission matrix builder (`GET /api/v1/permissions/matrix`).
 *
 * Pure kernel security view backed strictly by `devices`, `device_tokens`, `device_agent_tier`,
 * and `agent_device_tiers` — zero dependency on `sources` or `extract` so Settings > Autonomy's
 * permission matrix keeps working when `anywhere.sources` is uninstalled.
 */
import type { PermissionTier } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Config } from '../config.ts'
import type { Hub } from '../hub/hub.ts'

export interface PermissionsMatrixAgent {
  agentId: string
  name: string
  kind: string
  tier: PermissionTier
  inherited: boolean
}

export interface PermissionsMatrixDevice {
  deviceId: string
  name: string
  platform: string
  online: boolean
  chiefTier: PermissionTier
  agents: PermissionsMatrixAgent[]
}

export interface PermissionsMatrixResponse {
  defaultTier: PermissionTier
  devices: PermissionsMatrixDevice[]
}

const parseTier = (v: string | undefined, fallback: PermissionTier): PermissionTier =>
  v === 'none' || v === 'read' || v === 'act' ? v : fallback

export async function buildPermissionsMatrix(
  db: Db,
  hub: Pick<Hub, 'isOnline'>,
  cfg: Pick<Config, 'AA_CHIEF_DEFAULT_TIER'>,
): Promise<PermissionsMatrixResponse> {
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

  const devices: PermissionsMatrixDevice[] = devRows.map((d) => {
    const chiefTier = parseTier(d.chief_tier ?? undefined, cfg.AA_CHIEF_DEFAULT_TIER)
    const agents: PermissionsMatrixAgent[] = (d.node_hello?.agents ?? []).map((ag) => {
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
    defaultTier: cfg.AA_CHIEF_DEFAULT_TIER,
    devices,
  }
}
