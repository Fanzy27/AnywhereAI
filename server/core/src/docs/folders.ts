/**
 * First-class Vault folder persistence (`document_folders`) and move redirects (`document_redirects`). Own work.
 * Keeps empty folders synced across Core, MarkdownVault, device VaultReplicas, and Web clients without `.keep` clutter.
 */
import { MAX_SEGMENTS } from '@anywhereai/docs'
import type { Db } from '../db/pool.ts'
import { commit, type DocDeps } from './commit.ts'
import { CORE_ROOTS, isSealedPath } from './paths.ts'
import { isSafeDocPath, type DocQ } from './types.ts'

const folderMirrors = new WeakMap<Db, (folders: string[], removed?: string[]) => Promise<void>>()
export function registerFolderMirror(db: Db, fn: (folders: string[], removed?: string[]) => Promise<void>): () => void {
  folderMirrors.set(db, fn)
  return () => { if (folderMirrors.get(db) === fn) folderMirrors.delete(db) }
}

const folderListeners = new WeakMap<Db, Set<(folders: string[]) => void>>()
export function onFoldersChanged(db: Db, fn: (folders: string[]) => void): () => void {
  let set = folderListeners.get(db)
  if (!set) { set = new Set(); folderListeners.set(db, set) }
  set.add(fn)
  return () => { const cur = folderListeners.get(db); cur?.delete(fn); if (cur && cur.size === 0) folderListeners.delete(db) }
}

export async function notifyFolders(db: Db, folders: string[], removed?: string[]): Promise<void> {
  const listeners = folderListeners.get(db)
  if (listeners) for (const fn of [...listeners]) { try { fn(folders) } catch { /* isolate listener */ } }
  try { await folderMirrors.get(db)?.(folders, removed) } catch { /* mirror failure logged by mirror */ }
}

const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (m) => '\\' + m)

