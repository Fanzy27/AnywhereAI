/**
 * Atomic move / rename (`POST /api/v1/docs/move`). Own work.
 * Moves a document (and its owned directory `x/*` together so owner and children are never split) or a folder subtree
 * in ONE transaction + ONE changeset, rewriting all `[[wikilinks]]` / `![[embeds]]` across the vault and recording
 * `document_redirects` so old links keep resolving. Undoable in one click via `POST /api/v1/docs/revert/:changeset_id`.
 */
import { MAX_SEGMENTS, MEMORY_PATH, VAULT_ATLAS_END, VAULT_ATLAS_START, fenceClose, fenceOpen, isGuidePath, isHtmlDocPath, stripHtmlToText } from '@anywhereai/docs'
import { newId, sha256hex } from '../util/ids.ts'
import { emitAll, type DocDeps } from './commit.ts'
import { ancestorDirs, listFolders, notifyFolders } from './folders.ts'
import { CORE_ROOTS } from './paths.ts'
import { isSafeDocPath, type DocWrittenEvent } from './types.ts'

const SQL_CHUNK = 250
const ftsTokensOf = (path: string, body: string, tokenize?: (s: string) => string): string => {
  const ftsText = isHtmlDocPath(path) ? stripHtmlToText(body) : body
  return tokenize?.(ftsText) ?? (isHtmlDocPath(path) ? ftsText.slice(0, 65_536) : '')
}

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

/**
 * Rewrite wikilinks in `memory.md` ONLY outside the auto-maintained `<!-- vault-atlas:start --> ... <!-- vault-atlas:end -->`
 * block. The Vault Atlas region is regenerated automatically by `MemoryAtlasMaintainer` on every doc change; rewriting inside
 * it needlessly dirties `memory` in move changesets and causes `revert()` to fail with `E_CONFLICT` once the atlas refreshes.
 */
