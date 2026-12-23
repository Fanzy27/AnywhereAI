/**
 * Safe bidirectional Codex Desktop (`~/.codex`) <-> CLI (`CODEX_HOME`, e.g. `~/.codex-gw`) session interop.
 *
 * Guarantees:
 *  - NEVER reads, writes, or touches `config.toml` or `auth.json` in either Codex home.
 *  - Uses Node 24's built-in `node:sqlite` (`DatabaseSync`, loaded dynamically so older runtimes degrade cleanly).
 *  - Inspects the target `threads` table via `PRAGMA table_info(threads)` so it works cleanly across Codex versions.
 *  - Sets `PRAGMA busy_timeout = 3000` so concurrent Codex Desktop app access never causes lock failures.
 *  - Copies rollout JSONL atomically (`tmp` + `rename`) before upserting the SQLite index row.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { cleanSessionTitle, deriveSessionTitle } from '@anywhereai/protocol'
import { scanCodexSessions, parseCodexRollout } from './codex.ts'
import { findCodexRolloutFile } from './transcript-import.ts'
import type { DiscoveredSession } from './types.ts'

interface SqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>
  get(...params: unknown[]): Record<string, unknown> | undefined
  run(...params: unknown[]): unknown
}

interface SqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
  close(): void
}

type DatabaseSyncCtor = new (path: string, opts?: { readOnly?: boolean }) => SqliteDatabase

let cachedDbCtor: DatabaseSyncCtor | null | undefined

async function getDatabaseSync(): Promise<DatabaseSyncCtor | null> {
  if (cachedDbCtor !== undefined) return cachedDbCtor
  try {
    const mod = (await import('node:sqlite')) as { DatabaseSync?: DatabaseSyncCtor }
    cachedDbCtor = typeof mod.DatabaseSync === 'function' ? mod.DatabaseSync : null
  } catch {
    cachedDbCtor = null
  }
  return cachedDbCtor
}

/** Find the highest-versioned `state_*.sqlite` database inside a Codex home (e.g. `state_5.sqlite`). */
export function findCodexStateDb(codexHome: string): string | undefined {
  if (!codexHome || !existsSync(codexHome)) return undefined
  let names: string[]
  try { names = readdirSync(codexHome) } catch { return undefined }
  const matches = names
    .map((name) => {
      const m = /^state_(\d+)\.sqlite$/.exec(name)
      return m ? { name, ver: Number.parseInt(m[1]!, 10) } : undefined
    })
    .filter((x): x is { name: string; ver: number } => x !== undefined)
    .sort((a, b) => b.ver - a.ver)
  return matches[0] ? join(codexHome, matches[0].name) : undefined
}

function getTableColumns(db: SqliteDatabase, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all()
  return new Set(rows.map((r) => String(r['name'] ?? '')).filter(Boolean))
}

function toMsEpoch(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return undefined
  return v < 1e11 ? Math.round(v * 1000) : Math.round(v)
}

/**
 * List sessions from a Codex home (e.g. `~/.codex` for Codex Desktop or `~/.codex-gw` for CLI wrapper),
 * combining SQLite `threads` metadata (exact titles, models, rollout paths) with on-disk rollout scanning.
 */