export function isValidFolderPath(p: string, opts: { allowSealed?: boolean } = {}): boolean {
  if (!isSafeDocPath(p)) return false
  const segs = p.split('/')
  if (segs.length > MAX_SEGMENTS - 1) return false
  if (segs[0]?.toLowerCase() === 'system') return false
  if (opts.allowSealed === false && isSealedPath(p)) return false
  return segs.every((s) => !s.startsWith('.') && !s.startsWith('_') && !/[:*?"<>|]/.test(s))
}

export function ancestorDirs(path: string): string[] {
  const segs = path.split('/')
  const out: string[] = []
  for (let i = 1; i <= segs.length; i++) out.push(segs.slice(0, i).join('/'))
  return out
}

export async function listFolders(q: DocQ, opts: { excludeSealed?: boolean } = {}): Promise<string[]> {
  try {
    const where = opts.excludeSealed ? `WHERE lower(path) <> 'sealed' AND lower(path) NOT LIKE 'sealed/%'` : ''
    const r = await q.query<{ path: string }>(`SELECT path FROM document_folders ${where} ORDER BY path COLLATE "C"`)
    return r.rows.map((x) => x.path)
  } catch {
    return []
  }
}

export async function listRedirects(q: DocQ, opts: { excludeSealed?: boolean } = {}): Promise<Record<string, string>> {
  try {
    const visClause = opts.excludeSealed
      ? ` AND lower(r.old_path) <> 'sealed' AND lower(r.old_path) NOT LIKE 'sealed/%'
          AND lower(r.new_path) <> 'sealed' AND lower(r.new_path) NOT LIKE 'sealed/%'
          AND EXISTS (SELECT 1 FROM documents d WHERE d.path = r.new_path AND d.agent_access <> 'none')`
      : ` AND EXISTS (SELECT 1 FROM documents d WHERE d.path = r.new_path)`
    const r = await q.query<{ old_path: string; new_path: string }>(
      `SELECT r.old_path, r.new_path
         FROM document_redirects r
         LEFT JOIN changesets cs ON cs.id = r.changeset_id
        WHERE r.old_path <> r.new_path
          AND (cs.id IS NULL OR cs.reverted_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.path = r.old_path)${visClause}`,
    )
    return Object.fromEntries(r.rows.map((x) => [x.old_path, x.new_path]))
  } catch {
    return {}
  }
}

export type FolderOpResult =
  | { ok: true; folders: string[]; changeset_id?: string | undefined }
  | { ok: false; code: 'E_VALIDATION' | 'E_CORE_LOCKED' | 'E_CONFLICT' | 'E_NOT_FOUND'; message: string }

export async function createFolder(db: Db, path: string, now = Date.now, opts: { allowSealed?: boolean; excludeSealed?: boolean } = {}): Promise<FolderOpResult> {
  const clean = path.trim().replace(/^\/+|\/+$/g, '')
  if (opts.allowSealed === false && isSealedPath(clean)) return { ok: false, code: 'E_CORE_LOCKED', message: 'agents cannot create folders under sealed/' }
  if (!isValidFolderPath(clean, { allowSealed: opts.allowSealed ?? true })) return { ok: false, code: 'E_VALIDATION', message: 'invalid folder path' }
  const ts = now()
  const dirs = ancestorDirs(clean)
  const folders = await db.tx(async (c) => {
    if (dirs.length > 0) {
      await c.query(
        'INSERT INTO document_folders (path, created_at, updated_at) SELECT d, $2, $2 FROM unnest($1::text[]) AS d ON CONFLICT (path) DO NOTHING',
        [dirs, ts],
      )
    }
    return listFolders(c)
  })
  await notifyFolders(db, folders)
  const visible = opts.excludeSealed ? folders.filter((f) => !isSealedPath(f)) : folders
  return { ok: true, folders: visible }
}

export async function deleteFolder(
  db: Db,
  path: string,
  opts: { recursive?: boolean; session: string; deps: DocDeps },
): Promise<FolderOpResult> {
  const clean = path.trim().replace(/^\/+|\/+$/g, '')
  if (!isSafeDocPath(clean)) return { ok: false, code: 'E_VALIDATION', message: 'invalid folder path' }
  const top = (clean.split('/')[0] ?? '').toLowerCase()
  if (top === 'system' || (clean.toLowerCase() === top && CORE_ROOTS.includes(top))) {
    return { ok: false, code: 'E_CORE_LOCKED', message: 'core root directories cannot be deleted' }
  }
  const prefix = likeEscape(clean) + '/%'
  const childDocs = (await db.query<{ path: string; revision: number }>(
    `SELECT path, revision FROM documents WHERE path LIKE $1 ESCAPE '\\' ORDER BY path COLLATE "C"`,
    [prefix],
  )).rows
  const childFolders = (await db.query<{ path: string }>(
    `SELECT path FROM document_folders WHERE path = $1 OR path LIKE $2 ESCAPE '\\' ORDER BY path DESC`,
    [clean, prefix],
  )).rows

  if (childDocs.length === 0 && childFolders.length === 0) {
    return { ok: false, code: 'E_NOT_FOUND', message: 'folder not found' }
  }
  if (!opts.recursive && (childDocs.length > 0 || childFolders.some((f) => f.path !== clean))) {
    return { ok: false, code: 'E_CONFLICT', message: 'folder is not empty' }
  }

  let changesetId: string | undefined
  if (childDocs.length > 0) {
    const res = await commit(
      {
        session: opts.session,
        source: 'human',
        lang: 'zh',
        description: `delete folder ${clean}`,
        writes: [],
        deletes: childDocs.map((d) => ({ path: d.path, base_revision: d.revision })),
        docScope: [],
      },
      opts.deps,
    )
    if (!res.ok) return { ok: false, code: 'E_CONFLICT', message: `could not delete documents in folder (${res.code})` }
    changesetId = res.changeset_id
  }

  const removed = childFolders.map((f) => f.path)
  if (!removed.includes(clean)) removed.push(clean)
  const folders = await db.tx(async (c) => {
    await c.query(`DELETE FROM document_folders WHERE path = $1 OR path LIKE $2 ESCAPE '\\'`, [clean, prefix])
    return listFolders(c)
  })
  await notifyFolders(db, folders, removed)
  return { ok: true, folders, ...(changesetId ? { changeset_id: changesetId } : {}) }
}
