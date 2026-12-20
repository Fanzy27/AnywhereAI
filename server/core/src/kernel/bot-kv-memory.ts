/**
 * Kernel lightweight Bot KV memory fallback (`bot_kv_memory`).
 *
 * Used whenever `anywhere.docs` is uninstalled (ADR-3): provides durable per-Bot key-value
 * long-term memory with prefix listing and simple substring search, zero Vault dependency.
 */
import type { Db, SqlRunner } from '../db/pool.ts'

export interface BotKvMemoryRow {
  bot_id: string
  mem_key: string
  content: string
  metadata: Record<string, unknown>
  updated_by: string | null
  created_at: number
  updated_at: number
}

export interface BotKvMemoryEntry {
  botId: string
  key: string
  content: string
  metadata: Record<string, unknown>
  updatedBy: string | null
  createdAt: number
  updatedAt: number
}

function rowToEntry(r: BotKvMemoryRow): BotKvMemoryEntry {
  return {
    botId: r.bot_id,
    key: r.mem_key,
    content: r.content,
    metadata: r.metadata && typeof r.metadata === 'object' ? r.metadata : {},
    updatedBy: r.updated_by,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  }
}

export class BotKvMemoryService {
  private readonly db: Db
  private readonly now: () => number

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  async get(botId: string, key: string, q: SqlRunner = this.db): Promise<BotKvMemoryEntry | null> {
    const res = await q.query<BotKvMemoryRow>(
      `SELECT * FROM bot_kv_memory WHERE bot_id = $1 AND mem_key = $2 LIMIT 1`,
      [botId.trim(), key.trim()],
    )
    return res.rows[0] ? rowToEntry(res.rows[0]) : null
  }

  async set(
    botId: string,
    key: string,
    content: string,
    opts: { metadata?: Record<string, unknown> | undefined; updatedBy?: string | null | undefined; now?: number | undefined } = {},
    q: SqlRunner = this.db,
  ): Promise<BotKvMemoryEntry> {
    const now = opts.now ?? this.now()
    const res = await q.query<BotKvMemoryRow>(
      `INSERT INTO bot_kv_memory (bot_id, mem_key, content, metadata, updated_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $6)
       ON CONFLICT (bot_id, mem_key) DO UPDATE
         SET content = EXCLUDED.content,
             metadata = EXCLUDED.metadata,
             updated_by = EXCLUDED.updated_by,
             updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [botId.trim(), key.trim(), content, JSON.stringify(opts.metadata ?? {}), opts.updatedBy ?? null, now],
    )
    return rowToEntry(res.rows[0]!)
  }

  async delete(botId: string, key: string, q: SqlRunner = this.db): Promise<boolean> {
    const res = await q.query(
      `DELETE FROM bot_kv_memory WHERE bot_id = $1 AND mem_key = $2`,
      [botId.trim(), key.trim()],
    )
    return (res.rowCount ?? 0) > 0
  }

  async list(botId: string, opts: { prefix?: string | undefined; limit?: number | undefined } = {}): Promise<BotKvMemoryEntry[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 500))
    const prefix = opts.prefix?.trim()
    const res = prefix
      ? await this.db.query<BotKvMemoryRow>(
          `SELECT * FROM bot_kv_memory
            WHERE bot_id = $1 AND mem_key LIKE $2 ESCAPE '\\'
            ORDER BY updated_at DESC, mem_key ASC
            LIMIT $3`,
          [botId.trim(), `${prefix.replace(/[\\%_]/g, '\\$&')}%`, limit],
        )
      : await this.db.query<BotKvMemoryRow>(
          `SELECT * FROM bot_kv_memory
            WHERE bot_id = $1
            ORDER BY updated_at DESC, mem_key ASC
            LIMIT $2`,
          [botId.trim(), limit],
        )
    return res.rows.map(rowToEntry)
  }

  async search(botId: string, query: string, limit = 20): Promise<BotKvMemoryEntry[]> {
    const q = query.trim()
    if (!q) return this.list(botId, { limit })
    const escaped = `%${q.replace(/[\\%_]/g, '\\$&')}%`
    const res = await this.db.query<BotKvMemoryRow>(
      `SELECT * FROM bot_kv_memory
        WHERE bot_id = $1
          AND (mem_key ILIKE $2 ESCAPE '\\' OR content ILIKE $2 ESCAPE '\\')
        ORDER BY updated_at DESC
        LIMIT $3`,
      [botId.trim(), escaped, Math.max(1, Math.min(limit, 100))],
    )
    return res.rows.map(rowToEntry)
  }
}