export async function listCodexStoreSessions(opts: {
  root: string
  sourceStore: string
  sourceLabel: string
  limit?: number
}): Promise<DiscoveredSession[]> {
  if (!opts.root || !existsSync(opts.root)) return []
  const byId = new Map<string, DiscoveredSession>()
  const archivedIds = new Set<string>()
  const subagentIds = new Set<string>()
  const limit = opts.limit ?? 500

  // 1. Read SQLite `threads` index if available (fast + carries exact Codex Desktop title/name/model)
  const dbPath = findCodexStateDb(opts.root)
  const DbCtor = dbPath ? await getDatabaseSync() : null
  if (dbPath && DbCtor) {
    let db: SqliteDatabase | undefined
    try {
      db = new DbCtor(dbPath, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 3000')
      const cols = getTableColumns(db, 'threads')
      if (cols.has('id') && cols.has('rollout_path')) {
        if (cols.has('archived')) {
          try {
            const archivedRows = db.prepare('SELECT id FROM threads WHERE COALESCE(archived, 0) != 0').all()
            for (const ar of archivedRows) {
              if (typeof ar['id'] === 'string' && ar['id']) archivedIds.add(ar['id'])
            }
          } catch { /* ignore */ }
        }
        const selectCols = [
          'id', 'rollout_path', 'created_at', 'updated_at', 'cwd', 'title', 'archived',
          'first_user_message', 'model', 'created_at_ms', 'updated_at_ms', 'name', 'source',
        ].filter((c) => cols.has(c))
        const whereArchived = cols.has('archived') ? 'WHERE COALESCE(archived, 0) = 0' : ''
        const orderCol = cols.has('updated_at_ms') ? 'updated_at_ms' : cols.has('updated_at') ? 'updated_at' : 'rowid'
        // Over-fetch slightly before filtering internal subagent rows so we still return up to `limit` user sessions.
        const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM threads ${whereArchived} ORDER BY ${orderCol} DESC LIMIT ?`).all(limit * 2)
        for (const r of rows) {
          const id = typeof r['id'] === 'string' ? r['id'] : ''
          if (!id) continue
          // Skip subagent/internal threads
          const src = typeof r['source'] === 'string' ? r['source'] : ''
          if (src.includes('subAgent') || src.includes('subagent') || src === 'internal') {
            subagentIds.add(id)
            continue
          }
          if (byId.size >= limit) continue
          const rolloutPath = typeof r['rollout_path'] === 'string' ? r['rollout_path'] : ''
          const rawTitle =
            (typeof r['name'] === 'string' && r['name'].trim()) ||
            (typeof r['title'] === 'string' && r['title'].trim()) ||
            (typeof r['first_user_message'] === 'string' && r['first_user_message'].trim()) ||
            '(untitled)'
          const lastAt = toMsEpoch(r['updated_at_ms']) ?? toMsEpoch(r['updated_at'])
          const createdAt = toMsEpoch(r['created_at_ms']) ?? toMsEpoch(r['created_at'])
          const cwd = typeof r['cwd'] === 'string' && r['cwd'] ? r['cwd'] : undefined
          const model = typeof r['model'] === 'string' && r['model'] ? r['model'] : undefined
          byId.set(id, {
            engine: 'codex',
            engineRef: id,
            ...(cwd ? { cwd } : {}),
            title: rawTitle.replace(/\s+/g, ' ').trim().slice(0, 200),
            ...(lastAt !== undefined ? { lastAt } : {}),
            ...(createdAt !== undefined ? { createdAt } : {}),
            startedBy: 'device',
            file: rolloutPath,
            recent: [],
            skippedLines: 0,
            format: 'codex-sqlite',
            ...(model ? { model } : {}),
            sourceStore: opts.sourceStore,
            sourceLabel: opts.sourceLabel,
            canImportHistory: Boolean(rolloutPath && existsSync(rolloutPath)),
          })
        }
      }
    } catch {
      // Fall back to filesystem scan below
    } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  // 2. Supplement with on-disk rollout files (in case a fresh session hasn't been indexed or SQLite is absent)
  //    and propagate live rollout `externalState` + newer `lastAt` onto SQLite rows.
  for (const s of scanCodexSessions({ root: opts.root, maxFiles: Math.max(limit, 500), includeSubagents: false })) {
    if (archivedIds.has(s.engineRef) || subagentIds.has(s.engineRef) || s.isSubagent) continue
    const existing = byId.get(s.engineRef)
    if (!existing) {
      byId.set(s.engineRef, {
        ...s,
        sourceStore: opts.sourceStore,
        sourceLabel: opts.sourceLabel,
        canImportHistory: true,
      })
    } else {
      if (!existing.file || !existsSync(existing.file)) {
        existing.file = s.file
        existing.canImportHistory = true
        if (!existing.cwd && s.cwd) existing.cwd = s.cwd
      }
      if (s.externalState !== undefined) existing.externalState = s.externalState
      if (s.lastAt !== undefined && (existing.lastAt === undefined || s.lastAt > existing.lastAt)) {
        existing.lastAt = s.lastAt
      }
    }
  }

  return [...byId.values()]
    .sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
    .slice(0, limit)
}

export interface MirrorCodexThreadOptions {
  sourceHome: string
  targetHome: string
  threadId: string
  title?: string | undefined
  cwd?: string | undefined
  /** Originator recorded in target SQLite (`'Codex Desktop'` makes Codex Desktop treat it as a first-class user thread). */
  originator?: string | undefined
}

export interface MirrorCodexThreadResult {
  mirrored: boolean
  targetRolloutPath?: string
  indexedInSqlite: boolean
  reason?: string
  /** Source rollout that was copied (lets repeated mirrors of an unchanged rollout be skipped). */
  sourceRollout?: string
}

function deriveTargetRolloutPath(sourceHome: string, targetHome: string, sourceRollout: string, createdAtMs: number): string {
  const sessionsRoot = join(sourceHome, 'sessions')
  const rel = relative(sessionsRoot, sourceRollout)
  if (rel && !rel.startsWith('..') && !rel.startsWith('/')) {
    return join(targetHome, 'sessions', rel)
  }
  const d = new Date(createdAtMs || Date.now())
  const yyyy = String(d.getFullYear())
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return join(targetHome, 'sessions', yyyy, mm, dd, basename(sourceRollout))
}

/**
 * Safely mirror ONE Codex thread (rollout JSONL + SQLite `threads` row) from `sourceHome` to `targetHome`.
 * NEVER touches `config.toml`, `auth.json`, or any other account file.
 */
/**
 * Last successful mirror per (homes, thread, options). Each import page used to re-open both SQLite stores, re-parse
 * and re-copy the whole rollout; an unchanged source rollout (same size/mtime/ino) whose copy still exists is skipped
 * for up to `MIRROR_MEMO_TTL_MS`.
 */
const mirrorMemo = new Map<string, { source: string; stamp: string; at: number; result: MirrorCodexThreadResult }>()
const MIRROR_MEMO_MAX = 256
/** Re-run the full mirror at least this often anyway, so an externally removed index row is restored. */
const MIRROR_MEMO_TTL_MS = 60_000
const rolloutStamp = (file: string): string | undefined => {
  try { const st = statSync(file); return `${String(st.size)}:${String(st.mtimeMs)}:${String(st.ino)}` } catch { return undefined }
}

export async function mirrorCodexThread(opts: MirrorCodexThreadOptions): Promise<MirrorCodexThreadResult> {
  if (!opts.sourceHome || !opts.targetHome || !opts.threadId) {
    return { mirrored: false, indexedInSqlite: false, reason: 'missing arguments' }
  }
  const memoKey = [resolve(opts.sourceHome), resolve(opts.targetHome), opts.threadId, opts.title ?? '', opts.cwd ?? '', opts.originator ?? ''].join('\u0000')
  const memo = mirrorMemo.get(memoKey)
  if (memo !== undefined) {
    if (Date.now() - memo.at <= MIRROR_MEMO_TTL_MS && rolloutStamp(memo.source) === memo.stamp && memo.result.targetRolloutPath !== undefined && existsSync(memo.result.targetRolloutPath)) return memo.result
    mirrorMemo.delete(memoKey)
  }
  const result = await mirrorCodexThreadUncached(opts)
  if (result.mirrored && result.indexedInSqlite && result.sourceRollout !== undefined) {
    const stamp = rolloutStamp(result.sourceRollout)
    if (stamp !== undefined) {
      mirrorMemo.set(memoKey, { source: result.sourceRollout, stamp, at: Date.now(), result })
      if (mirrorMemo.size > MIRROR_MEMO_MAX) { const k = mirrorMemo.keys().next().value; if (k !== undefined) mirrorMemo.delete(k) }
    }
  }
  return result
}

async function mirrorCodexThreadUncached(opts: MirrorCodexThreadOptions): Promise<MirrorCodexThreadResult> {
  if (resolve(opts.sourceHome) === resolve(opts.targetHome)) {
    return { mirrored: false, indexedInSqlite: false, reason: 'same codex home' }
  }
  if (!existsSync(opts.targetHome)) {
    return { mirrored: false, indexedInSqlite: false, reason: 'target codex home does not exist' }
  }

  const DbCtor = await getDatabaseSync()
  let sourceRow: Record<string, unknown> | undefined
  const sourceDbPath = findCodexStateDb(opts.sourceHome)
  if (sourceDbPath && DbCtor) {
    let sdb: SqliteDatabase | undefined
    try {
      sdb = new DbCtor(sourceDbPath, { readOnly: true })
      sdb.exec('PRAGMA busy_timeout = 3000')
      sourceRow = sdb.prepare('SELECT * FROM threads WHERE id = ?').get(opts.threadId)
    } catch { /* fall back to rollout file */ } finally {
      try { sdb?.close() } catch { /* ignore */ }
    }
  }

  let sourceRollout = typeof sourceRow?.['rollout_path'] === 'string' && existsSync(sourceRow['rollout_path'])
    ? sourceRow['rollout_path']
    : findCodexRolloutFile(opts.sourceHome, opts.threadId)
  if (!sourceRollout || !existsSync(sourceRollout)) {
    return { mirrored: false, indexedInSqlite: false, reason: 'source rollout not found' }
  }

  const parsed = parseCodexRollout(sourceRollout)
  const nowMs = Date.now()
  const nowSec = Math.floor(nowMs / 1000)
  const createdAtMs = toMsEpoch(sourceRow?.['created_at_ms']) ?? toMsEpoch(sourceRow?.['created_at']) ?? parsed.createdAt ?? nowMs
  const updatedAtMs = toMsEpoch(sourceRow?.['updated_at_ms']) ?? toMsEpoch(sourceRow?.['updated_at']) ?? parsed.lastAt ?? nowMs
  const createdAtSec = Math.floor(createdAtMs / 1000)
  const updatedAtSec = Math.floor(updatedAtMs / 1000)

  const targetRolloutPath = deriveTargetRolloutPath(opts.sourceHome, opts.targetHome, sourceRollout, createdAtMs)
  mkdirSync(dirname(targetRolloutPath), { recursive: true })
  const tmp = `${targetRolloutPath}.tmp-${randomUUID().slice(0, 8)}`
  copyFileSync(sourceRollout, tmp)
  renameSync(tmp, targetRolloutPath)

  // Upsert into target `state_*.sqlite` if it exists and has a `threads` table
  const targetDbPath = findCodexStateDb(opts.targetHome)
  if (!targetDbPath || !DbCtor) {
    return { mirrored: true, targetRolloutPath, indexedInSqlite: false }
  }

  let tdb: SqliteDatabase | undefined
  try {
    tdb = new DbCtor(targetDbPath)
    tdb.exec('PRAGMA busy_timeout = 3000')
    const cols = getTableColumns(tdb, 'threads')
    if (!cols.has('id') || !cols.has('rollout_path')) {
      return { mirrored: true, targetRolloutPath, indexedInSqlite: false }
    }

    const title = (
      opts.title?.trim()
      || (typeof sourceRow?.['title'] === 'string' ? cleanSessionTitle(sourceRow['title'], { fromModel: false }) : undefined)
      || deriveSessionTitle(parsed.firstUser ?? '')
      || '(untitled)'
    ).slice(0, 500)
    const firstUser = (typeof sourceRow?.['first_user_message'] === 'string' && sourceRow['first_user_message']) || parsed.firstUser || title
    const cwd = opts.cwd || (typeof sourceRow?.['cwd'] === 'string' && sourceRow['cwd']) || parsed.cwd || opts.targetHome
    const candidateValues: Record<string, unknown> = {
      ...(sourceRow ?? {}),
      id: opts.threadId,
      rollout_path: targetRolloutPath,
      created_at: createdAtSec,
      updated_at: updatedAtSec,
      created_at_ms: createdAtMs,
      updated_at_ms: updatedAtMs,
      recency_at: updatedAtSec,
      recency_at_ms: updatedAtMs,
      source: 'vscode',
      thread_source: 'user',
      originator: opts.originator ?? 'Codex Desktop',
      model_provider: (typeof sourceRow?.['model_provider'] === 'string' && sourceRow['model_provider']) || 'openai',
      cwd,
      title,
      name: title,
      preview: firstUser.slice(0, 500),
      first_user_message: firstUser.slice(0, 2_000),
      sandbox_policy: (typeof sourceRow?.['sandbox_policy'] === 'string' && sourceRow['sandbox_policy']) || '{"type":"workspace-write"}',
      approval_mode: (typeof sourceRow?.['approval_mode'] === 'string' && sourceRow['approval_mode']) || 'on-request',
      tokens_used: typeof sourceRow?.['tokens_used'] === 'number' ? sourceRow['tokens_used'] : 0,
      has_user_event: 1,
      archived: 0,
      cli_version: (typeof sourceRow?.['cli_version'] === 'string' && sourceRow['cli_version']) || '0.167.0',
      is_pinned: typeof sourceRow?.['is_pinned'] === 'number' ? sourceRow['is_pinned'] : 0,
      history_mode: (typeof sourceRow?.['history_mode'] === 'string' && sourceRow['history_mode']) || 'default',
    }

    const writeCols = [...cols].filter((c) => candidateValues[c] !== undefined)
    const placeholders = writeCols.map(() => '?').join(', ')
    const updateCols = writeCols.filter((c) => c !== 'id' && c !== 'created_at' && c !== 'created_at_ms')
    const updateClause = updateCols.map((c) => `${c} = excluded.${c}`).join(', ')
    const sql = `INSERT INTO threads (${writeCols.join(', ')}) VALUES (${placeholders}) ON CONFLICT(id) DO UPDATE SET ${updateClause}`
    tdb.prepare(sql).run(...writeCols.map((c) => candidateValues[c]))
    return { mirrored: true, targetRolloutPath, indexedInSqlite: true, sourceRollout }
  } catch (err) {
    return {
      mirrored: true,
      targetRolloutPath,
      indexedInSqlite: false,
      reason: err instanceof Error ? err.message : String(err),
    }
  } finally {
    try { tdb?.close() } catch { /* ignore */ }
  }
}

/** Update the visible thread title directly in a Codex home's `state_*.sqlite` (best-effort). */
export async function updateCodexStoreTitle(codexHome: string, threadId: string, title: string): Promise<boolean> {
  const dbPath = findCodexStateDb(codexHome)
  const DbCtor = dbPath ? await getDatabaseSync() : null
  if (!dbPath || !DbCtor) return false
  let db: SqliteDatabase | undefined
  try {
    db = new DbCtor(dbPath)
    db.exec('PRAGMA busy_timeout = 3000')
    const cols = getTableColumns(db, 'threads')
    const sets: string[] = []
    const params: unknown[] = []
    if (cols.has('title')) { sets.push('title = ?'); params.push(title) }
    if (cols.has('name')) { sets.push('name = ?'); params.push(title) }
    if (sets.length === 0) return false
    params.push(threadId)
    const res = db.prepare(`UPDATE threads SET ${sets.join(', ')} WHERE id = ?`).run(...params) as { changes?: number }
    return (res?.changes ?? 0) > 0
  } catch {
    return false
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}
