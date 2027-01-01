/**
 * User confirmation requests when the Chief wants to stop or archive a user-started session. Own work.
 */
import { createHash } from 'node:crypto'
import { canonicalJsonStringify } from '@anywhereai/protocol'
import type { Db, SqlRunner } from '../db/pool.ts'
import { newId } from '../util/ids.ts'
import { inboxBus } from '../kernel/event-bus.ts'

export type ConfirmationAction = 'agent_stop' | 'session_archive' | 'mcp_tool_call' | 'workspace_destructive'
export type ConfirmationStatus = 'pending' | 'approved' | 'rejected' | 'expired'

export interface ConfirmationRow {
  id: string
  session_id: string
  action: ConfirmationAction
  reason: string
  drop_queue: boolean
  requested_by: string
  status: ConfirmationStatus
  decision_reason: string | null
  created_at: number
  decided_at: number | null
  decided_by: string | null
  actor_id?: string | null
  plugin_id?: string | null
  tool_name?: string | null
  args_sha256?: string | null
  consumed_at?: number | null
  consumed_by?: string | null
}

export interface ConfirmationJoinedRow extends ConfirmationRow {
  session_title: string
  session_state: string
  session_privacy: 'normal' | 'private' | 'sensitive'
  agent_id: string
  device_id: string | null
  device_name: string | null
}

export interface SessionActionConfirmationView {
  id: string
  sessionId: string
  action: ConfirmationAction
  reason: string
  dropQueue: boolean
  requestedBy: string
  status: ConfirmationStatus
  decisionReason?: string
  createdAt: number
  decidedAt?: number
  decidedBy?: string
  sessionTitle: string
  sessionState: string
  privacy: 'normal' | 'private' | 'sensitive'
  agentId: string
  deviceId: string | null
  deviceName?: string
  actorId?: string
  pluginId?: string
  toolName?: string
  argsSha256?: string
  consumedAt?: number
  consumedBy?: string
}

function toView(r: ConfirmationJoinedRow): SessionActionConfirmationView {
  return {
    id: r.id,
    sessionId: r.session_id,
    action: r.action,
    reason: r.reason,
    dropQueue: r.drop_queue,
    requestedBy: r.requested_by,
    status: r.status,
    ...(r.decision_reason !== null ? { decisionReason: r.decision_reason } : {}),
    createdAt: Number(r.created_at),
    ...(r.decided_at !== null ? { decidedAt: Number(r.decided_at) } : {}),
    ...(r.decided_by !== null ? { decidedBy: r.decided_by } : {}),
    sessionTitle: r.session_privacy === 'normal' ? r.session_title : '',
    sessionState: r.session_state,
    privacy: r.session_privacy,
    agentId: r.agent_id,
    deviceId: r.device_id,
    ...(r.device_name !== null ? { deviceName: r.device_name } : {}),
    ...(r.actor_id ? { actorId: r.actor_id } : {}),
    ...(r.plugin_id ? { pluginId: r.plugin_id } : {}),
    ...(r.tool_name ? { toolName: r.tool_name } : {}),
    ...(r.args_sha256 ? { argsSha256: r.args_sha256 } : {}),
    ...(r.consumed_at !== undefined && r.consumed_at !== null ? { consumedAt: Number(r.consumed_at) } : {}),
    ...(r.consumed_by ? { consumedBy: r.consumed_by } : {}),
  }
}

/** Deterministic SHA-256 over canonical sorted-key JSON arguments (excludes volatile `humanDecisionId`). */
export function computeConfirmationArgsSha256(args: Record<string, unknown> | undefined | null): string {
  const clean: Record<string, unknown> = {}
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    for (const [k, v] of Object.entries(args)) {
      if (k === 'humanDecisionId' || k === 'human_decision_id' || v === undefined) continue
      clean[k] = v
    }
  }
  const canonical = canonicalJsonStringify(clean)
  return createHash('sha256').update(canonical).digest('hex')
}

