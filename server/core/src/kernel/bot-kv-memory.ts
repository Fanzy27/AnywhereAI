/**
 * Kernel lightweight Bot KV memory fallback (`bot_kv_memory`).
 *
 * Permanent microkernel storage used whenever `anywhere.docs` is disabled or uninstalled (ADR-3).
 * Provides structured, durable per-Bot key-value long-term memory with strict isolation by:
 *   1. `bot_id` (each Bot only writes its own namespace; Chief also manages `__shared__`),
 *   2. `project_id` (project-bound Bots read/write strictly within their bound `project_id`),
 *   3. `privacy` (`normal` | `private` | `sensitive`; sensitive entries never leak into normal or shared contexts).
 */
import { createHash } from 'node:crypto'
import { ProtocolError, hasForbiddenKeysDeep } from '@anywhereai/protocol'
import type { Db, SqlRunner, Tx } from '../db/pool.ts'

export const SHARED_KV_MEMORY_BOT_ID = '__shared__'
export const MAX_KV_MEMORY_KEY_LEN = 160
export const MAX_KV_MEMORY_CONTENT_CHARS = 128_000
export const MAX_KV_MEMORY_ENTRIES_PER_BOT = 500
export const MAX_KV_MEMORY_METADATA_BYTES = 4_096
const KV_MEMORY_LOCK_NS = 727_041
const FORBIDDEN_KV_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export type BotKvPrivacy = 'normal' | 'private' | 'sensitive'

export interface BotKvMemoryRow {
  bot_id: string
  mem_key: string
  content: string
  metadata: Record<string, unknown>
  updated_by: string | null
  project_id?: string | null
  privacy?: BotKvPrivacy | null
  created_at: number
  updated_at: number
}

export interface BotKvMemoryEntry {
  botId: string
  key: string
  content: string
  metadata: Record<string, unknown>
  updatedBy: string | null
  projectId: string | null
  privacy: BotKvPrivacy
  revision: number
  createdAt: number
  updatedAt: number
}

function normalizePrivacy(raw: unknown): BotKvPrivacy {
  if (raw === 'sensitive' || raw === 'private') return raw
  return 'normal'
}

function normalizeKey(raw: string): string {
  const k = raw.trim()
  if (!k || k.length > MAX_KV_MEMORY_KEY_LEN || /[\x00-\x1f\x7f]/.test(k) || FORBIDDEN_KV_KEYS.has(k)) {
    throw new ProtocolError('E_VALIDATION', 'invalid bot_kv_memory key', { key: raw.slice(0, 64) })
  }
  return k
}

function normalizeBotId(raw: string): string {
  const id = raw.trim()
  if (!id || id.length > 160 || /[\x00-\x1f\x7f]/.test(id)) {
    throw new ProtocolError('E_VALIDATION', 'invalid bot_kv_memory botId')
  }
  return id
}

function rowToEntry(r: BotKvMemoryRow): BotKvMemoryEntry {
  const meta = r.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata) ? r.metadata : {}
  const revRaw = Number(meta['revision'])
  const revision = Number.isSafeInteger(revRaw) && revRaw >= 1 ? revRaw : 1
  return {
    botId: r.bot_id,
    key: r.mem_key,
    content: r.content,
    metadata: meta,
    updatedBy: r.updated_by,
    projectId: r.project_id ?? (typeof meta['projectId'] === 'string' ? meta['projectId'] : null),
    privacy: normalizePrivacy(r.privacy ?? meta['privacy']),
    revision,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  }
}

export interface BotKvQueryScope {
  projectId?: string | null | undefined
  includePrivate?: boolean | undefined
  includeSensitive?: boolean | undefined
}

export class BotKvMemoryService {
  private readonly db: Db
  private readonly now: () => number

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  private privacyAllowlist(scope: BotKvQueryScope): BotKvPrivacy[] {
    const allowed: BotKvPrivacy[] = ['normal']
    if (scope.includePrivate) allowed.push('private')
    if (scope.includeSensitive) allowed.push('sensitive')
    return allowed
  }

