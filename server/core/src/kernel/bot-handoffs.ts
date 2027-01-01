/**
 * Kernel Bot executor-switch handoff storage (`bot_handoffs`).
 *
 * Ensures executor switching works even when `anywhere.docs` is uninstalled; when `anywhere.docs`
 * is active it may optionally mirror handoff records to Vault Markdown and stamp `mirrored_doc_path`.
 */
import type { Db, SqlRunner } from '../db/pool.ts'
import { newId } from '../util/ids.ts'

export interface BotHandoffRow {
  id: string
  bot_id: string
  project_id: string | null
  from_executor: string | null
  to_executor: string | null
  from_session_id: string | null
  to_session_id: string | null
  summary_markdown: string
  extra_context: Record<string, unknown>
  mirrored_doc_path: string | null
  created_at: number
}

export interface BotHandoffRecord {
  id: string
  botId: string
  projectId: string | null
  fromExecutor: string | null
  toExecutor: string | null
  fromSessionId: string | null
  toSessionId: string | null
  summaryMarkdown: string
  extraContext: Record<string, unknown>
  mirroredDocPath: string | null
  createdAt: number
}

export interface CreateBotHandoffInput {
  botId: string
  projectId?: string | null | undefined
  fromExecutor?: string | null | undefined
  toExecutor?: string | null | undefined
  fromSessionId?: string | null | undefined
  toSessionId?: string | null | undefined
  summaryMarkdown: string
  extraContext?: Record<string, unknown> | undefined
  mirroredDocPath?: string | null | undefined
  now?: number | undefined
}

function rowToRecord(r: BotHandoffRow): BotHandoffRecord {
  return {
    id: r.id,
    botId: r.bot_id,
    projectId: r.project_id,
    fromExecutor: r.from_executor,
    toExecutor: r.to_executor,
    fromSessionId: r.from_session_id,
    toSessionId: r.to_session_id,
    summaryMarkdown: r.summary_markdown,
    extraContext: r.extra_context && typeof r.extra_context === 'object' ? r.extra_context : {},
    mirroredDocPath: r.mirrored_doc_path,
    createdAt: Number(r.created_at),
  }
}

export class BotHandoffService {
  private readonly db: Db
  private readonly now: () => number

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  async record(input: CreateBotHandoffInput, q: SqlRunner = this.db): Promise<BotHandoffRecord> {
    const id = newId('ho')
    const now = input.now ?? this.now()
    const res = await q.query<BotHandoffRow>(
      `INSERT INTO bot_handoffs (
         id, bot_id, project_id, from_executor, to_executor,
         from_session_id, to_session_id, summary_markdown,
         extra_context, mirrored_doc_path, created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
       RETURNING *`,
      [
        id,
        input.botId.trim(),
        input.projectId ?? null,
        input.fromExecutor ?? null,
        input.toExecutor ?? null,
        input.fromSessionId ?? null,
        input.toSessionId ?? null,
        input.summaryMarkdown,
        JSON.stringify(input.extraContext ?? {}),
        input.mirroredDocPath ?? null,
        now,
      ],
    )
    return rowToRecord(res.rows[0]!)
  }

  async latestForBot(botId: string, projectId?: string | null): Promise<BotHandoffRecord | null> {
    const res = projectId
      ? await this.db.query<BotHandoffRow>(
          `SELECT * FROM bot_handoffs WHERE bot_id = $1 AND project_id = $2 ORDER BY created_at DESC LIMIT 1`,
          [botId.trim(), projectId],
        )
      : await this.db.query<BotHandoffRow>(
          `SELECT * FROM bot_handoffs WHERE bot_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [botId.trim()],
        )
    return res.rows[0] ? rowToRecord(res.rows[0]) : null
  }

  async listForBot(botId: string, limit = 20): Promise<BotHandoffRecord[]> {
    const res = await this.db.query<BotHandoffRow>(
      `SELECT * FROM bot_handoffs WHERE bot_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [botId.trim(), Math.max(1, Math.min(limit, 200))],
    )
    return res.rows.map(rowToRecord)
  }

  async markMirrored(id: string, docPath: string): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE bot_handoffs SET mirrored_doc_path = $2 WHERE id = $1`,
      [id, docPath],
    )
    return (res.rowCount ?? 0) > 0
  }
}