export async function requestSessionConfirmation(
  db: Db,
  input: { sessionId: string; action: 'agent_stop' | 'session_archive'; reason: string; dropQueue: boolean; requestedBy: string },
  now = Date.now(),
): Promise<SessionActionConfirmationView> {
  const id = newId('sac')
  const ins = await db.query<ConfirmationRow>(
    `INSERT INTO session_action_confirmations(id, session_id, action, reason, drop_queue, requested_by, status, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,'pending',$7)
     ON CONFLICT (session_id, action) WHERE status = 'pending' AND action IN ('agent_stop', 'session_archive')
     DO UPDATE SET reason = EXCLUDED.reason, drop_queue = EXCLUDED.drop_queue, requested_by = EXCLUDED.requested_by
     RETURNING *`,
    [id, input.sessionId, input.action, input.reason.slice(0, 500), input.dropQueue, input.requestedBy, now],
  )
  const row = ins.rows[0]!
  inboxBus.emit()
  return (await getSessionConfirmation(db, row.id))!
}

/** Create a strictly bound confirmation request for a `strict_confirm` MCP tool or destructive workspace action. */
export async function requestBoundToolConfirmation(
  db: Db,
  input: {
    sessionId: string
    action?: 'mcp_tool_call' | 'workspace_destructive' | undefined
    actorId: string
    pluginId: string | null
    toolName: string
    args?: Record<string, unknown> | undefined
    argsSha256?: string | undefined
    reason: string
    requestedBy?: string | undefined
  },
  now = Date.now(),
): Promise<SessionActionConfirmationView> {
  const id = newId('sac')
  const action = input.action ?? 'mcp_tool_call'
  const argsHash = input.argsSha256 ?? computeConfirmationArgsSha256(input.args)
  const ins = await db.query<ConfirmationRow>(
    `INSERT INTO session_action_confirmations(
       id, session_id, action, reason, drop_queue, requested_by, status, created_at,
       actor_id, plugin_id, tool_name, args_sha256
     )
     VALUES ($1,$2,$3,$4,false,$5,'pending',$6,$7,$8,$9,$10)
     ON CONFLICT (session_id, COALESCE(plugin_id, ''), COALESCE(tool_name, ''), COALESCE(args_sha256, ''))
       WHERE status = 'pending' AND action IN ('mcp_tool_call', 'workspace_destructive')
     DO UPDATE SET reason = EXCLUDED.reason, requested_by = EXCLUDED.requested_by, actor_id = EXCLUDED.actor_id
     RETURNING *`,
    [
      id,
      input.sessionId,
      action,
      input.reason.slice(0, 500),
      input.requestedBy ?? input.actorId,
      now,
      input.actorId,
      input.pluginId,
      input.toolName,
      argsHash,
    ],
  )
  const row = ins.rows[0]!
  inboxBus.emit()
  return (await getSessionConfirmation(db, row.id))!
}

/**
 * Atomically verify and consume a single-use human-approved confirmation bound strictly to
 * `(sessionId, action, pluginId, toolName, argsSha256, actorId)` within the TTL window.
 *
 * Uses atomic Postgres `UPDATE ... WHERE consumed_at IS NULL RETURNING id` so concurrent replays
 * and server restarts can NEVER double-spend an approval, and unrelated actions (`agent_stop`,
 * `AskUserQuestion` `app_resolved`, or different tool/args) can NEVER unlock `strict_confirm`.
 */
export async function consumeBoundHumanApproval(
  q: SqlRunner,
  input: {
    decisionId: string
    sessionId: string
    actorId: string
    action?: 'mcp_tool_call' | 'workspace_destructive' | undefined
    pluginId: string | null
    toolName: string
    args?: Record<string, unknown> | undefined
    argsSha256?: string | undefined
    maxAgeMs?: number | undefined
    now?: number | undefined
  },
): Promise<boolean> {
  const cleanId = input.decisionId.trim()
  if (!cleanId) return false
  const now = input.now ?? Date.now()
  const minDecidedAt = now - (input.maxAgeMs ?? 15 * 60_000)
  const action = input.action ?? 'mcp_tool_call'
  const argsHash = input.argsSha256 ?? (input.args !== undefined ? computeConfirmationArgsSha256(input.args) : null)

  const res = await q.query<{ id: string }>(
    `UPDATE session_action_confirmations
        SET consumed_at = $1,
            consumed_by = $2
      WHERE id = $3
        AND session_id = $4
        AND action = $5
        AND status = 'approved'
        AND consumed_at IS NULL
        AND COALESCE(decided_at, created_at) >= $6
        AND plugin_id IS NOT DISTINCT FROM $7
        AND tool_name = $8
        AND (actor_id IS NULL OR actor_id = $2)
        AND $9::text IS NOT NULL
        AND args_sha256 = $9
      RETURNING id`,
    [now, input.actorId, cleanId, input.sessionId, action, minDecidedAt, input.pluginId, input.toolName, argsHash],
  )
  return (res.rowCount ?? 0) > 0
}

