/**
 * Isolated Plugin Storage Service (`0.2.0` Phase 2A, `design-final.md` §5.4).
 *
 * Provides strictly tenant-isolated storage primitives for third-party and official plugins:
 *  1. `plugin_kv_store`      — Key-Value JSON store isolated by `plugin_id` (`storage:kv`)
 *  2. `plugin_collections`   — Document collection store isolated by `(plugin_id, collection, doc_id)` (`storage:kv`)
 *  3. `plugin_blobs`         — Content-addressed disk blobs + metadata under `<AA_DATA_DIR>/plugins/blobs/<pluginId>/` (`storage:blobs`)
 *  4. Isolated `node:sqlite` — Physical per-plugin SQLite DB file `<AA_DATA_DIR>/plugins/data/<pluginId>/db.sqlite` (`storage:sqlite`)
 *
 * Security invariants:
 *  - Every operation enforces the plugin's declared storage permission via `hasPermission`.
 *  - `pluginId` is strictly validated against `PLUGIN_ID_RE` and canonicalized inside `<AA_DATA_DIR>/plugins/`
 *    so path traversal (`..`, symlinks, null bytes) is physically impossible.
 *  - Purging deletes DB rows inside the PG transaction and removes disk files AFTER commit so rollbacks never lose files.
 */
import { createHash } from 'node:crypto'
import { constants as fsConstants, createReadStream, existsSync, lstatSync, mkdirSync, openSync, closeSync, readSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type ReadStream } from 'node:fs'
import { open as fsOpen } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ProtocolError } from '@anywhereai/protocol'
import type { Db, Tx } from '../../db/pool.ts'
import { newId } from '../../util/ids.ts'
import { PLUGIN_ID_RE, type DataSensitivity, type PluginPermission } from './types.ts'

const SAFE_KEY_RE = /^[A-Za-z0-9._:/-]{1,256}$/
const SAFE_COLLECTION_RE = /^[A-Za-z0-9._-]{1,120}$/
const SAFE_BLOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,128}$/
const SAFE_MIME_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i
const MAX_KV_BYTES = 256 * 1024
const MAX_DOC_BYTES = 512 * 1024
const MAX_BLOB_BYTES = 50 * 1024 * 1024

export interface PluginKvEntry {
  pluginId: string
  key: string
  value: unknown
  sensitivity: DataSensitivity
  updatedAt: number
}

export interface PluginCollectionDoc {
  pluginId: string
  collection: string
  docId: string
  doc: Record<string, unknown>
  sensitivity: DataSensitivity
  createdAt: number
  updatedAt: number
}

export interface PluginBlobMeta {
  pluginId: string
  blobId: string
  mimeType: string
  sizeBytes: number
  sha256: string
  storageRelPath: string
  sensitivity: DataSensitivity
  meta: Record<string, unknown>
  createdAt: number
}

export interface PluginStorageUsage {
  pluginId: string
  kvEntries: number
  collectionDocs: number
  blobCount: number
  blobBytes: number
  sqliteBytes: number
  totalDiskBytes: number
}

export interface PluginStorageDeps {
  db: Db
  dataDir: string
  getPluginPermissions?: (pluginId: string) => readonly PluginPermission[] | undefined
  now?: () => number
}

function assertSafePluginId(pluginId: string): string {
  if (!PLUGIN_ID_RE.test(pluginId) || pluginId.includes('..') || pluginId.includes('/') || pluginId.includes('\\')) {
    throw new ProtocolError('E_VALIDATION', `invalid pluginId "${pluginId}"`, { pluginId })
  }
  return pluginId
}

function lstatOrNull(p: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(p)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw err
  }
}

