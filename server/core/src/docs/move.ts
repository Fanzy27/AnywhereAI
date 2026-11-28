/**
 * Atomic move / rename (`POST /api/v1/docs/move`). Own work.
 * Moves a document (and its owned directory `x/*` together so owner and children are never split) or a folder subtree
 * in ONE transaction + ONE changeset, rewriting all `[[wikilinks]]` / `![[embeds]]` across the vault and recording
 * `document_redirects` so old links keep resolving. Undoable in one click via `POST /api/v1/docs/revert/:changeset_id`.
 */
import { MAX_SEGMENTS, fenceClose, fenceOpen, isGuidePath } from '@anywhereai/docs'
import { newId, sha256hex } from '../util/ids.ts'
import { emitAll, type DocDeps } from './commit.ts'
import { ancestorDirs, listFolders, notifyFolders } from './folders.ts'
import { CORE_ROOTS } from './paths.ts'
import { isSafeDocPath, type DocWrittenEvent } from './types.ts'

export interface MoveInput {
  from: string
  to: string
  kind?: 'auto' | 'doc' | 'folder' | undefined
  session: string
  source: 'human' | 'agent'
  lang?: 'zh' | 'en' | undefined
  description?: string | undefined
}

export type MoveFailCode =
  | 'E_VALIDATION'
  | 'E_DOC_NOT_FOUND'
  | 'E_MOVE_EXISTS'
  | 'E_MOVE_CYCLE'
  | 'E_CORE_LOCKED'
  | 'E_TREE_DEPTH'

export type MoveResult =
  | {
      ok: true
      changeset_id?: string | undefined
      moved: { from: string; to: string }[]
      movedFolders: { from: string; to: string }[]
      updatedLinks: string[]
      folders: string[]
    }
  | { ok: false; code: MoveFailCode; message: string }

const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (m) => '\\' + m)

