/**
 * Durable per-(device, agent) session configuration preferences (permission tier, native mode id, model, effort).
 * Own work. Stored in Postgres (`agent_preferences`) so preferences survive hub/node/desktop restarts and sync across
 * all connected clients (desktop, web, mobile) without conflicting with per-project defaults or permission tier mapping.
 */
import type { SessionPermissionTier } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'

export interface AgentPreference {
  deviceId: string
  agentId: string
  permissionMode?: SessionPermissionTier
  modeId?: string
  model?: string
  effort?: string
  updatedAt: number
}

export interface AgentPreferencePatch {
  /** `undefined` = keep existing; `null` = clear back to platform/device default; string = set. */
  permissionMode?: SessionPermissionTier | null | undefined
  /** `undefined` = keep existing (cleared to `null` if `permissionMode` changes without explicit `modeId`); `null` = clear. */
  modeId?: string | null | undefined
  /** `undefined` = keep existing; `null` = clear back to engine default. */
  model?: string | null | undefined
  /** `undefined` = keep existing; `null` = clear back to model/engine default. */
  effort?: string | null | undefined
}

interface AgentPreferenceRow {
  device_id: string
  agent_id: string
  permission_mode: SessionPermissionTier | null
  mode_id: string | null
  model: string | null
  effort: string | null
  updated_at: string | number
}

const cleanStr = (v: string | null | undefined, max: number): string | null => {
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t ? t.slice(0, max) : null
}

function rowToPref(r: AgentPreferenceRow): AgentPreference {
  const updatedAt = typeof r.updated_at === 'string' ? Number(r.updated_at) : r.updated_at
  return {
    deviceId: r.device_id,
    agentId: r.agent_id,
    ...(r.permission_mode ? { permissionMode: r.permission_mode } : {}),
    ...(r.mode_id ? { modeId: r.mode_id } : {}),
    ...(r.model ? { model: r.model } : {}),
    ...(r.effort ? { effort: r.effort } : {}),
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
  }
}

export class AgentPreferencesStore {
  private readonly db: Db
  private readonly now: () => number

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  async get(deviceId: string, agentId: string): Promise<AgentPreference | null> {
    const row = (
      await this.db.query<AgentPreferenceRow>(
        `SELECT device_id, agent_id, permission_mode, mode_id, model, effort, updated_at
         FROM agent_preferences WHERE device_id = $1 AND agent_id = $2`,
        [deviceId, agentId],
      )
    ).rows[0]
    return row ? rowToPref(row) : null
  }

  async listAll(): Promise<AgentPreference[]> {
    const rows = (
      await this.db.query<AgentPreferenceRow>(
        `SELECT device_id, agent_id, permission_mode, mode_id, model, effort, updated_at
         FROM agent_preferences`,
      )
    ).rows
    return rows.map(rowToPref)
  }

  /**
   * Merge `patch` into the durable `(deviceId, agentId)` preference row inside a transaction.
   * When `permissionMode` is updated without an explicit `modeId` and differs from the stored tier,
   * any stale `mode_id` is cleared to `NULL` so the engine's permission tier mapping never conflicts.
   */
  async upsert(deviceId: string, agentId: string, patch: AgentPreferencePatch): Promise<AgentPreference> {
    const ts = this.now()
    return this.db.tx(async (c) => {
      const cur = (
        await c.query<AgentPreferenceRow>(
          `SELECT device_id, agent_id, permission_mode, mode_id, model, effort, updated_at
           FROM agent_preferences WHERE device_id = $1 AND agent_id = $2 FOR UPDATE`,
          [deviceId, agentId],
        )
      ).rows[0]

      const nextPermission: SessionPermissionTier | null =
        patch.permissionMode === undefined
          ? (cur?.permission_mode ?? null)
          : patch.permissionMode

      let nextModeId: string | null
      if (patch.modeId !== undefined) {
        nextModeId = cleanStr(patch.modeId, 120)
      } else if (patch.permissionMode !== undefined && patch.permissionMode !== (cur?.permission_mode ?? null)) {
        nextModeId = null
      } else {
        nextModeId = cur?.mode_id ?? null
      }

      const nextModel: string | null =
        patch.model === undefined
          ? (cur?.model ?? null)
          : cleanStr(patch.model, 200)

      const nextEffort: string | null =
        patch.effort === undefined
          ? (cur?.effort ?? null)
          : cleanStr(patch.effort, 100)

      const res = (
        await c.query<AgentPreferenceRow>(
          `INSERT INTO agent_preferences(device_id, agent_id, permission_mode, mode_id, model, effort, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (device_id, agent_id) DO UPDATE SET
             permission_mode = EXCLUDED.permission_mode,
             mode_id = EXCLUDED.mode_id,
             model = EXCLUDED.model,
             effort = EXCLUDED.effort,
             updated_at = EXCLUDED.updated_at
           RETURNING device_id, agent_id, permission_mode, mode_id, model, effort, updated_at`,
          [deviceId, agentId, nextPermission, nextModeId, nextModel, nextEffort, ts],
        )
      ).rows[0]!

      return rowToPref(res)
    })
  }
}
