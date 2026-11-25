/** Durable user-facing notifications (P0-4). */
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'

export interface NotificationView { id: number; kind: string; title: string; body: string; ref: string | null; priority: number; agentId: string | null; createdAt: number; readAt: number | null }
export interface CreateNotification { kind: string; title: string; body: string; ref?: string; priority?: number; agentId?: string; expiresAt?: number }

export class Notifications {
  private readonly db: Db
  private readonly log: Log
  private readonly now: () => number
  constructor(db: Db, log: Log, now: () => number = Date.now) { this.db = db; this.log = log; this.now = now }

  async create(n: CreateNotification): Promise<number> {
    const r = await this.db.query<{ id: number }>(
      `INSERT INTO user_notifications(kind,title,body,ref,priority,agent_id,created_at,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [n.kind, n.title.slice(0, 500), n.body.slice(0, 4_000), n.ref ?? null, n.priority ?? 50, n.agentId ?? null, this.now(), n.expiresAt ?? null])
    const id = Number(r.rows[0]?.id)
    // P2-5: optional external channel (generic webhook). Fire-and-forget; a broken hook must never fail the durable row.
    const hook = process.env.AA_NOTIFY_WEBHOOK?.trim()
    if (hook !== undefined && hook !== '') {
      void fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, kind: n.kind, title: n.title, body: n.body, ref: n.ref ?? null, createdAt: this.now() }) })
        .then((res) => { if (!res.ok) this.log.warn({ status: res.status }, 'notification webhook returned non-2xx') })
        .catch((err: unknown) => this.log.warn({ err: (err as Error).message }, 'notification webhook failed'))
    }
    return id
  }

  async list(o: { unreadOnly?: boolean; limit?: number } = {}): Promise<{ notifications: NotificationView[]; unread: number }> {
    const now = this.now()
    const lim = Math.min(Math.max(1, o.limit ?? 50), 200)
    const where = `dismissed_at IS NULL AND (expires_at IS NULL OR expires_at > $1)${o.unreadOnly ? ' AND read_at IS NULL' : ''}`
    const rows = (await this.db.query(`SELECT id,kind,title,body,ref,priority,agent_id,created_at,read_at FROM user_notifications WHERE ${where} ORDER BY created_at DESC LIMIT $2`, [now, lim])).rows
    const unread = (await this.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM user_notifications WHERE dismissed_at IS NULL AND read_at IS NULL AND (expires_at IS NULL OR expires_at > $1)`, [now])).rows[0]
    return {
      unread: Number(unread?.n ?? 0),
      notifications: rows.map((r) => ({
        id: Number(r['id']), kind: String(r['kind']), title: String(r['title']), body: String(r['body']), ref: r['ref'] === null ? null : String(r['ref']),
        priority: Number(r['priority']), agentId: r['agent_id'] === null ? null : String(r['agent_id']), createdAt: Number(r['created_at']),
        readAt: r['read_at'] === null ? null : Number(r['read_at']),
      })),
    }
  }

  async read(id: number): Promise<boolean> {
    const r = await this.db.query(`UPDATE user_notifications SET read_at=COALESCE(read_at,$1) WHERE id=$2 AND dismissed_at IS NULL`, [this.now(), id])
    return (r.rowCount ?? 0) > 0
  }
  async dismiss(id: number): Promise<boolean> {
    const r = await this.db.query(`UPDATE user_notifications SET dismissed_at=$1, read_at=COALESCE(read_at,$1) WHERE id=$2`, [this.now(), id])
    return (r.rowCount ?? 0) > 0
  }
  async readAll(): Promise<number> {
    const r = await this.db.query(`UPDATE user_notifications SET read_at=$1 WHERE read_at IS NULL AND dismissed_at IS NULL`, [this.now()])
    return r.rowCount ?? 0
  }
}
