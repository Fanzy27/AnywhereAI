/** Undo a changeset: restore every document to its prev_body in one transaction and record a new `revert` changeset. Own work. */
import { readChangesetDocs } from './history.ts'
import { MEMORY_PATH, VAULT_ATLAS_END, VAULT_ATLAS_START, isHtmlDocPath, stripHtmlToText } from '@anywhereai/docs'
import type { Db } from '../db/pool.ts'
import { newId, sha256hex } from '../util/ids.ts'
import { currentOf, emitAll, lockPaths, type DocDeps } from './commit.ts'
import { listFolders, notifyFolders } from './folders.ts'
import { isSealedPath } from './paths.ts'
import type { RevertResult } from './types.ts'

interface CsRow { id: string; reverted_at: number | null }
interface CsDoc { path: string; prev_body: string | null; next_body: string | null; prev_agent_access?: 'open' | 'read' | 'none' | null | undefined }

const SQL_CHUNK = 250
const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (m) => '\\' + m)

/** Split `memory.md` around its auto-maintained Vault Atlas markers for atlas-tolerant drift comparison. */
function splitMemoryAtlas(body: string): { before: string; inner: string; after: string; normalizedOutside: string } | null {
  const startIdx = body.indexOf(VAULT_ATLAS_START)
  const endIdx = startIdx >= 0 ? body.indexOf(VAULT_ATLAS_END, startIdx + VAULT_ATLAS_START.length) : -1
  if (startIdx < 0 || endIdx < 0) return null
  const before = body.slice(0, startIdx + VAULT_ATLAS_START.length)
  const inner = body.slice(startIdx + VAULT_ATLAS_START.length, endIdx)
  const after = body.slice(endIdx)
  let normBefore = before
  const fmEnd = normBefore.startsWith('---\n') ? normBefore.indexOf('\n---', 4) : -1
  if (fmEnd > 0) {
    normBefore = normBefore.slice(0, fmEnd).replace(/\nupdated\s*:[^\n]*/g, '') + normBefore.slice(fmEnd)
  }
  return { before, inner, after, normalizedOutside: normBefore + '\0' + after }
}

/**
 * Safety: a document that was changed again after the changeset (current body != the changeset's next_body) is NOT silently overwritten: the whole
 * revert fails with E_CONFLICT and lists the paths. Revert is a human/system action (the HTTP route refuses device tokens), so no guide/core/approval checks.
 */
