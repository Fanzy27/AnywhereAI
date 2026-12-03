/**
 * User confirmation requests when the Chief wants to stop or archive a user-started session. Own work.
 */
import type { Db } from '../db/pool.ts'
import { newId } from '../util/ids.ts'
import { inboxBus } from '../extract/inbox-bus.ts'

export type ConfirmationAction = 'agent_stop' | 'session_archive'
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
  }
}

export async function requestSessionConfirmation(
  db: Db,
  input: { sessionId: string; action: ConfirmationAction; reason: string; dropQueue: boolean; requestedBy: string },
  now = Date.now(),
): Promise<SessionActionConfirmationView> {
  const id = newId('sac')
  const ins = await db.query<ConfirmationRow>(
    `INSERT INTO session_action_confirmations(id, session_id, action, reason, drop_queue, requested_by, status, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,'pending',$7)
     ON CONFLICT (session_id, action) WHERE status = 'pending'
     DO UPDATE SET reason = EXCLUDED.reason, drop_queue = EXCLUDED.drop_queue, requested_by = EXCLUDED.requested_by
     RETURNING *`,
    [id, input.sessionId, input.action, input.reason.slice(0, 500), input.dropQueue, input.requestedBy, now],
  )
  const row = ins.rows[0]!
  inboxBus.emit()
  return (await getSessionConfirmation(db, row.id))!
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