/** Rewrite `[[old]]`, `[[old|alias]]`, `[[old#sec]]`, `![[old#sec]]` outside fenced code blocks. */
export function rewriteLinksInBody(body: string, rewrites: ReadonlyMap<string, string>): string {
  if (rewrites.size === 0 || !body.includes('[[')) return body
  const lines = body.split('\n')
  let fence: number | null = null
  let changed = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (fence !== null) {
      if (fenceClose(line, fence)) fence = null
      continue
    }
    const fo = fenceOpen(line)
    if (fo) { fence = fo.len; continue }
    if (!line.includes('[[')) continue
    const next = line.replace(/(!?\[\[)([^\]#|]+?)((?:#[^\]|]*)?)((?:\|[^\]]*)?)(\]\])/g, (full, open: string, rawTarget: string, sec: string, alias: string, close: string) => {
      const target = rawTarget.trim()
      const mapped = rewrites.get(target)
      if (!mapped) return full
      changed = true
      return `${open}${mapped}${sec}${alias}${close}`
    })
    if (next !== line) lines[i] = next
  }
  return changed ? lines.join('\n') : body
}

export async function movePath(input: MoveInput, deps: DocDeps): Promise<MoveResult> {
  const from = input.from.trim().replace(/^\/+|\/+$/g, '')
  const to = input.to.trim().replace(/^\/+|\/+$/g, '')
  if (!isSafeDocPath(from) || !isSafeDocPath(to)) {
    return { ok: false, code: 'E_VALIDATION', message: 'invalid source or target path' }
  }
  if (from === to) {
    return { ok: false, code: 'E_VALIDATION', message: 'source and target path are identical' }
  }
  if (to.startsWith(from + '/')) {
    return { ok: false, code: 'E_MOVE_CYCLE', message: 'cannot move a path into its own subtree' }
  }

  const fromTop = from.split('/')[0] ?? ''
  const toTop = to.split('/')[0] ?? ''
  if (fromTop === 'system' || toTop === 'system') {
    return { ok: false, code: 'E_CORE_LOCKED', message: 'system documents cannot be moved' }
  }
  if (from === fromTop && CORE_ROOTS.includes(fromTop)) {
    return { ok: false, code: 'E_CORE_LOCKED', message: `core root "${fromTop}" cannot be renamed or moved` }
  }
  if (input.source === 'agent' && (isGuidePath(from) || isGuidePath(to))) {
    return { ok: false, code: 'E_CORE_LOCKED', message: 'agents cannot move AGENTS.md guide files' }
  }

  const now = (deps.now ?? Date.now)()
  const kind = input.kind ?? 'auto'
  const prefix = likeEscape(from) + '/%'

  interface DocMoveRow { path: string; revision: number; body: string; lang: 'zh' | 'en'; agent_access: string }
  let emitted: { path: string; revision: number; change: DocWrittenEvent['change'] }[] = []
  let removedFolders: string[] = []
  let resultFolders: string[] = []

  const out = await deps.db.tx(async (c): Promise<MoveResult> => {
    // Global commit-order lock shared with commit() and revert()
    await c.query('SELECT pg_advisory_xact_lock(727003)')

    const exactDoc = kind === 'folder'
      ? undefined
      : (await c.query<DocMoveRow>('SELECT path, revision, body, lang, agent_access FROM documents WHERE path = $1', [from])).rows[0]
    const subDocs = (await c.query<DocMoveRow>(
      `SELECT path, revision, body, lang, agent_access FROM documents WHERE path LIKE $1 ESCAPE '\\' ORDER BY path COLLATE "C"`,
      [prefix],
    )).rows
    const subFolders = (await c.query<{ path: string }>(
      `SELECT path FROM document_folders WHERE path = $1 OR path LIKE $2 ESCAPE '\\' ORDER BY path COLLATE "C"`,
      [from, prefix],
    )).rows.map((r) => r.path)

    const sourceDocs: DocMoveRow[] = [...(exactDoc ? [exactDoc] : []), ...subDocs]
    if (sourceDocs.length === 0 && subFolders.length === 0) {
      return { ok: false, code: 'E_DOC_NOT_FOUND', message: `path "${from}" not found` }
    }

    const remap = (p: string): string => (p === from ? to : `${to}${p.slice(from.length)}`)
    const docMoves = sourceDocs.map((row) => ({ from: row.path, to: remap(row.path), row }))
    const folderMoves = subFolders.map((f) => ({ from: f, to: remap(f) }))

    for (const m of docMoves) {
      if (m.to.split('/').length > MAX_SEGMENTS) {
        return { ok: false, code: 'E_TREE_DEPTH', message: `target "${m.to}" exceeds max depth (${String(MAX_SEGMENTS)})` }
      }
    }
    for (const fm of folderMoves) {
      if (fm.to.split('/').length > MAX_SEGMENTS - 1) {
        return { ok: false, code: 'E_TREE_DEPTH', message: `target folder "${fm.to}" exceeds max depth` }
      }
    }

    const fromSet = new Set(docMoves.map((m) => m.from))
    const targetDocPaths = docMoves.map((m) => m.to)
    if (targetDocPaths.length > 0) {
      const clash = (await c.query<{ path: string }>('SELECT path FROM documents WHERE path = ANY($1::text[])', [targetDocPaths])).rows
        .filter((r) => !fromSet.has(r.path))
      if (clash.length > 0) {
        return { ok: false, code: 'E_MOVE_EXISTS', message: `target path already exists: ${clash[0]!.path}` }
      }
    }

    const rewriteMap = new Map(docMoves.map((m) => [m.from, m.to]))
    const updatedLinks: string[] = []
    let csId: string | undefined

    if (docMoves.length > 0) {
      // Find all non-moved docs whose links reference any moved path
      const allDocs = (await c.query<{ path: string; revision: number; body: string; lang: 'zh' | 'en' }>(
        'SELECT path, revision, body, lang FROM documents ORDER BY path COLLATE "C"',
      )).rows
      const linkUpdates: { path: string; revision: number; lang: 'zh' | 'en'; prevBody: string; nextBody: string }[] = []
      for (const d of allDocs) {
        if (fromSet.has(d.path)) continue
        const nextBody = rewriteLinksInBody(d.body, rewriteMap)
        if (nextBody !== d.body) {
          linkUpdates.push({ path: d.path, revision: d.revision, lang: d.lang, prevBody: d.body, nextBody })
          updatedLinks.push(d.path)
        }
      }

      const touchedPaths = [...new Set([...docMoves.map((m) => m.from), ...docMoves.map((m) => m.to), ...updatedLinks])]
      const lastRevRows = (await c.query<{ path: string; rev: number }>(
        'SELECT path, max(revision)::bigint AS rev FROM document_revisions WHERE path = ANY($1::text[]) GROUP BY path',
        [touchedPaths],
      )).rows
      const lastRev = new Map(lastRevRows.map((r) => [r.path, r.rev]))

      csId = newId('cs')
      await c.query(
        'INSERT INTO changesets (id, session, description, created_at) VALUES ($1,$2,$3,$4)',
        [csId, input.session, input.description ?? `move ${from} -> ${to}`, now],
      )

      // 1. Delete old doc rows (for paths not also written as a target)
      const targetSet = new Set(targetDocPaths)
      for (const m of docMoves) {
        if (targetSet.has(m.from)) continue
        const rev = Math.max(m.row.revision, lastRev.get(m.from) ?? 0) + 1
        lastRev.set(m.from, rev)
        await c.query('DELETE FROM documents WHERE path = $1', [m.from])
        await c.query(
          `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at)
           VALUES ($1,$2,$3,$4,'',$5,$6,'delete',$7,$8)`,
          [m.from, input.session, m.row.lang, rev, sha256hex(''), m.row.revision, csId, now],
        )
        await c.query(
          'INSERT INTO changeset_docs (changeset_id, path, prev_body, next_body) VALUES ($1,$2,$3,NULL)',
          [csId, m.from, m.row.body],
        )
        emitted.push({ path: m.from, revision: rev, change: 'delete' })
      }

      // 2. Insert new doc rows (with internal links rewritten too)
      for (const m of docMoves) {
        const nextBody = rewriteLinksInBody(m.row.body, rewriteMap)
        const prevRev = lastRev.get(m.to) ?? 0
        const rev = prevRev + 1
        lastRev.set(m.to, rev)
        const hash = sha256hex(nextBody)
        await c.query(
          `INSERT INTO documents (path, session, lang, revision, body, body_hash, fts_tokens, created_at, updated_at, agent_access)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9)
           ON CONFLICT (path) DO UPDATE SET session = EXCLUDED.session, lang = EXCLUDED.lang, revision = EXCLUDED.revision, body = EXCLUDED.body, body_hash = EXCLUDED.body_hash, fts_tokens = EXCLUDED.fts_tokens, updated_at = EXCLUDED.updated_at, agent_access = EXCLUDED.agent_access`,
          [m.to, input.session, m.row.lang, rev, nextBody, hash, deps.tokenize?.(nextBody) ?? '', now, m.row.agent_access ?? 'open'],
        )
        await c.query(
          `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [m.to, input.session, m.row.lang, rev, nextBody, hash, prevRev === 0 ? null : prevRev, targetSet.has(m.from) ? 'update' : 'create', csId, now],
        )
        const prevBodyAtTarget = fromSet.has(m.to) ? docMoves.find((x) => x.from === m.to)?.row.body ?? null : null
        await c.query(
          'INSERT INTO changeset_docs (changeset_id, path, prev_body, next_body) VALUES ($1,$2,$3,$4)',
          [csId, m.to, prevBodyAtTarget, nextBody],
        )
        emitted.push({ path: m.to, revision: rev, change: 'create' })

        // Update transitive redirects pointing at m.from and record m.from -> m.to
        await c.query('UPDATE document_redirects SET new_path = $2, changeset_id = $3, created_at = $4 WHERE new_path = $1', [m.from, m.to, csId, now])
        await c.query(
          `INSERT INTO document_redirects (old_path, new_path, changeset_id, created_at) VALUES ($1,$2,$3,$4)
           ON CONFLICT (old_path) DO UPDATE SET new_path = EXCLUDED.new_path, changeset_id = EXCLUDED.changeset_id, created_at = EXCLUDED.created_at`,
          [m.from, m.to, csId, now],
        )
      }

      // 3. Apply rewritten wikilinks to referencing documents
      for (const u of linkUpdates) {
        const prevRev = Math.max(u.revision, lastRev.get(u.path) ?? 0)
        const rev = prevRev + 1
        const hash = sha256hex(u.nextBody)
        await c.query(
          `UPDATE documents SET session = $2, revision = $3, body = $4, body_hash = $5, fts_tokens = $6, updated_at = $7 WHERE path = $1`,
          [u.path, input.session, rev, u.nextBody, hash, deps.tokenize?.(u.nextBody) ?? '', now],
        )
        await c.query(
          `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'update',$8,$9)`,
          [u.path, input.session, u.lang, rev, u.nextBody, hash, u.revision, csId, now],
        )
        await c.query(
          'INSERT INTO changeset_docs (changeset_id, path, prev_body, next_body) VALUES ($1,$2,$3,$4)',
          [csId, u.path, u.prevBody, u.nextBody],
        )
        emitted.push({ path: u.path, revision: rev, change: 'update' })
      }
    }

    // 4. Move explicit folders (and ensure target parent folders exist if folderMoves non-empty)
    if (folderMoves.length > 0) {
      removedFolders = folderMoves.map((f) => f.from)
      await c.query(`DELETE FROM document_folders WHERE path = $1 OR path LIKE $2 ESCAPE '\\'`, [from, prefix])
      for (const fm of folderMoves) {
        for (const anc of ancestorDirs(fm.to)) {
          await c.query(
            'INSERT INTO document_folders (path, created_at, updated_at) VALUES ($1, $2, $2) ON CONFLICT (path) DO NOTHING',
            [anc, now],
          )
        }
      }
    }
    resultFolders = await listFolders(c)

    return {
      ok: true,
      ...(csId ? { changeset_id: csId } : {}),
      moved: docMoves.map((m) => ({ from: m.from, to: m.to })),
      movedFolders: folderMoves,
      updatedLinks,
      folders: resultFolders,
    }
  })

  if (out.ok) {
    if (out.changeset_id && emitted.length > 0) {
      await emitAll(deps, input.session, input.session, out.changeset_id, emitted)
    }
    if (out.movedFolders.length > 0 || removedFolders.length > 0) {
      await notifyFolders(deps.db, resultFolders, removedFolders)
    }
  }
  return out
}