export async function revert(changesetId: string, session: string, deps: DocDeps & { db: Db }): Promise<RevertResult> {
  const now = (deps.now ?? Date.now)()
  let written: { path: string; revision: number; change: 'revert' }[] = []
  let removedFolders: string[] = []
  let nextFolders: string[] = []
  const out = await deps.db.tx(async (c): Promise<RevertResult> => {
    // Acquire global commit-order lock first (matching commit() and movePath() lock order).
    await c.query('SELECT pg_advisory_xact_lock(727003)')
    const cs = (await c.query<CsRow>('SELECT id, reverted_at FROM changesets WHERE id = $1 FOR UPDATE', [changesetId])).rows[0]
    if (!cs) return { ok: false, code: 'E_NOT_FOUND', message: 'changeset not found' }
    if (cs.reverted_at !== null) return { ok: false, code: 'E_ALREADY_REVERTED', message: 'changeset was already reverted' }
    const docs: CsDoc[] = await readChangesetDocs(c, changesetId)
    const paths = docs.map((d) => d.path)
    await lockPaths(c, paths)
    const { cur, lastRev } = await currentOf(c, paths)
    const drifted: string[] = []
    const restoreBodyByPath = new Map<string, string | null>()
    const priorBodyByPath = new Map<string, string | null>()
    for (const d of docs) {
      const curBody = cur.get(d.path)?.body ?? null
      if (curBody === d.next_body) {
        restoreBodyByPath.set(d.path, d.prev_body)
        priorBodyByPath.set(d.path, d.next_body)
        continue
      }
      if (d.path === MEMORY_PATH && curBody !== null && d.next_body !== null && d.prev_body !== null) {
        const curSplit = splitMemoryAtlas(curBody)
        const nextSplit = splitMemoryAtlas(d.next_body)
        const prevSplit = splitMemoryAtlas(d.prev_body)
        if (
          curSplit && nextSplit && prevSplit
          && prevSplit.normalizedOutside !== nextSplit.normalizedOutside
          && curSplit.normalizedOutside === nextSplit.normalizedOutside
        ) {
          restoreBodyByPath.set(d.path, prevSplit.before + curSplit.inner + prevSplit.after)
          priorBodyByPath.set(d.path, curBody)
          continue
        }
      }
      drifted.push(d.path)
    }
    if (drifted.length > 0) return { ok: false, code: 'E_CONFLICT', message: 'documents changed after this changeset; revert would overwrite later edits', paths: drifted }

    const restoredPaths = docs.filter((d) => d.prev_body !== null).map((d) => d.path)
    const restoredSet = new Set(restoredPaths)
    const deletedTargetPaths = docs.filter((d) => d.prev_body === null).map((d) => d.path)
    const deletedTargetSet = new Set(deletedTargetPaths)

    // Inspect redirects affected by this changeset (direct move pairs + transitive pointers) BEFORE mutating documents.
    const relatedRedirects = (await c.query<{ old_path: string; new_path: string }>(
      `SELECT old_path, new_path
         FROM document_redirects
        WHERE changeset_id = $1
           OR old_path = ANY($2::text[])
           OR new_path = ANY($3::text[])`,
      [changesetId, restoredPaths, deletedTargetPaths],
    )).rows
    const targetToSource = new Map<string, string>()
    const sourceToTarget = new Map<string, string>()
    for (const r of relatedRedirects) {
      if (restoredSet.has(r.old_path) && deletedTargetSet.has(r.new_path)) {
        targetToSource.set(r.new_path, r.old_path)
        sourceToTarget.set(r.old_path, r.new_path)
      }
    }

    // Preserve agent_access across move reverts AND deletion reverts (never silently open a deleted 'none'/'read' doc,
    // and always enforce 'none' for restored sealed/* docs, case-insensitively).
    const accessByPath = new Map<string, string>()
    for (const d of docs) {
      if (d.prev_body !== null && d.prev_agent_access) {
        accessByPath.set(d.path, d.prev_agent_access)
      }
    }
    if (sourceToTarget.size > 0) {
      const targetAccRows = (await c.query<{ path: string; agent_access: string }>(
        'SELECT path, agent_access FROM documents WHERE path = ANY($1::text[])',
        [[...sourceToTarget.values()]],
      )).rows
      const targetAcc = new Map(targetAccRows.map((r) => [r.path, r.agent_access]))
      for (const [oldP, newP] of sourceToTarget) {
        const acc = targetAcc.get(newP)
        if (acc) accessByPath.set(oldP, acc)
      }
    }
    const missingAccPaths = restoredPaths.filter((p) => !accessByPath.has(p) && !cur.has(p))
    if (missingAccPaths.length > 0) {
      const prevRevAcc = (await c.query<{ path: string; agent_access: string }>(
        `SELECT DISTINCT ON (path) path, agent_access FROM document_revisions WHERE path = ANY($1::text[]) ORDER BY path, revision DESC`,
        [missingAccPaths],
      )).rows
      for (const row of prevRevAcc) {
        if (row.agent_access && row.agent_access !== 'open') accessByPath.set(row.path, row.agent_access)
      }
    }
    for (const p of restoredPaths) {
      if (isSealedPath(p)) {
        accessByPath.set(p, 'none')
      }
    }

    // Bulk-resolve pre-changeset language (restores original lang if the reverted changeset changed lang)
    // and latest revision fallback for docs not currently present in `documents` (zero N+1 queries).
    const preCsLang = new Map<string, 'zh' | 'en'>()
    if (paths.length > 0) {
      const preLr = await c.query<{ path: string; lang: 'zh' | 'en' }>(
        `SELECT DISTINCT ON (r.path) r.path, r.lang
           FROM document_revisions r
           LEFT JOIN (
             SELECT path, min(revision) AS first_rev
               FROM document_revisions
              WHERE path = ANY($1::text[]) AND changeset_id = $2
              GROUP BY path
           ) cs ON cs.path = r.path
          WHERE r.path = ANY($1::text[])
            AND r.revision < COALESCE(cs.first_rev, 9223372036854775807)
          ORDER BY r.path, r.revision DESC`,
        [paths, changesetId],
      )
      for (const row of preLr.rows) preCsLang.set(row.path, row.lang)
    }
    const missingLangPaths = docs.filter((d) => !preCsLang.has(d.path) && !cur.has(d.path)).map((d) => d.path)
    const fallbackLang = new Map<string, 'zh' | 'en'>()
    if (missingLangPaths.length > 0) {
      const lr = await c.query<{ path: string; lang: 'zh' | 'en' }>(
        'SELECT DISTINCT ON (path) path, lang FROM document_revisions WHERE path = ANY($1::text[]) ORDER BY path, revision DESC',
        [missingLangPaths],
      )
      for (const row of lr.rows) fallbackLang.set(row.path, row.lang)
    }

    const newCs = newId('cs')
    await c.query('INSERT INTO changesets (id, session, description, reverts_id, source, created_at) VALUES ($1,$2,$3,$4,$5,$6)', [newCs, session, `revert ${changesetId}`, changesetId, 'human', now])
    const revisions: { path: string; revision: number; change: 'revert' }[] = []
    const emptyHash = sha256hex('')

    interface PreparedRevert {
      path: string
      lang: 'zh' | 'en'
      rev: number
      prev: number | null
      prevBody: string | null
      nextBody: string | null
      hash: string
      tokenized: string
      access: string | undefined
    }
    const prepared: PreparedRevert[] = docs.map((d) => {
      const before = cur.get(d.path)
      const prev = before?.revision ?? lastRev.get(d.path) ?? 0
      const rev = prev + 1
      const l = preCsLang.get(d.path) ?? before?.lang ?? fallbackLang.get(d.path) ?? 'zh'
      const effectivePrevBody = restoreBodyByPath.get(d.path) ?? null
      const effectivePriorBody = priorBodyByPath.get(d.path) ?? null
      revisions.push({ path: d.path, revision: rev, change: 'revert' })
      if (effectivePrevBody === null) {
        return { path: d.path, lang: l, rev, prev: prev === 0 ? null : prev, prevBody: null, nextBody: effectivePriorBody, hash: emptyHash, tokenized: '', access: undefined }
      }
      const hash = sha256hex(effectivePrevBody)
      const ftsText = isHtmlDocPath(d.path) ? stripHtmlToText(effectivePrevBody) : effectivePrevBody
      const tokenized = deps.tokenize?.(ftsText) ?? (isHtmlDocPath(d.path) ? ftsText.slice(0, 65_536) : '')
      return {
        path: d.path,
        lang: l,
        rev,
        prev: prev === 0 ? null : prev,
        prevBody: effectivePrevBody,
        nextBody: effectivePriorBody,
        hash,
        tokenized,
        access: accessByPath.get(d.path),
      }
    })

    for (let off = 0; off < prepared.length; off += SQL_CHUNK) {
      const slice = prepared.slice(off, off + SQL_CHUNK)
      const toDelete = slice.filter((r) => r.prevBody === null)
      const toRestoreDefault = slice.filter((r) => r.prevBody !== null && r.access === undefined)
      const toRestoreAccess = slice.filter((r) => r.prevBody !== null && r.access !== undefined)

      if (toDelete.length > 0) {
        await c.query('DELETE FROM documents WHERE path = ANY($1::text[])', [toDelete.map((r) => r.path)])
      }
      if (toRestoreDefault.length > 0) {
        await c.query(
          `INSERT INTO documents (path, session, lang, revision, body, body_hash, fts_tokens, created_at, updated_at)
           SELECT t.path, $1, t.lang, t.rev, t.body, t.hash, t.tok, $2, $2
             FROM unnest($3::text[], $4::text[], $5::bigint[], $6::text[], $7::text[], $8::text[]) AS t(path, lang, rev, body, hash, tok)
           ON CONFLICT (path) DO UPDATE SET session = EXCLUDED.session, lang = EXCLUDED.lang, revision = EXCLUDED.revision, body = EXCLUDED.body, body_hash = EXCLUDED.body_hash, fts_tokens = EXCLUDED.fts_tokens, updated_at = EXCLUDED.updated_at`,
          [
            session,
            now,
            toRestoreDefault.map((r) => r.path),
            toRestoreDefault.map((r) => r.lang),
            toRestoreDefault.map((r) => r.rev),
            toRestoreDefault.map((r) => r.prevBody!),
            toRestoreDefault.map((r) => r.hash),
            toRestoreDefault.map((r) => r.tokenized),
          ],
        )
      }
      if (toRestoreAccess.length > 0) {
        await c.query(
          `INSERT INTO documents (path, session, lang, revision, body, body_hash, fts_tokens, created_at, updated_at, agent_access)
           SELECT t.path, $1, t.lang, t.rev, t.body, t.hash, t.tok, $2, $2, t.access
             FROM unnest($3::text[], $4::text[], $5::bigint[], $6::text[], $7::text[], $8::text[], $9::text[]) AS t(path, lang, rev, body, hash, tok, access)
           ON CONFLICT (path) DO UPDATE SET session = EXCLUDED.session, lang = EXCLUDED.lang, revision = EXCLUDED.revision, body = EXCLUDED.body, body_hash = EXCLUDED.body_hash, fts_tokens = EXCLUDED.fts_tokens, updated_at = EXCLUDED.updated_at, agent_access = EXCLUDED.agent_access`,
          [
            session,
            now,
            toRestoreAccess.map((r) => r.path),
            toRestoreAccess.map((r) => r.lang),
            toRestoreAccess.map((r) => r.rev),
            toRestoreAccess.map((r) => r.prevBody!),
            toRestoreAccess.map((r) => r.hash),
            toRestoreAccess.map((r) => r.tokenized),
            toRestoreAccess.map((r) => r.access!),
          ],
        )
      }
      await c.query(
        `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at, agent_access)
         SELECT t.path, $1, t.lang, t.rev, t.body, t.hash, t.prev_rev, 'revert', $2, $3, t.access
           FROM unnest($4::text[], $5::text[], $6::bigint[], $7::text[], $8::text[], $9::bigint[], $10::text[]) AS t(path, lang, rev, body, hash, prev_rev, access)`,
        [
          session,
          newCs,
          now,
          slice.map((r) => r.path),
          slice.map((r) => r.lang),
          slice.map((r) => r.rev),
          slice.map((r) => r.prevBody ?? ''),
          slice.map((r) => r.hash),
          slice.map((r) => r.prev),
          slice.map((r) => (isSealedPath(r.path) ? 'none' : (r.access ?? cur.get(r.path)?.agent_access ?? 'open'))),
        ],
      )
      await c.query(
        `INSERT INTO changeset_docs (changeset_id, path, prev_body, next_body)
         SELECT $1, t.path, t.prev_body, t.next_body
           FROM unnest($2::text[], $3::text[], $4::text[]) AS t(path, prev_body, next_body)`,
        [
          newCs,
          slice.map((r) => r.path),
          slice.map((r) => r.nextBody),
          slice.map((r) => r.prevBody),
        ],
      )
    }
    // Clean up dangling redirects for restored paths, rewind transitive redirects back to restored sources,
    // and remove any remaining redirects recorded solely by the reverted changeset.
    if (restoredPaths.length > 0) {
      await c.query('DELETE FROM document_redirects WHERE old_path = ANY($1::text[])', [restoredPaths])
    }
    const transitiveRewind = relatedRedirects
      .filter((r) => !restoredSet.has(r.old_path) && targetToSource.has(r.new_path))
      .map((r) => ({ oldPath: r.old_path, prevTarget: targetToSource.get(r.new_path)! }))
    if (transitiveRewind.length > 0) {
      await c.query(
        `UPDATE document_redirects AS r
            SET new_path = u.prev_target, changeset_id = $3
           FROM unnest($1::text[], $2::text[]) AS u(old_p, prev_target)
          WHERE r.old_path = u.old_p`,
        [transitiveRewind.map((x) => x.oldPath), transitiveRewind.map((x) => x.prevTarget), newCs],
      )
    }
    await c.query('DELETE FROM document_redirects WHERE changeset_id = $1', [changesetId])
    // Clean up newly-empty folders created by this changeset (deepest first so empty ancestors collapse cleanly).
    const csFolders = (await c.query<{ path: string }>(
      'SELECT path FROM document_folders WHERE changeset_id = $1',
      [changesetId],
    )).rows
      .map((r) => r.path)
      .sort((a, b) => {
        const depthDiff = b.split('/').length - a.split('/').length
        if (depthDiff !== 0) return depthDiff
        return b.length - a.length || b.localeCompare(a)
      })
    const deletedFolders: string[] = []
    for (const folder of csFolders) {
      const folderPrefix = likeEscape(folder) + '/%'
      const del = await c.query<{ path: string }>(
        `DELETE FROM document_folders
          WHERE path = $1
            AND changeset_id = $2
            AND NOT EXISTS (SELECT 1 FROM documents WHERE path LIKE $3 ESCAPE '\\')
            AND NOT EXISTS (SELECT 1 FROM document_folders child WHERE child.path LIKE $3 ESCAPE '\\')
            AND NOT EXISTS (SELECT 1 FROM document_assets WHERE path LIKE $3 ESCAPE '\\')
         RETURNING path`,
        [folder, changesetId, folderPrefix],
      )
      if (del.rows.length > 0) deletedFolders.push(folder)
    }
    if (deletedFolders.length > 0) {
      removedFolders = deletedFolders
      nextFolders = await listFolders(c)
    }
    await c.query('UPDATE changesets SET reverted_at = $2 WHERE id = $1', [changesetId, now])
    written = revisions
    return { ok: true, changeset_id: newCs, revisions: revisions.map((r) => ({ path: r.path, revision: r.revision })) }
  })
  if (out.ok) {
    await emitAll(deps, session, session, out.changeset_id, written)
    if (removedFolders.length > 0) {
      await notifyFolders(deps.db, nextFolders, removedFolders)
    }
  }
  return out
}
