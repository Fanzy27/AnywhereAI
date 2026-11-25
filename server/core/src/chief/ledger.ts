/**
 * Message ledger (super-agent-tools §7.3): append-only "who told whom what" for every cross-agent Chief call. Own work.
 * Written BEFORE delivery (`intent`), then `delivered | failed | answered | stopped` referencing the intent. The table refuses UPDATE/DELETE (trigger).
 */
import type { LedgerEntry, LedgerKind } from '@anywhereai/protocol'
import type { Db, Tx } from '../db/pool.ts'
import { scrubText } from '../digest/scrub.ts'
import { truncateText } from '../digest/summarize.ts'

export interface LedgerCtx {
  actor: string; tool: string; sessionId?: string | undefined; agentId?: string | undefined; deviceId?: string | undefined
  requestId?: string | undefined; taskId?: string | undefined; fromSession?: string | undefined
}
interface Row {
  id: number; at: number; actor: string; tool: string; kind: LedgerKind; intent_id: number | null; session_id: string | null; agent_id: string | null; device_id: string | null
  request_id: string | null; task_id: string | null; from_session: string | null; summary: string; details: Record<string, unknown>
}
const toEntry = (r: Row): LedgerEntry => ({
  id: r.id, at: r.at, actor: r.actor, tool: r.tool, kind: r.kind, summary: r.summary, details: r.details as LedgerEntry['details'],
  ...(r.intent_id !== null ? { intentId: r.intent_id } : {}), ...(r.session_id ? { sessionId: r.session_id } : {}), ...(r.agent_id ? { agentId: r.agent_id } : {}),
  ...(r.device_id ? { deviceId: r.device_id } : {}), ...(r.request_id ? { requestId: r.request_id } : {}), ...(r.task_id ? { taskId: r.task_id } : {}),
  ...(r.from_session ? { fromSession: r.from_session } : {}),
})
export const ledgerText = (s: string, max = 1_000): string => truncateText(scrubText(s).text, max)

export class MessageLedger {
  private readonly db: Db
  private readonly now: () => number
  constructor(db: Db, now: () => number = Date.now) { this.db = db; this.now = now }

  private async insert(c: LedgerCtx, kind: LedgerKind, intentId: number | null, summary: string, details: Record<string, unknown>, q?: Tx): Promise<number> {
    const sql = `INSERT INTO message_ledger(at, actor, tool, kind, intent_id, session_id, agent_id, device_id, request_id, task_id, from_session, summary, details)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb) RETURNING id`
    const values = [this.now(), c.actor, c.tool, kind, intentId, c.sessionId ?? null, c.agentId ?? null, c.deviceId ?? null, c.requestId ?? null, c.taskId ?? null, c.fromSession ?? null, ledgerText(summary), JSON.stringify(details)]
    const r = q ? await q.query<{id:number}>(sql,values) : await this.db.query<{id:number}>(sql,values)
    return r.rows[0]?.id as number
  }
  intent(c: LedgerCtx, summary: string, details: Record<string, unknown> = {}): Promise<number> { return this.insert(c, 'intent', null, summary, details) }
  outcome(c: LedgerCtx, kind: Exclude<LedgerKind, 'intent'>, intentId: number, summary: string, details: Record<string, unknown> = {}, q?: Tx): Promise<number> { return this.insert(c, kind, intentId, summary, details, q) }

  async list(f: { session?: string | undefined; actor?: string | undefined; tool?: string | undefined; kind?: string | undefined; since?: number | undefined; before?: number | undefined; limit: number }): Promise<{ entries: LedgerEntry[]; nextBefore: number | null }> {
    const w: string[] = []; const a: unknown[] = []
    const add = (sql: string, v: unknown): void => { a.push(v); w.push(sql.split('?').join(`$${String(a.length)}`)) }
    if (f.session) add('(session_id = ? OR from_session = ?)', f.session)
    if (f.actor) add('actor = ?', f.actor)
    if (f.tool) add('tool = ?', f.tool)
    if (f.kind) add('kind = ?', f.kind)
    if (f.since !== undefined) add('at >= ?', f.since)
    if (f.before !== undefined) add('id < ?', f.before)
    a.push(f.limit + 1)
    const rows = (await this.db.query<Row>(
      `SELECT id, at, actor, tool, kind, intent_id, session_id, agent_id, device_id, request_id, task_id, from_session, summary, details FROM message_ledger ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC LIMIT $${String(a.length)}`, a)).rows
    const page = rows.slice(0, f.limit)
    return { entries: page.map(toEntry), nextBefore: rows.length > f.limit ? (page[page.length - 1]?.id ?? null) : null }
  }
}