export async function getSessionConfirmation(db: Db, id: string): Promise<SessionActionConfirmationView | undefined> {
  const r = await db.query<ConfirmationJoinedRow>(
    `SELECT c.*, s.title AS session_title, s.state AS session_state, s.privacy AS session_privacy,
            s.agent_id, s.device_id, d.name AS device_name
       FROM session_action_confirmations c
       JOIN sessions s ON s.id = c.session_id
       LEFT JOIN devices d ON d.id = s.device_id
      WHERE c.id = $1`,
    [id],
  )
  return r.rows[0] ? toView(r.rows[0]) : undefined
}

export async function getSessionConfirmationRow(db: Db, id: string): Promise<ConfirmationRow | undefined> {
  const r = await db.query<ConfirmationRow>(`SELECT * FROM session_action_confirmations WHERE id=$1`, [id])
  return r.rows[0]
}

export async function listSessionConfirmations(
  db: Db,
  opts: { status?: ConfirmationStatus | 'all' | undefined; limit?: number | undefined } = {},
): Promise<SessionActionConfirmationView[]> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
  const args: unknown[] = []
  let where = ''
  if (opts.status && opts.status !== 'all') {
    args.push(opts.status)
    where = `WHERE c.status = $${String(args.length)}`
  }
  args.push(limit)
  const r = await db.query<ConfirmationJoinedRow>(
    `SELECT c.*, s.title AS session_title, s.state AS session_state, s.privacy AS session_privacy,
            s.agent_id, s.device_id, d.name AS device_name
       FROM session_action_confirmations c
       JOIN sessions s ON s.id = c.session_id
       LEFT JOIN devices d ON d.id = s.device_id
      ${where}
      ORDER BY c.created_at DESC
      LIMIT $${String(args.length)}`,
    args,
  )
  return r.rows.map(toView)
}

export async function listCompletedSessionConfirmations(
  db: Db,
  limit = 50,
): Promise<SessionActionConfirmationView[]> {
  const lim = Math.min(Math.max(limit, 1), 100)
  const r = await db.query<ConfirmationJoinedRow>(
    `SELECT c.*, s.title AS session_title, s.state AS session_state, s.privacy AS session_privacy,
            s.agent_id, s.device_id, d.name AS device_name
       FROM session_action_confirmations c
       JOIN sessions s ON s.id = c.session_id
       LEFT JOIN devices d ON d.id = s.device_id
      WHERE c.status IN ('approved', 'rejected')
      ORDER BY COALESCE(c.decided_at, c.created_at) DESC, c.created_at DESC
      LIMIT $1`,
    [lim],
  )
  return r.rows.map(toView)
}

export async function markSessionConfirmation(
  db: Db,
  id: string,
  input: { status: 'approved' | 'rejected'; decisionReason?: string | undefined; decidedBy: string },
  now = Date.now(),
): Promise<SessionActionConfirmationView | undefined> {
  const r = await db.query<ConfirmationRow>(
    `UPDATE session_action_confirmations
        SET status = $2, decision_reason = $3, decided_at = $4, decided_by = $5
      WHERE id = $1 AND status = 'pending'
      RETURNING *`,
    [id, input.status, input.decisionReason ?? null, now, input.decidedBy],
  )
  if ((r.rowCount ?? 0) === 0) return undefined
  inboxBus.emit()
  return getSessionConfirmation(db, id)
}
