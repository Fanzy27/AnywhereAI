/** Durable user-facing notifications (P0-4). */
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { PushService, WebPushKind } from '../push/service.ts'
import { inboxBus } from '../extract/inbox-bus.ts'

export interface NotificationView { id: number; kind: string; title: string; body: string; ref: string | null; priority: number; agentId: string | null; createdAt: number; readAt: number | null }
export interface CreateNotification { kind: string; title: string; body: string; ref?: string; priority?: number; agentId?: string; expiresAt?: number; dedupeKey?: string; bypassQuiet?: boolean }

const PUSH_NOTIFICATION_KINDS = new Set([
  'task_review', 'acceptance_stale', 'reminder_due', 'task_failed', 'calendar_soon', 'todo_due',
  'approval_waiting', 'agent_stuck', 'task_stall',
  'morning_brief', 'evening_brief', 'daily_digest', 'weekly_review', 'monthly_review', 'report_handoff', 'quiet_digest',
])

const REPORT_NOTIFICATION_KINDS = new Set([
  'report_handoff', 'daily_digest', 'morning_brief', 'evening_brief', 'weekly_review', 'monthly_review', 'quiet_digest',
])

const encodeDocHash = (path: string): string => `#/docs/${encodeURIComponent(path).replace(/%2F/g, '/')}`

export function mapPushNotification(n: Pick<CreateNotification, 'kind' | 'ref'>): { kind: WebPushKind; url: string } {
  const ref = n.ref?.trim() ?? ''
  if (ref.startsWith('#/')) {
    return {
      kind: n.kind === 'task_review' || n.kind === 'acceptance_stale'
        ? 'task_review'
        : n.kind === 'reminder_due'
          ? 'reminder_due'
          : n.kind === 'approval_waiting'
            ? 'waiting_user'
            : 'notice',
      url: ref,
    }
  }
  const docUrl = ref.startsWith('doc:') && ref.length > 4 ? encodeDocHash(ref.slice(4)) : undefined
  const chatUrl = ref === 'se_chief' || ref.startsWith('ses_') ? `#/chat/${encodeURIComponent(ref)}` : undefined
  if (n.kind === 'task_review' || n.kind === 'acceptance_stale') return { kind: 'task_review', url: '#/inbox' }
  if (n.kind === 'reminder_due') return { kind: 'reminder_due', url: docUrl ?? chatUrl ?? '#/today' }
  if (n.kind === 'calendar_soon' || n.kind === 'todo_due') return { kind: 'notice', url: docUrl ?? '#/today' }
  if (n.kind === 'approval_waiting') return { kind: 'waiting_user', url: chatUrl ?? '#/inbox' }
  if (REPORT_NOTIFICATION_KINDS.has(n.kind)) return { kind: 'notice', url: docUrl ?? chatUrl ?? '#/chat/se_chief' }
  return { kind: 'notice', url: docUrl ?? chatUrl ?? '#/settings/notifications' }
}

export class Notifications {
  private readonly db: Db
  private readonly log: Log
  private readonly now: () => number
  private push: PushService | undefined
  constructor(db: Db, log: Log, now: () => number = Date.now, push?: PushService) { this.db = db; this.log = log; this.now = now; this.push = push }

  setPush(push: PushService | undefined): void { this.push = push }

  async create(n: CreateNotification): Promise<number> {
    const now = this.now()
    const r = await this.db.query<{ id: number }>(
      `INSERT INTO user_notifications(kind,title,body,ref,priority,agent_id,created_at,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [n.kind, n.title.slice(0, 500), n.body.slice(0, 4_000), n.ref ?? null, n.priority ?? 50, n.agentId ?? null, now, n.expiresAt ?? null])
    const id = Number(r.rows[0]?.id)
    // Wake connected Web / Desktop / Mobile shells over global SSE immediately instead of waiting for the 30 s poll.
    inboxBus.emit()
    if (this.push && PUSH_NOTIFICATION_KINDS.has(n.kind)) {
      const mapped = mapPushNotification(n)
      const priority = n.priority ?? 50
      this.push.dispatchAsync({
        payload: {
          title: n.title.slice(0, 120),
          body: n.body.slice(0, 240),
          kind: mapped.kind,
          tag: `notif:${String(id)}`,
          url: mapped.url,
          priority,
          ts: now,
        },
        sourceKind: n.kind,
        dedupeKey: n.dedupeKey ?? `push:notif:${String(id)}`,
        urgency: priority >= 80 ? 'high' : 'normal',
        ...(n.kind === 'quiet_digest' || n.bypassQuiet === true ? { bypassQuiet: true } : {}),
      })
    }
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
    const changed = (r.rowCount ?? 0) > 0
    if (changed) inboxBus.emit()
    return changed
  }
  async dismiss(id: number): Promise<boolean> {
    const r = await this.db.query(`UPDATE user_notifications SET dismissed_at=$1, read_at=COALESCE(read_at,$1) WHERE id=$2`, [this.now(), id])
    const changed = (r.rowCount ?? 0) > 0
    if (changed) inboxBus.emit()
    return changed
  }
  async readAll(): Promise<number> {
    const r = await this.db.query(`UPDATE user_notifications SET read_at=$1 WHERE read_at IS NULL AND dismissed_at IS NULL`, [this.now()])
    const count = r.rowCount ?? 0
    if (count > 0) inboxBus.emit()
    return count
  }
  async markReadByRef(ref: string, kinds?: readonly string[]): Promise<number> {
    const clean = ref.trim()
    if (!clean) return 0
    const r = kinds && kinds.length > 0
      ? await this.db.query(
          `UPDATE user_notifications SET read_at = $1 WHERE ref = $2 AND kind = ANY($3::text[]) AND read_at IS NULL AND dismissed_at IS NULL`,
          [this.now(), clean, [...kinds]],
        )
      : await this.db.query(
          `UPDATE user_notifications SET read_at = $1 WHERE ref = $2 AND read_at IS NULL AND dismissed_at IS NULL`,
          [this.now(), clean],
        )
    const count = r.rowCount ?? 0
    if (count > 0) inboxBus.emit()
    return count
  }
}