function assertWithinRoot(root: string, target: string): string {
  const absRoot = resolve(root)
  const absTarget = resolve(target)
  const rel = relative(absRoot, absTarget)
  if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`) || isAbsolute(rel) || absTarget === absRoot) {
    throw new ProtocolError('E_FORBIDDEN', 'plugin storage path escaped isolated root')
  }
  // Defense against symlinks (including dangling symlinks) placed inside `<AA_DATA_DIR>/plugins/`.
  const rootLst = lstatOrNull(absRoot)
  if (rootLst?.isSymbolicLink()) {
    throw new ProtocolError('E_FORBIDDEN', 'plugin storage root must not be a symlink')
  }
  const realRoot = (() => {
    try { return rootLst ? realpathSync(absRoot) : absRoot } catch { return absRoot }
  })()
  const targetLst = lstatOrNull(absTarget)
  if (targetLst) {
    if (targetLst.isSymbolicLink()) {
      throw new ProtocolError('E_FORBIDDEN', 'symlinks are forbidden in plugin storage')
    }
    let realTarget: string
    try {
      realTarget = realpathSync(absTarget)
    } catch (err) {
      if (err instanceof ProtocolError) throw err
      throw new ProtocolError('E_FORBIDDEN', 'plugin storage path could not be verified')
    }
    const realRel = relative(realRoot, realTarget)
    if (!realRel || realRel.startsWith('..') || realRel.includes(`..${sep}`) || isAbsolute(realRel) || realTarget === realRoot) {
      throw new ProtocolError('E_FORBIDDEN', 'plugin storage realpath escaped isolated root')
    }
  } else {
    // Walk up to nearest existing ancestor via lstat (catches dangling symlinks on intermediate segments too!)
    let cur = dirname(absTarget)
    while (cur && cur !== dirname(cur)) {
      const ancLst = lstatOrNull(cur)
      if (ancLst) {
        if (ancLst.isSymbolicLink()) {
          throw new ProtocolError('E_FORBIDDEN', 'symlinks are forbidden in plugin storage')
        }
        let realAncestor: string
        try {
          realAncestor = realpathSync(cur)
        } catch (err) {
          if (err instanceof ProtocolError) throw err
          throw new ProtocolError('E_FORBIDDEN', 'plugin storage ancestor could not be verified')
        }
        const ancestorRel = relative(realRoot, realAncestor)
        if (realAncestor !== realRoot && (ancestorRel.startsWith('..') || ancestorRel.includes(`..${sep}`) || isAbsolute(ancestorRel))) {
          throw new ProtocolError('E_FORBIDDEN', 'plugin storage parent realpath escaped isolated root')
        }
        break
      }
      if (cur === absRoot) break
      cur = dirname(cur)
    }
  }
  return absTarget
}

const MAX_DIR_SIZE_DEPTH = 32

function dirByteSize(dir: string, depth = 0): number {
  if (depth > MAX_DIR_SIZE_DEPTH) return 0
  const lst = lstatOrNull(dir)
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return 0
  let total = 0
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.isSymbolicLink()) continue
    const full = join(dir, ent.name)
    if (ent.isDirectory()) total += dirByteSize(full, depth + 1)
    else if (ent.isFile()) {
      try { total += statSync(full).size } catch { /* ignore concurrent unlink */ }
    }
  }
  return total
}

export class PluginStorageService {
  private readonly db: Db
  private readonly dataDir: string
  private readonly getPluginPermissions: PluginStorageDeps['getPluginPermissions']
  private readonly now: () => number
  private readonly sqliteHandles = new Map<string, DatabaseSync>()

  constructor(deps: PluginStorageDeps) {
    this.db = deps.db
    this.dataDir = resolve(deps.dataDir)
    this.getPluginPermissions = deps.getPluginPermissions
    this.now = deps.now ?? Date.now
  }

  private assertPermission(pluginId: string, required: 'storage:kv' | 'storage:blobs' | 'storage:sqlite'): void {
    assertSafePluginId(pluginId)
    if (!this.getPluginPermissions) return
    const perms = this.getPluginPermissions(pluginId)
    if (!perms) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" is not installed`, { pluginId })
    }
    if (!perms.includes(required)) {
      throw new ProtocolError('E_FORBIDDEN', `plugin "${pluginId}" lacks required permission "${required}"`, {
        pluginId,
        permission: required,
      })
    }
  }

  getPluginDataDir(pluginId: string): string {
    const safe = assertSafePluginId(pluginId)
    const root = join(this.dataDir, 'plugins', 'data')
    return assertWithinRoot(root, join(root, safe))
  }

  getPluginBlobsDir(pluginId: string): string {
    const safe = assertSafePluginId(pluginId)
    const root = join(this.dataDir, 'plugins', 'blobs')
    return assertWithinRoot(root, join(root, safe))
  }

  getPluginRuntimeDir(pluginId: string): string {
    const safe = assertSafePluginId(pluginId)
    const root = join(this.dataDir, 'plugins', 'runtime')
    return assertWithinRoot(root, join(root, safe))
  }

  getPluginInstalledDir(pluginId: string): string {
    const safe = assertSafePluginId(pluginId)
    const root = join(this.dataDir, 'plugins', 'installed')
    return assertWithinRoot(root, join(root, safe))
  }

  /** Canonical physical SQLite database path: `<AA_DATA_DIR>/plugins/data/<pluginId>/db.sqlite`. */
  getSqlitePath(pluginId: string): string {
    return join(this.getPluginDataDir(pluginId), 'db.sqlite')
  }

  // ── 1. KV Store (`plugin_kv_store`) ────────────────────────────────────────────────────────────
  async kvGet(pluginId: string, key: string): Promise<PluginKvEntry | null> {
    this.assertPermission(pluginId, 'storage:kv')
    if (!SAFE_KEY_RE.test(key)) throw new ProtocolError('E_VALIDATION', 'invalid kv key')
    const row = (await this.db.query<{
      plugin_id: string; key: string; value_json: unknown; sensitivity: DataSensitivity; updated_at: number
    }>(
      `SELECT plugin_id, key, value_json, sensitivity, updated_at
         FROM plugin_kv_store
        WHERE plugin_id = $1 AND key = $2
        LIMIT 1`,
      [pluginId, key],
    )).rows[0]
    if (!row) return null
    return {
      pluginId: row.plugin_id,
      key: row.key,
      value: row.value_json,
      sensitivity: row.sensitivity,
      updatedAt: Number(row.updated_at),
    }
  }

  async kvSet(
    pluginId: string,
    key: string,
    value: unknown,
    opts: { sensitivity?: DataSensitivity } = {},
  ): Promise<PluginKvEntry> {
    this.assertPermission(pluginId, 'storage:kv')
    if (!SAFE_KEY_RE.test(key)) throw new ProtocolError('E_VALIDATION', 'invalid kv key')
    const serialized = JSON.stringify(value ?? null)
    if (Buffer.byteLength(serialized, 'utf8') > MAX_KV_BYTES) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `plugin kv value exceeds ${MAX_KV_BYTES} bytes`)
    }
    const sensitivity: DataSensitivity = opts.sensitivity ?? 'public'
    const now = this.now()
    await this.db.query(
      `INSERT INTO plugin_kv_store (plugin_id, key, value_json, sensitivity, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, $5)
       ON CONFLICT (plugin_id, key) DO UPDATE SET
         value_json = EXCLUDED.value_json,
         sensitivity = EXCLUDED.sensitivity,
         updated_at = EXCLUDED.updated_at`,
      [pluginId, key, serialized, sensitivity, now],
    )
    return { pluginId, key, value: JSON.parse(serialized), sensitivity, updatedAt: now }
  }

  async kvDelete(pluginId: string, key: string): Promise<boolean> {
    this.assertPermission(pluginId, 'storage:kv')
    if (!SAFE_KEY_RE.test(key)) throw new ProtocolError('E_VALIDATION', 'invalid kv key')
    const res = await this.db.query(
      `DELETE FROM plugin_kv_store WHERE plugin_id = $1 AND key = $2`,
      [pluginId, key],
    )
    return (res.rowCount ?? 0) > 0
  }

  async kvList(pluginId: string, opts: { prefix?: string; limit?: number } = {}): Promise<PluginKvEntry[]> {
    this.assertPermission(pluginId, 'storage:kv')
    const limit = Math.min(500, Math.max(1, opts.limit ?? 100))
    const rows = opts.prefix
      ? (await this.db.query<{
          plugin_id: string; key: string; value_json: unknown; sensitivity: DataSensitivity; updated_at: number
        }>(
          `SELECT plugin_id, key, value_json, sensitivity, updated_at
             FROM plugin_kv_store
            WHERE plugin_id = $1 AND key LIKE $2 ESCAPE '\\'
            ORDER BY key ASC
            LIMIT $3`,
          [pluginId, `${opts.prefix.replace(/[\\%_]/g, (m) => `\\${m}`)}%`, limit],
        )).rows
      : (await this.db.query<{
          plugin_id: string; key: string; value_json: unknown; sensitivity: DataSensitivity; updated_at: number
        }>(
          `SELECT plugin_id, key, value_json, sensitivity, updated_at
             FROM plugin_kv_store
            WHERE plugin_id = $1
            ORDER BY key ASC
            LIMIT $2`,
          [pluginId, limit],
        )).rows
    return rows.map((r) => ({
      pluginId: r.plugin_id,
      key: r.key,
      value: r.value_json,
      sensitivity: r.sensitivity,
      updatedAt: Number(r.updated_at),
    }))
  }

  // ── 2. Collections (`plugin_collections`) ──────────────────────────────────────────────────────
  async collectionPut(
    pluginId: string,
    collection: string,
    docId: string,
    doc: Record<string, unknown>,
    opts: { sensitivity?: DataSensitivity } = {},
  ): Promise<PluginCollectionDoc> {
    this.assertPermission(pluginId, 'storage:kv')
    if (!SAFE_COLLECTION_RE.test(collection)) throw new ProtocolError('E_VALIDATION', 'invalid collection name')
    if (!SAFE_KEY_RE.test(docId)) throw new ProtocolError('E_VALIDATION', 'invalid docId')
    const serialized = JSON.stringify(doc)
    if (Buffer.byteLength(serialized, 'utf8') > MAX_DOC_BYTES) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `collection doc exceeds ${MAX_DOC_BYTES} bytes`)
    }
    const sensitivity: DataSensitivity = opts.sensitivity ?? 'public'
    const now = this.now()
    const row = (await this.db.query<{
      plugin_id: string; collection: string; doc_id: string; doc_json: Record<string, unknown>; sensitivity: DataSensitivity; created_at: number; updated_at: number
    }>(
      `INSERT INTO plugin_collections (plugin_id, collection, doc_id, doc_json, sensitivity, created_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $6)
       ON CONFLICT (plugin_id, collection, doc_id) DO UPDATE SET
         doc_json = EXCLUDED.doc_json,
         sensitivity = EXCLUDED.sensitivity,
         updated_at = EXCLUDED.updated_at
       RETURNING plugin_id, collection, doc_id, doc_json, sensitivity, created_at, updated_at`,
      [pluginId, collection, docId, serialized, sensitivity, now],
    )).rows[0]!
    return {
      pluginId: row.plugin_id,
      collection: row.collection,
      docId: row.doc_id,
      doc: row.doc_json,
      sensitivity: row.sensitivity,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  async collectionGet(pluginId: string, collection: string, docId: string): Promise<PluginCollectionDoc | null> {
    this.assertPermission(pluginId, 'storage:kv')
    if (!SAFE_COLLECTION_RE.test(collection)) throw new ProtocolError('E_VALIDATION', 'invalid collection name')
    if (!SAFE_KEY_RE.test(docId)) throw new ProtocolError('E_VALIDATION', 'invalid docId')
    const row = (await this.db.query<{
      plugin_id: string; collection: string; doc_id: string; doc_json: Record<string, unknown>; sensitivity: DataSensitivity; created_at: number; updated_at: number
    }>(
      `SELECT plugin_id, collection, doc_id, doc_json, sensitivity, created_at, updated_at
         FROM plugin_collections
        WHERE plugin_id = $1 AND collection = $2 AND doc_id = $3
        LIMIT 1`,
      [pluginId, collection, docId],
    )).rows[0]
    if (!row) return null
    return {
      pluginId: row.plugin_id,
      collection: row.collection,
      docId: row.doc_id,
      doc: row.doc_json,
      sensitivity: row.sensitivity,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  async collectionDelete(pluginId: string, collection: string, docId: string): Promise<boolean> {
    this.assertPermission(pluginId, 'storage:kv')
    if (!SAFE_COLLECTION_RE.test(collection)) throw new ProtocolError('E_VALIDATION', 'invalid collection name')
    if (!SAFE_KEY_RE.test(docId)) throw new ProtocolError('E_VALIDATION', 'invalid docId')
    const res = await this.db.query(
      `DELETE FROM plugin_collections WHERE plugin_id = $1 AND collection = $2 AND doc_id = $3`,
      [pluginId, collection, docId],
    )
    return (res.rowCount ?? 0) > 0
  }

  async collectionQuery(
    pluginId: string,
    collection: string,
    opts: { limit?: number; offset?: number; filter?: Record<string, unknown> } = {},
  ): Promise<PluginCollectionDoc[]> {
    this.assertPermission(pluginId, 'storage:kv')
    if (!SAFE_COLLECTION_RE.test(collection)) throw new ProtocolError('E_VALIDATION', 'invalid collection name')
    const limit = Math.min(500, Math.max(1, opts.limit ?? 100))
    const offset = Math.max(0, opts.offset ?? 0)
    const hasFilter = opts.filter && Object.keys(opts.filter).length > 0
    const rows = hasFilter
      ? (await this.db.query<{
          plugin_id: string; collection: string; doc_id: string; doc_json: Record<string, unknown>; sensitivity: DataSensitivity; created_at: number; updated_at: number
        }>(
          `SELECT plugin_id, collection, doc_id, doc_json, sensitivity, created_at, updated_at
             FROM plugin_collections
            WHERE plugin_id = $1 AND collection = $2 AND doc_json @> $3::jsonb
            ORDER BY updated_at DESC, doc_id ASC
            LIMIT $4 OFFSET $5`,
          [pluginId, collection, JSON.stringify(opts.filter), limit, offset],
        )).rows
      : (await this.db.query<{
          plugin_id: string; collection: string; doc_id: string; doc_json: Record<string, unknown>; sensitivity: DataSensitivity; created_at: number; updated_at: number
        }>(
          `SELECT plugin_id, collection, doc_id, doc_json, sensitivity, created_at, updated_at
             FROM plugin_collections
            WHERE plugin_id = $1 AND collection = $2
            ORDER BY updated_at DESC, doc_id ASC
            LIMIT $3 OFFSET $4`,
          [pluginId, collection, limit, offset],
        )).rows
    return rows.map((r) => ({
      pluginId: r.plugin_id,
      collection: r.collection,
      docId: r.doc_id,
      doc: r.doc_json,
      sensitivity: r.sensitivity,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }))
  }

  // ── 3. Blobs (`plugin_blobs` + `<AA_DATA_DIR>/plugins/blobs/<pluginId>/<blobId>`) ──────────────
  async blobPut(
    pluginId: string,
    data: Buffer,
    mimeType: string,
    opts: { blobId?: string; sensitivity?: DataSensitivity; meta?: Record<string, unknown> } = {},
  ): Promise<PluginBlobMeta> {
    this.assertPermission(pluginId, 'storage:blobs')
    if (data.length > MAX_BLOB_BYTES) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `plugin blob exceeds ${MAX_BLOB_BYTES} bytes`)
    }
    const blobId = opts.blobId ?? newId('pblob')
    if (!SAFE_BLOB_ID_RE.test(blobId)) {
      throw new ProtocolError('E_VALIDATION', `invalid blobId "${blobId}"`)
    }
    const trimmedMime = mimeType.trim().slice(0, 120)
    if (trimmedMime && !SAFE_MIME_RE.test(trimmedMime)) {
      throw new ProtocolError('E_VALIDATION', `invalid blob mimeType "${trimmedMime}"`)
    }
    const cleanMime = trimmedMime || 'application/octet-stream'
    const sha256 = createHash('sha256').update(data).digest('hex')
    const blobDir = this.getPluginBlobsDir(pluginId)
    mkdirSync(blobDir, { recursive: true })
    const filePath = assertWithinRoot(blobDir, join(blobDir, blobId))
    const tmpPath = assertWithinRoot(blobDir, join(blobDir, `.tmp-${blobId}-${newId('t')}`))
    writeFileSync(tmpPath, data)

    const storageRelPath = `plugins/blobs/${pluginId}/${blobId}`
    const sensitivity: DataSensitivity = opts.sensitivity ?? 'public'
    const meta = opts.meta ?? {}
    const now = this.now()
    try {
      await this.db.query(
        `INSERT INTO plugin_blobs (plugin_id, blob_id, mime_type, size_bytes, sha256, storage_rel_path, sensitivity, meta_json, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
         ON CONFLICT (plugin_id, blob_id) DO UPDATE SET
           mime_type = EXCLUDED.mime_type,
           size_bytes = EXCLUDED.size_bytes,
           sha256 = EXCLUDED.sha256,
           storage_rel_path = EXCLUDED.storage_rel_path,
           sensitivity = EXCLUDED.sensitivity,
           meta_json = EXCLUDED.meta_json,
           created_at = EXCLUDED.created_at`,
        [pluginId, blobId, cleanMime, data.length, sha256, storageRelPath, sensitivity, JSON.stringify(meta), now],
      )
      renameSync(tmpPath, filePath)
    } catch (err) {
      try { rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
      throw err
    }
    return {
      pluginId,
      blobId,
      mimeType: cleanMime,
      sizeBytes: data.length,
      sha256,
      storageRelPath,
      sensitivity,
      meta,
      createdAt: now,
    }
  }

  async blobMeta(pluginId: string, blobId: string): Promise<{ meta: PluginBlobMeta; filePath: string; totalBytes: number } | null> {
    this.assertPermission(pluginId, 'storage:blobs')
    if (!SAFE_BLOB_ID_RE.test(blobId)) throw new ProtocolError('E_VALIDATION', 'invalid blobId')
    const row = (await this.db.query<{
      plugin_id: string; blob_id: string; mime_type: string; size_bytes: number; sha256: string; storage_rel_path: string; sensitivity: DataSensitivity; meta_json: Record<string, unknown>; created_at: number
    }>(
      `SELECT plugin_id, blob_id, mime_type, size_bytes, sha256, storage_rel_path, sensitivity, meta_json, created_at
         FROM plugin_blobs
        WHERE plugin_id = $1 AND blob_id = $2
        LIMIT 1`,
      [pluginId, blobId],
    )).rows[0]
    if (!row) return null
    const blobDir = this.getPluginBlobsDir(pluginId)
    const filePath = assertWithinRoot(blobDir, join(blobDir, row.blob_id))
    if (!existsSync(filePath)) return null
    const totalBytes = statSync(filePath).size
    return {
      meta: {
        pluginId: row.plugin_id,
        blobId: row.blob_id,
        mimeType: row.mime_type,
        sizeBytes: totalBytes,
        sha256: row.sha256,
        storageRelPath: row.storage_rel_path,
        sensitivity: row.sensitivity,
        meta: row.meta_json ?? {},
        createdAt: Number(row.created_at),
      },
      filePath,
      totalBytes,
    }
  }

  async openBlobReadStream(
    pluginId: string,
    blobId: string,
    range?: { start: number; end: number },
  ): Promise<{ meta: PluginBlobMeta; totalBytes: number; start: number; end: number; stream: ReadStream } | null> {
    const info = await this.blobMeta(pluginId, blobId)
    if (!info) return null
    const openFlags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
    let fh: Awaited<ReturnType<typeof fsOpen>> | undefined
    try {
      fh = await fsOpen(info.filePath, openFlags)
      const st = await fh.stat()
      if (!st.isFile()) {
        await fh.close().catch(() => undefined)
        return null
      }
      const totalBytes = st.size
      const meta: PluginBlobMeta = { ...info.meta, sizeBytes: totalBytes }
      if (range) {
        if (range.start < 0 || range.end < range.start || range.end >= totalBytes) {
          await fh.close().catch(() => undefined)
          throw new ProtocolError('E_VALIDATION', 'invalid blob byte range')
        }
        const stream = fh.createReadStream({ start: range.start, end: range.end, autoClose: true })
        return { meta, totalBytes, start: range.start, end: range.end, stream }
      }
      const end = Math.max(0, totalBytes - 1)
      const stream = fh.createReadStream({ autoClose: true })
      return { meta, totalBytes, start: 0, end, stream }
    } catch (err) {
      await fh?.close().catch(() => undefined)
      if (err instanceof ProtocolError) throw err
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') return null
      if (code === 'ELOOP') throw new ProtocolError('E_FORBIDDEN', 'symlinks are forbidden in plugin storage')
      throw err
    }
  }

  async blobGet(pluginId: string, blobId: string): Promise<{ meta: PluginBlobMeta; data: Buffer } | null> {
    this.assertPermission(pluginId, 'storage:blobs')
    if (!SAFE_BLOB_ID_RE.test(blobId)) throw new ProtocolError('E_VALIDATION', 'invalid blobId')
    const row = (await this.db.query<{
      plugin_id: string; blob_id: string; mime_type: string; size_bytes: number; sha256: string; storage_rel_path: string; sensitivity: DataSensitivity; meta_json: Record<string, unknown>; created_at: number
    }>(
      `SELECT plugin_id, blob_id, mime_type, size_bytes, sha256, storage_rel_path, sensitivity, meta_json, created_at
         FROM plugin_blobs
        WHERE plugin_id = $1 AND blob_id = $2
        LIMIT 1`,
      [pluginId, blobId],
    )).rows[0]
    if (!row) return null
    const blobDir = this.getPluginBlobsDir(pluginId)
    const filePath = assertWithinRoot(blobDir, join(blobDir, row.blob_id))
    if (!existsSync(filePath)) return null
    const data = readFileSync(filePath)
    return {
      meta: {
        pluginId: row.plugin_id,
        blobId: row.blob_id,
        mimeType: row.mime_type,
        sizeBytes: Number(row.size_bytes),
        sha256: row.sha256,
        storageRelPath: row.storage_rel_path,
        sensitivity: row.sensitivity,
        meta: row.meta_json ?? {},
        createdAt: Number(row.created_at),
      },
      data,
    }
  }

  async blobReadRange(
    pluginId: string,
    blobId: string,
    offset: number,
    length: number,
  ): Promise<{ meta: PluginBlobMeta; chunk: Buffer; offset: number; totalBytes: number } | null> {
    this.assertPermission(pluginId, 'storage:blobs')
    if (!SAFE_BLOB_ID_RE.test(blobId)) throw new ProtocolError('E_VALIDATION', 'invalid blobId')
    if (offset < 0 || length < 0 || length > 4 * 1024 * 1024) {
      throw new ProtocolError('E_VALIDATION', 'invalid blob range')
    }
    const row = (await this.db.query<{
      plugin_id: string; blob_id: string; mime_type: string; size_bytes: number; sha256: string; storage_rel_path: string; sensitivity: DataSensitivity; meta_json: Record<string, unknown>; created_at: number
    }>(
      `SELECT plugin_id, blob_id, mime_type, size_bytes, sha256, storage_rel_path, sensitivity, meta_json, created_at
         FROM plugin_blobs
        WHERE plugin_id = $1 AND blob_id = $2
        LIMIT 1`,
      [pluginId, blobId],
    )).rows[0]
    if (!row) return null
    const blobDir = this.getPluginBlobsDir(pluginId)
    const filePath = assertWithinRoot(blobDir, join(blobDir, row.blob_id))
    if (!existsSync(filePath)) return null
    const totalBytes = statSync(filePath).size
    const safeOffset = Math.min(offset, totalBytes)
    const toRead = Math.min(length, Math.max(0, totalBytes - safeOffset))
    const buf = Buffer.alloc(toRead)
    if (toRead > 0) {
      const fd = openSync(filePath, 'r')
      try {
        readSync(fd, buf, 0, toRead, safeOffset)
      } finally {
        closeSync(fd)
      }
    }
    return {
      meta: {
        pluginId: row.plugin_id,
        blobId: row.blob_id,
        mimeType: row.mime_type,
        sizeBytes: totalBytes,
        sha256: row.sha256,
        storageRelPath: row.storage_rel_path,
        sensitivity: row.sensitivity,
        meta: row.meta_json ?? {},
        createdAt: Number(row.created_at),
      },
      chunk: buf,
      offset: safeOffset,
      totalBytes,
    }
  }

  async blobDelete(pluginId: string, blobId: string): Promise<boolean> {
    this.assertPermission(pluginId, 'storage:blobs')
    if (!SAFE_BLOB_ID_RE.test(blobId)) throw new ProtocolError('E_VALIDATION', 'invalid blobId')
    const res = await this.db.query(
      `DELETE FROM plugin_blobs WHERE plugin_id = $1 AND blob_id = $2`,
      [pluginId, blobId],
    )
    const blobDir = this.getPluginBlobsDir(pluginId)
    const filePath = assertWithinRoot(blobDir, join(blobDir, blobId))
    try { rmSync(filePath, { force: true }) } catch { /* ignore */ }
    return (res.rowCount ?? 0) > 0
  }

  // ── 4. Physically Isolated Per-Plugin `node:sqlite` (`<AA_DATA_DIR>/plugins/data/<pluginId>/db.sqlite`) ──
  openSqlite(pluginId: string): DatabaseSync {
    this.assertPermission(pluginId, 'storage:sqlite')
    const existing = this.sqliteHandles.get(pluginId)
    if (existing) return existing
    const dir = this.getPluginDataDir(pluginId)
    mkdirSync(dir, { recursive: true })
    const dbPath = assertWithinRoot(dir, this.getSqlitePath(pluginId))
    const handle = new DatabaseSync(dbPath)
    handle.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;')
    this.sqliteHandles.set(pluginId, handle)
    return handle
  }

  closeSqlite(pluginId: string): void {
    const existing = this.sqliteHandles.get(pluginId)
    if (!existing) return
    this.sqliteHandles.delete(pluginId)
    try { existing.close() } catch { /* ignore */ }
  }

  closeAll(): void {
    for (const [id, handle] of this.sqliteHandles.entries()) {
      this.sqliteHandles.delete(id)
      try { handle.close() } catch { /* ignore */ }
    }
  }

  /** Delete DB rows for `pluginId` inside an active PG transaction; call `cleanupPluginFiles(pluginId)` AFTER commit. */
  async purgePluginDbRows(pluginId: string, tx: Tx): Promise<{ kvDeleted: number; docsDeleted: number; blobsDeleted: number }> {
    assertSafePluginId(pluginId)
    const kv = await tx.query(`DELETE FROM plugin_kv_store WHERE plugin_id = $1`, [pluginId])
    const cols = await tx.query(`DELETE FROM plugin_collections WHERE plugin_id = $1`, [pluginId])
    const blobs = await tx.query(`DELETE FROM plugin_blobs WHERE plugin_id = $1`, [pluginId])
    return {
      kvDeleted: kv.rowCount ?? 0,
      docsDeleted: cols.rowCount ?? 0,
      blobsDeleted: blobs.rowCount ?? 0,
    }
  }

  /** Remove physical SQLite, blob, runtime, and installed code directories for `pluginId` (call AFTER transaction commit). */
  cleanupPluginFiles(pluginId: string): void {
    assertSafePluginId(pluginId)
    this.closeSqlite(pluginId)
    for (const dir of [
      this.getPluginDataDir(pluginId),
      this.getPluginBlobsDir(pluginId),
      this.getPluginRuntimeDir(pluginId),
      this.getPluginInstalledDir(pluginId),
    ]) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }

  async getPluginStorageUsage(pluginId: string): Promise<PluginStorageUsage> {
    assertSafePluginId(pluginId)
    const [kv, cols, blobs] = await Promise.all([
      this.db.query<{ c: string }>(`SELECT count(*)::text AS c FROM plugin_kv_store WHERE plugin_id = $1`, [pluginId]),
      this.db.query<{ c: string }>(`SELECT count(*)::text AS c FROM plugin_collections WHERE plugin_id = $1`, [pluginId]),
      this.db.query<{ c: string; b: string }>(`SELECT count(*)::text AS c, COALESCE(sum(size_bytes), 0)::text AS b FROM plugin_blobs WHERE plugin_id = $1`, [pluginId]),
    ])
    const sqliteBytes = dirByteSize(this.getPluginDataDir(pluginId))
    const diskBlobBytes = dirByteSize(this.getPluginBlobsDir(pluginId))
    return {
      pluginId,
      kvEntries: Number(kv.rows[0]?.c ?? 0),
      collectionDocs: Number(cols.rows[0]?.c ?? 0),
      blobCount: Number(blobs.rows[0]?.c ?? 0),
      blobBytes: Math.max(Number(blobs.rows[0]?.b ?? 0), diskBlobBytes),
      sqliteBytes,
      totalDiskBytes: sqliteBytes + diskBlobBytes,
    }
  }
}