  async get(
    botId: string,
    key: string,
    optsOrRunner: BotKvQueryScope | SqlRunner = this.db,
    maybeRunner?: SqlRunner,
  ): Promise<BotKvMemoryEntry | null> {
    const isRunner = optsOrRunner && typeof (optsOrRunner as SqlRunner).query === 'function'
    const scope: BotKvQueryScope = isRunner ? {} : (optsOrRunner as BotKvQueryScope)
    const q: SqlRunner = isRunner ? (optsOrRunner as SqlRunner) : (maybeRunner ?? this.db)
    const cleanBot = normalizeBotId(botId)
    const cleanKey = normalizeKey(key)
    const allowedPrivacy = this.privacyAllowlist(scope)

    const params: unknown[] = [cleanBot, cleanKey, allowedPrivacy]
    let projectClause = ''
    if (scope.projectId !== undefined) {
      if (scope.projectId === null) {
        projectClause = 'AND project_id IS NULL'
      } else {
        params.push(scope.projectId.trim())
        projectClause = `AND project_id = $${params.length}`
      }
    }

    const res = await q.query<BotKvMemoryRow>(
      `SELECT * FROM bot_kv_memory
        WHERE bot_id = $1
          AND mem_key = $2
          AND privacy = ANY($3::text[])
          ${projectClause}
        LIMIT 1`,
      params,
    )
    return res.rows[0] ? rowToEntry(res.rows[0]) : null
  }

  async set(
    botId: string,
    key: string,
    content: string,
    opts: {
      metadata?: Record<string, unknown> | undefined
      updatedBy?: string | null | undefined
      projectId?: string | null | undefined
      privacy?: BotKvPrivacy | undefined
      allowSensitiveOverwrite?: boolean | undefined
      now?: number | undefined
    } = {},
    q: SqlRunner = this.db,
  ): Promise<BotKvMemoryEntry> {
    const cleanBot = normalizeBotId(botId)
    const cleanKey = normalizeKey(key)
    if (typeof content !== 'string' || content.length > MAX_KV_MEMORY_CONTENT_CHARS || content.includes('\u0000')) {
      throw new ProtocolError('E_VALIDATION', `bot_kv_memory content is invalid or exceeds ${MAX_KV_MEMORY_CONTENT_CHARS} chars`)
    }
    const privacy = normalizePrivacy(opts.privacy)
    if (cleanBot === SHARED_KV_MEMORY_BOT_ID && privacy === 'sensitive') {
      throw new ProtocolError('E_FORBIDDEN', 'sensitive memory entries cannot be written to shared memory')
    }
    if (opts.metadata !== undefined) {
      if (typeof opts.metadata !== 'object' || opts.metadata === null || Array.isArray(opts.metadata) || hasForbiddenKeysDeep(opts.metadata, 0, 8)) {
        throw new ProtocolError('E_VALIDATION', 'invalid bot_kv_memory metadata')
      }
      const rawMetaJson = JSON.stringify(opts.metadata)
      if (Buffer.byteLength(rawMetaJson, 'utf8') > MAX_KV_MEMORY_METADATA_BYTES) {
        throw new ProtocolError('E_VALIDATION', `bot_kv_memory metadata exceeds ${MAX_KV_MEMORY_METADATA_BYTES} bytes`)
      }
    }
    const projectId = typeof opts.projectId === 'string' && opts.projectId.trim() !== '' ? opts.projectId.trim() : null
    const now = opts.now ?? this.now()

    const exec = async (runner: SqlRunner): Promise<BotKvMemoryEntry> => {
      await runner.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [KV_MEMORY_LOCK_NS, cleanBot])
      const existing = (await runner.query<{
        project_id: string | null
        privacy: BotKvPrivacy | null
        metadata: Record<string, unknown> | null
      }>(
        `SELECT project_id, privacy, metadata FROM bot_kv_memory WHERE bot_id = $1 AND mem_key = $2 FOR UPDATE`,
        [cleanBot, cleanKey],
      )).rows[0]

      if (existing) {
        const existingProjectId = existing.project_id ?? null
        if (existingProjectId !== projectId) {
          throw new ProtocolError('E_FORBIDDEN', 'cannot overwrite bot_kv_memory key owned by another project scope')
        }
        const existingPrivacy = normalizePrivacy(existing.privacy ?? existing.metadata?.['privacy'])
        if (existingPrivacy === 'sensitive' && opts.allowSensitiveOverwrite !== true) {
          throw new ProtocolError('E_FORBIDDEN', 'cannot overwrite or downgrade sensitive bot_kv_memory entry')
        }
      } else {
        const countRes = await runner.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM bot_kv_memory WHERE bot_id = $1`,
          [cleanBot],
        )
        const count = Number(countRes.rows[0]?.cnt ?? 0)
        if (count >= MAX_KV_MEMORY_ENTRIES_PER_BOT) {
          throw new ProtocolError('E_VALIDATION', `bot_kv_memory entry limit (${MAX_KV_MEMORY_ENTRIES_PER_BOT}) exceeded for bot`)
        }
      }

      const prevRevRaw = Number(existing?.metadata?.['revision'])
      const nextRevision = Number.isSafeInteger(prevRevRaw) && prevRevRaw >= 1 ? prevRevRaw + 1 : (existing ? 2 : 1)
      const mergedMeta: Record<string, unknown> = {
        ...(opts.metadata ?? {}),
        revision: nextRevision,
        ...(projectId ? { projectId } : {}),
        privacy,
      }
      const metaJson = JSON.stringify(mergedMeta)
      if (Buffer.byteLength(metaJson, 'utf8') > MAX_KV_MEMORY_METADATA_BYTES + 512) {
        throw new ProtocolError('E_VALIDATION', `bot_kv_memory metadata exceeds ${MAX_KV_MEMORY_METADATA_BYTES} bytes`)
      }

      const res = await runner.query<BotKvMemoryRow>(
        `INSERT INTO bot_kv_memory (bot_id, mem_key, content, metadata, updated_by, project_id, privacy, created_at, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $8)
         ON CONFLICT (bot_id, mem_key) DO UPDATE
           SET content = EXCLUDED.content,
               metadata = EXCLUDED.metadata,
               updated_by = EXCLUDED.updated_by,
               project_id = EXCLUDED.project_id,
               privacy = EXCLUDED.privacy,
               updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [cleanBot, cleanKey, content, metaJson, opts.updatedBy ?? null, projectId, privacy, now],
      )
      return rowToEntry(res.rows[0]!)
    }