function rewriteLinksOutsideAtlas(body: string, rewrites: ReadonlyMap<string, string>): string {
  const startIdx = body.indexOf(VAULT_ATLAS_START)
  const endIdx = startIdx >= 0 ? body.indexOf(VAULT_ATLAS_END, startIdx + VAULT_ATLAS_START.length) : -1
  if (startIdx < 0 || endIdx < 0) return rewriteLinksInBody(body, rewrites)
  const before = body.slice(0, startIdx)
  const atlas = body.slice(startIdx, endIdx + VAULT_ATLAS_END.length)
  const after = body.slice(endIdx + VAULT_ATLAS_END.length)
  const nextBefore = rewriteLinksInBody(before, rewrites)
  const nextAfter = rewriteLinksInBody(after, rewrites)
  if (nextBefore === before && nextAfter === after) return body
  return nextBefore + atlas + nextAfter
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
      // Every moved path is `from` or `from/...`, so any referencing wikilink body must contain both `[[` and `from`.
      const candidateDocs = (await c.query<{ path: string; revision: number; body: string; lang: 'zh' | 'en' }>(
        `SELECT path, revision, body, lang
           FROM documents
          WHERE position('[[' in body) > 0
            AND position($1 in body) > 0
            AND NOT (path = ANY($2::text[]))
          ORDER BY path COLLATE "C"`,
        [from, [...fromSet]],
      )).rows
      const linkUpdates: { path: string; revision: number; lang: 'zh' | 'en'; prevBody: string; nextBody: string }[] = []
      for (const d of candidateDocs) {
        const nextBody = d.path === MEMORY_PATH
          ? rewriteLinksOutsideAtlas(d.body, rewriteMap)
          : rewriteLinksInBody(d.body, rewriteMap)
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

      // 1. Delete vacated source doc rows (paths not also written as a target in an overlapping move)
      const targetSet = new Set(targetDocPaths)
      const fromByPath = new Map(docMoves.map((m) => [m.from, m.row]))
      const emptyHash = sha256hex('')
      const vacatedMoves = docMoves.filter((m) => !targetSet.has(m.from))
      if (vacatedMoves.length > 0) {
        const delPrepared = vacatedMoves.map((m) => {
          const rev = Math.max(m.row.revision, lastRev.get(m.from) ?? 0) + 1
          lastRev.set(m.from, rev)
          emitted.push({ path: m.from, revision: rev, change: 'delete' })
          return { path: m.from, lang: m.row.lang, rev, prevRev: m.row.revision, prevBody: m.row.body }
        })
        for (let off = 0; off < delPrepared.length; off += SQL_CHUNK) {
          const slice = delPrepared.slice(off, off + SQL_CHUNK)
          await c.query('DELETE FROM documents WHERE path = ANY($1::text[])', [slice.map((r) => r.path)])
          await c.query(
            `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at)
             SELECT t.path, $1, t.lang, t.rev, '', $2, t.prev_rev, 'delete', $3, $4
               FROM unnest($5::text[], $6::text[], $7::bigint[], $8::bigint[]) AS t(path, lang, rev, prev_rev)`,
            [
              input.session,
              emptyHash,
              csId,
              now,
              slice.map((r) => r.path),
              slice.map((r) => r.lang),
              slice.map((r) => r.rev),
              slice.map((r) => r.prevRev),
            ],
          )
          await c.query(
            `INSERT INTO changeset_docs (changeset_id, path, prev_body, next_body)
             SELECT $1, t.path, t.prev_body, NULL
               FROM unnest($2::text[], $3::text[]) AS t(path, prev_body)`,
            [csId, slice.map((r) => r.path), slice.map((r) => r.prevBody)],
          )
        }
      }

      // 2. Insert/update target doc rows (with internal links rewritten and HTML FTS stripped)
      const targetPrepared = docMoves.map((m) => {
        const nextBody = rewriteLinksInBody(m.row.body, rewriteMap)
        const overwritten = fromByPath.get(m.to)
        const prevRev = Math.max(overwritten?.revision ?? 0, lastRev.get(m.to) ?? 0)
        const rev = prevRev + 1
        lastRev.set(m.to, rev)
        const hash = sha256hex(nextBody)
        const tok = ftsTokensOf(m.to, nextBody, deps.tokenize)
        const change: 'create' | 'update' = overwritten ? 'update' : 'create'
        emitted.push({ path: m.to, revision: rev, change })
        return {
          path: m.to,
          lang: m.row.lang,
          rev,
          prevRev: prevRev === 0 ? null : prevRev,
          change,
          body: nextBody,
          prevBody: overwritten?.body ?? null,
          hash,
          tok,
          agentAccess: m.row.agent_access ?? 'open',
        }
      })
      for (let off = 0; off < targetPrepared.length; off += SQL_CHUNK) {
        const slice = targetPrepared.slice(off, off + SQL_CHUNK)
        await c.query(
          `INSERT INTO documents (path, session, lang, revision, body, body_hash, fts_tokens, created_at, updated_at, agent_access)
           SELECT t.path, $1, t.lang, t.rev, t.body, t.hash, t.tok, $2, $2, t.access
             FROM unnest($3::text[], $4::text[], $5::bigint[], $6::text[], $7::text[], $8::text[], $9::text[]) AS t(path, lang, rev, body, hash, tok, access)
           ON CONFLICT (path) DO UPDATE SET session = EXCLUDED.session, lang = EXCLUDED.lang, revision = EXCLUDED.revision, body = EXCLUDED.body, body_hash = EXCLUDED.body_hash, fts_tokens = EXCLUDED.fts_tokens, updated_at = EXCLUDED.updated_at, agent_access = EXCLUDED.agent_access`,
          [
            input.session,
            now,
            slice.map((r) => r.path),
            slice.map((r) => r.lang),
            slice.map((r) => r.rev),
            slice.map((r) => r.body),
            slice.map((r) => r.hash),
            slice.map((r) => r.tok),
            slice.map((r) => r.agentAccess),
          ],
        )
        await c.query(
          `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at)
           SELECT t.path, $1, t.lang, t.rev, t.body, t.hash, t.prev_rev, t.change_type, $2, $3
             FROM unnest($4::text[], $5::text[], $6::bigint[], $7::text[], $8::text[], $9::bigint[], $10::text[]) AS t(path, lang, rev, body, hash, prev_rev, change_type)`,
          [
            input.session,
            csId,
            now,
            slice.map((r) => r.path),
            slice.map((r) => r.lang),
            slice.map((r) => r.rev),
            slice.map((r) => r.body),
            slice.map((r) => r.hash),
            slice.map((r) => r.prevRev),
            slice.map((r) => r.change),
          ],
        )
        await c.query(
          `INSERT INTO changeset_docs (changeset_id, path, prev_body, next_body)
           SELECT $1, t.path, t.prev_body, t.next_body
             FROM unnest($2::text[], $3::text[], $4::text[]) AS t(path, prev_body, next_body)`,
          [csId, slice.map((r) => r.path), slice.map((r) => r.prevBody), slice.map((r) => r.body)],
        )
      }

      // 2b. Maintain document_redirects without stale live-target entries or self-loops (e.g. A -> B then B -> A)
      await c.query('DELETE FROM document_redirects WHERE old_path = ANY($1::text[])', [targetDocPaths])
      await c.query(
        `UPDATE document_redirects AS r
            SET new_path = u.to_path, changeset_id = $1, created_at = $2
           FROM unnest($3::text[], $4::text[]) AS u(from_path, to_path)
          WHERE r.new_path = u.from_path AND r.old_path <> u.to_path`,
        [csId, now, docMoves.map((m) => m.from), docMoves.map((m) => m.to)],
      )
      if (vacatedMoves.length > 0) {
        await c.query(
          `INSERT INTO document_redirects (old_path, new_path, changeset_id, created_at)
           SELECT u.from_path, u.to_path, $1, $2
             FROM unnest($3::text[], $4::text[]) AS u(from_path, to_path)
           ON CONFLICT (old_path) DO UPDATE SET new_path = EXCLUDED.new_path, changeset_id = EXCLUDED.changeset_id, created_at = EXCLUDED.created_at`,
          [csId, now, vacatedMoves.map((m) => m.from), vacatedMoves.map((m) => m.to)],
        )
      }

      // 3. Apply rewritten wikilinks to referencing documents in chunks
      if (linkUpdates.length > 0) {
        const linkPrepared = linkUpdates.map((u) => {
          const prevRev = Math.max(u.revision, lastRev.get(u.path) ?? 0)
          const rev = prevRev + 1
          lastRev.set(u.path, rev)
          const hash = sha256hex(u.nextBody)
          const tok = ftsTokensOf(u.path, u.nextBody, deps.tokenize)
          emitted.push({ path: u.path, revision: rev, change: 'update' })
          return { path: u.path, lang: u.lang, rev, prevRev: u.revision, prevBody: u.prevBody, nextBody: u.nextBody, hash, tok }
        })
        for (let off = 0; off < linkPrepared.length; off += SQL_CHUNK) {
          const slice = linkPrepared.slice(off, off + SQL_CHUNK)
          await c.query(
            `UPDATE documents AS d
                SET session = $1, revision = t.rev, body = t.body, body_hash = t.hash, fts_tokens = t.tok, updated_at = $2
               FROM unnest($3::text[], $4::bigint[], $5::text[], $6::text[], $7::text[]) AS t(path, rev, body, hash, tok)
              WHERE d.path = t.path`,
            [
              input.session,
              now,
              slice.map((r) => r.path),
              slice.map((r) => r.rev),
              slice.map((r) => r.nextBody),
              slice.map((r) => r.hash),
              slice.map((r) => r.tok),
            ],
          )
          await c.query(
            `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at)
             SELECT t.path, $1, t.lang, t.rev, t.body, t.hash, t.prev_rev, 'update', $2, $3
               FROM unnest($4::text[], $5::text[], $6::bigint[], $7::text[], $8::text[], $9::bigint[]) AS t(path, lang, rev, body, hash, prev_rev)`,
            [
              input.session,
              csId,
              now,
              slice.map((r) => r.path),
              slice.map((r) => r.lang),
              slice.map((r) => r.rev),
              slice.map((r) => r.nextBody),
              slice.map((r) => r.hash),
              slice.map((r) => r.prevRev),
            ],
          )
          await c.query(
            `INSERT INTO changeset_docs (changeset_id, path, prev_body, next_body)
             SELECT $1, t.path, t.prev_body, t.next_body
               FROM unnest($2::text[], $3::text[], $4::text[]) AS t(path, prev_body, next_body)`,
            [csId, slice.map((r) => r.path), slice.map((r) => r.prevBody), slice.map((r) => r.nextBody)],
          )
        }
      }
    }

    // 4. Move explicit folders (and ensure target parent folders exist if folderMoves non-empty)
    if (folderMoves.length > 0) {
      removedFolders = folderMoves.map((f) => f.from)
      await c.query(`DELETE FROM document_folders WHERE path = $1 OR path LIKE $2 ESCAPE '\\'`, [from, prefix])
      const targetAncestors = [...new Set(folderMoves.flatMap((fm) => ancestorDirs(fm.to)))].sort()
      if (targetAncestors.length > 0) {
        await c.query(
          'INSERT INTO document_folders (path, created_at, updated_at) SELECT d, $2, $2 FROM unnest($1::text[]) AS d ON CONFLICT (path) DO NOTHING',
          [targetAncestors, now],
        )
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
