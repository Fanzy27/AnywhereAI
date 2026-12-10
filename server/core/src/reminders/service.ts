/** Durable reminders: create/list/cancel/ack. The Web app schedules upcoming ones as native local notifications and
 * alerts on due reminders; a server restart keeps everything because the table is the source of truth. */
import { z } from 'zod'
import { ProtocolError } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { newId } from '../util/ids.ts'

export const ReminderStatus = z.enum(['pending', 'fired', 'cancelled'])
export type ReminderStatusT = z.infer<typeof ReminderStatus>

export interface Reminder {
  id: string
  title: string
  body: string
  dueAt: number
  status: ReminderStatusT
  createdAt: number
  firedAt?: number
  ackAt?: number
  sessionId?: string
  agentId?: string
  deviceId?: string
}

export interface CreateReminder {
  title: string
  body?: string
  dueAt: number
  sessionId?: string
  agentId?: string
  deviceId?: string
}

const rowTo = (r: Record<string, unknown>): Reminder => ({
  id: String(r['id']), title: String(r['title']), body: String(r['body']), dueAt: Number(r['due_at']),
  status: String(r['status']) as ReminderStatusT, createdAt: Number(r['created_at']),
  ...(r['fired_at'] === null || r['fired_at'] === undefined ? {} : { firedAt: Number(r['fired_at']) }),
  ...(r['ack_at'] === null || r['ack_at'] === undefined ? {} : { ackAt: Number(r['ack_at']) }),
  ...(r['session_id'] ? { sessionId: String(r['session_id']) } : {}),
  ...(r['agent_id'] ? { agentId: String(r['agent_id']) } : {}),
  ...(r['device_id'] ? { deviceId: String(r['device_id']) } : {}),
})

export class Reminders {
  private readonly db: Db
  private readonly log: Log
  private readonly now: () => number
  constructor(db: Db, log: Log, now: () => number = Date.now) { this.db = db; this.log = log; this.now = now }

  async create(input: CreateReminder): Promise<Reminder> {
    const title = input.title.trim().slice(0, 500)
    if (title === '') throw new ProtocolError('E_VALIDATION', 'reminder title must not be empty')
    const dueAt = Math.trunc(input.dueAt)
    if (!Number.isFinite(dueAt) || dueAt < 0) throw new ProtocolError('E_VALIDATION', 'reminder dueAt must be a non-negative finite timestamp')
    const id = newId('rem')
    const now = this.now()
    const r = await this.db.query(
      `INSERT INTO reminders(id,title,body,due_at,status,created_at,session_id,agent_id,device_id)
       VALUES ($1,$2,$3,$4,'pending',$5,$6,$7,$8) RETURNING *`,
      [id, title, (input.body ?? '').slice(0, 4000), dueAt, now, input.sessionId ?? null, input.agentId ?? null, input.deviceId ?? null])
    return rowTo(r.rows[0] as Record<string, unknown>)
  }

  async get(id: string): Promise<Reminder | undefined> {
    if (typeof id !== 'string' || id === '') return undefined
    const r = await this.db.query(`SELECT * FROM reminders WHERE id=$1`, [id])
    return r.rows[0] ? rowTo(r.rows[0] as Record<string, unknown>) : undefined
  }

  async list(o: { status?: ReminderStatusT; agentId?: string; limit?: number } = {}): Promise<Reminder[]> {
    const lim = Math.min(Math.max(1, o.limit ?? 50), 200)
    const where: string[] = []
    const params: unknown[] = []
    if (o.status) {
      params.push(o.status)
      where.push(`status=$${String(params.length)}`)
    }
    if (o.agentId !== undefined) {
      params.push(o.agentId)
      where.push(`agent_id=$${String(params.length)}`)
    }
    params.push(lim)
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')} ` : ''
    const r = await this.db.query(`SELECT * FROM reminders ${whereSql}ORDER BY due_at ASC LIMIT $${String(params.length)}`, params)
    return r.rows.map(rowTo)
  }

  /** Pending reminders whose due time has arrived (oldest first). */
  async due(limit = 50): Promise<Reminder[]> {
    const lim = Math.min(Math.max(1, limit), 200)
    const r = await this.db.query(`SELECT * FROM reminders WHERE status='pending' AND due_at <= $1 ORDER BY due_at ASC LIMIT $2`, [this.now(), lim])
    return r.rows.map(rowTo)
  }

  /** Mark a reminder as delivered. Idempotent; fired/cancelled reminders are left alone. */
  async ack(id: string): Promise<Reminder | undefined> {
    const now = this.now()
    const r = await this.db.query(
      `UPDATE reminders SET status='fired', fired_at=COALESCE(fired_at,$1), ack_at=COALESCE(ack_at,$1)
       WHERE id=$2 AND status='pending' RETURNING *`, [now, id])
    if (r.rowCount) return rowTo(r.rows[0] as Record<string, unknown>)
    const ex = await this.db.query(`SELECT * FROM reminders WHERE id=$1`, [id])
    return ex.rows[0] ? rowTo(ex.rows[0] as Record<string, unknown>) : undefined
  }

  async cancel(id: string): Promise<Reminder | undefined> {
    const r = await this.db.query(`UPDATE reminders SET status='cancelled' WHERE id=$1 AND status='pending' RETURNING *`, [id])
    if (r.rowCount) return rowTo(r.rows[0] as Record<string, unknown>)
    const ex = await this.db.query(`SELECT * FROM reminders WHERE id=$1`, [id])
    return ex.rows[0] ? rowTo(ex.rows[0] as Record<string, unknown>) : undefined
  }
}