    if (typeof (q as Db).tx === 'function') {
      return (q as Db).tx((tx: Tx) => exec(tx))
    }
    return exec(q)
  }

  async delete(
    botId: string,
    key: string,
    optsOrRunner: BotKvQueryScope | SqlRunner = this.db,
    maybeRunner?: SqlRunner,
  ): Promise<boolean> {
    const isRunner = optsOrRunner && typeof (optsOrRunner as SqlRunner).query === 'function'
    const scope: BotKvQueryScope = isRunner ? {} : (optsOrRunner as BotKvQueryScope)
    const q: SqlRunner = isRunner ? (optsOrRunner as SqlRunner) : (maybeRunner ?? this.db)
    const cleanBot = normalizeBotId(botId)
    const cleanKey = normalizeKey(key)
    const allowedPrivacy = this.privacyAllowlist(scope)
    const params: unknown[] = [cleanBot, cleanKey, allowedPrivacy]
    let projectClause = ''
    if (scope.projectId !== undefined) {
      if (scope.projectId === null) projectClause = 'AND project_id IS NULL'
      else {
        params.push(scope.projectId.trim())
        projectClause = `AND project_id = $${params.length}`
      }
    }
    const res = await q.query(
      `DELETE FROM bot_kv_memory WHERE bot_id = $1 AND mem_key = $2 AND privacy = ANY($3::text[]) ${projectClause}`,
      params,
    )
    return (res.rowCount ?? 0) > 0
  }

  async list(
    botId: string,
    opts: {
      prefix?: string | undefined
      limit?: number | undefined
      projectId?: string | null | undefined
      includePrivate?: boolean | undefined
      includeSensitive?: boolean | undefined
    } = {},
  ): Promise<BotKvMemoryEntry[]> {
    const cleanBot = normalizeBotId(botId)
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 500))
    const prefix = opts.prefix?.trim()
    const allowedPrivacy = this.privacyAllowlist(opts)
    const params: unknown[] = [cleanBot, allowedPrivacy]
    const clauses: string[] = ['bot_id = $1', 'privacy = ANY($2::text[])']

    if (opts.projectId !== undefined) {
      if (opts.projectId === null) {
        clauses.push('project_id IS NULL')
      } else {
        params.push(opts.projectId.trim())
        clauses.push(`project_id = $${params.length}`)
      }
    }
    if (prefix) {
      params.push(`${prefix.replace(/[\\%_]/g, '\\$&')}%`)
      clauses.push(`mem_key LIKE $${params.length} ESCAPE '\\'`)
    }
    params.push(limit)
    const res = await this.db.query<BotKvMemoryRow>(
      `SELECT * FROM bot_kv_memory
        WHERE ${clauses.join(' AND ')}
        ORDER BY updated_at DESC, mem_key ASC
        LIMIT $${params.length}`,
      params,
    )
    return res.rows.map(rowToEntry)
  }

  async search(
    botId: string,
    query: string,
    optsOrLimit:
      | number
      | {
          limit?: number | undefined
          projectId?: string | null | undefined
          includePrivate?: boolean | undefined
          includeSensitive?: boolean | undefined
        } = 20,
  ): Promise<BotKvMemoryEntry[]> {
    const opts = typeof optsOrLimit === 'number' ? { limit: optsOrLimit } : optsOrLimit
    const q = query.trim()
    if (!q) return this.list(botId, opts)
    const cleanBot = normalizeBotId(botId)
    const escaped = `%${q.replace(/[\\%_]/g, '\\$&')}%`
    const allowedPrivacy = this.privacyAllowlist(opts)
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 100))
    const params: unknown[] = [cleanBot, allowedPrivacy, escaped]
    const clauses: string[] = [
      'bot_id = $1',
      'privacy = ANY($2::text[])',
      `(mem_key ILIKE $3 ESCAPE '\\' OR content ILIKE $3 ESCAPE '\\')`,
    ]
    if (opts.projectId !== undefined) {
      if (opts.projectId === null) clauses.push('project_id IS NULL')
      else {
        params.push(opts.projectId.trim())
        clauses.push(`project_id = $${params.length}`)
      }
    }
    params.push(limit)
    const res = await this.db.query<BotKvMemoryRow>(
      `SELECT * FROM bot_kv_memory
        WHERE ${clauses.join(' AND ')}
        ORDER BY updated_at DESC, mem_key ASC
        LIMIT $${params.length}`,
      params,
    )
    return res.rows.map(rowToEntry)
  }

  /**
   * Assemble bounded Bot memory context directly from `bot_kv_memory` when `anywhere.docs` is disabled.
   * Strictly isolates by `bot_id`, `project_id`, and `privacy` (`sensitive` entries excluded by default).
   */
  async buildFallbackMemoryContext(opts: {
    botId: string
    projectId?: string | null | undefined
    includeShared?: boolean | undefined
    includePrivate?: boolean | undefined
    maxChars?: number | undefined
  }): Promise<{
    text: string
    hash: string
    ownEntries: BotKvMemoryEntry[]
    sharedEntries: BotKvMemoryEntry[]
  }> {
    const maxChars = Math.max(500, Math.min(opts.maxChars ?? 6_000, 32_000))
    const [ownEntries, sharedEntries] = await Promise.all([
      this.list(opts.botId, {
        ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
        includePrivate: opts.includePrivate === true,
        includeSensitive: false,
        limit: 40,
      }),
      opts.includeShared !== false
        ? this.list(SHARED_KV_MEMORY_BOT_ID, {
            projectId: null,
            includePrivate: false,
            includeSensitive: false,
            limit: 20,
          })
        : Promise.resolve([]),
    ])

    const lines: string[] = []
    if (ownEntries.length > 0) {
      lines.push(`[Bot KV Memory: ${opts.botId}]`)
      for (const e of ownEntries) {
        lines.push(`- ${e.key}: ${e.content.replace(/\s+/g, ' ').trim().slice(0, 600)}`)
      }
    }
    if (sharedEntries.length > 0) {
      if (lines.length > 0) lines.push('')
      lines.push('[Shared KV Memory]')
      for (const e of sharedEntries) {
        lines.push(`- ${e.key}: ${e.content.replace(/\s+/g, ' ').trim().slice(0, 600)}`)
      }
    }
    let text = lines.join('\n').trim()
    if (text.length > maxChars) {
      text = text.slice(0, Math.max(0, maxChars - 24)).trimEnd() + '\n… [kv memory truncated]'
    }
    const hash = createHash('sha256')
      .update(
        JSON.stringify({
          own: ownEntries.map((e) => [e.key, e.revision, e.updatedAt]),
          shared: sharedEntries.map((e) => [e.key, e.revision, e.updatedAt]),
        }),
      )
      .digest('hex')
    return { text, hash, ownEntries, sharedEntries }
  }
}
