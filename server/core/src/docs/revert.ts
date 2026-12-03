/** Undo a changeset: restore every document to its prev_body in one transaction and record a new `revert` changeset. Own work. */
import { isHtmlDocPath, stripHtmlToText } from '@anywhereai/docs'
import type { Db } from '../db/pool.ts'
import { newId, sha256hex } from '../util/ids.ts'
import { currentOf, emitAll, lockPaths, type DocDeps } from './commit.ts'
import { isSealedPath } from './paths.ts'
import type { RevertResult } from './types.ts'

interface CsRow { id: string; reverted_at: number | null }
interface CsDoc { path: string; prev_body: string | null; next_body: string | null }

/**
 * Safety: a document that was changed again after the changeset (current body != the changeset's next_body) is NOT silently overwritten: the whole
 * revert fails with E_CONFLICT and lists the paths. Revert is a human/system action (the HTTP route refuses device tokens), so no guide/core/approval checks.
 */
export async function revert(changesetId: string, session: string, deps: DocDeps & { db: Db }): Promise<RevertResult> {
  const now = (deps.now ?? Date.now)()
  let written: { path: string; revision: number; change: 'revert' }[] = []
  const out = await deps.db.tx(async (c): Promise<RevertResult> => {
    const cs = (await c.query<CsRow>('SELECT id, reverted_at FROM changesets WHERE id = $1 FOR UPDATE', [changesetId])).rows[0]
    if (!cs) return { ok: false, code: 'E_NOT_FOUND', message: 'changeset not found' }
    if (cs.reverted_at !== null) return { ok: false, code: 'E_ALREADY_REVERTED', message: 'changeset was already reverted' }
    const docs = (await c.query<CsDoc>('SELECT path, prev_body, next_body FROM changeset_docs WHERE changeset_id = $1 ORDER BY path', [changesetId])).rows
    const paths = docs.map((d) => d.path)
    await lockPaths(c, paths)
    const { cur, lastRev } = await currentOf(c, paths)
    const drifted = docs.filter((d) => (cur.get(d.path)?.body ?? null) !== d.next_body).map((d) => d.path)
    if (drifted.length > 0) return { ok: false, code: 'E_CONFLICT', message: 'documents changed after this changeset; revert would overwrite later edits', paths: drifted }

    const lang = async (path: string): Promise<'zh' | 'en'> => {
      const prevRow = (await c.query<{ lang: 'zh' | 'en' }>(
        `SELECT lang FROM document_revisions
          WHERE path = $1
            AND revision < COALESCE((SELECT min(revision) FROM document_revisions WHERE path = $1 AND changeset_id = $2), 9223372036854775807)
          ORDER BY revision DESC LIMIT 1`,
        [path, changesetId],
      )).rows[0]
      if (prevRow) return prevRow.lang
      return cur.get(path)?.lang
        ?? (await c.query<{ lang: 'zh' | 'en' }>('SELECT lang FROM document_revisions WHERE path = $1 ORDER BY revision DESC LIMIT 1', [path])).rows[0]?.lang
        ?? 'zh'
    }

    const newCs = newId('cs')
    await c.query('INSERT INTO changesets (id, session, description, reverts_id, created_at) VALUES ($1,$2,$3,$4,$5)', [newCs, session, `revert ${changesetId}`, changesetId, now])
    const revisions: { path: string; revision: number; change: 'revert' }[] = []
    for (const d of docs) {
      const before = cur.get(d.path)
      const prev = before?.revision ?? lastRev.get(d.path) ?? 0
      const rev = prev + 1
      const l = await lang(d.path)
      if (d.prev_body === null) {                                   // the changeset created it: undo = delete
        await c.query('DELETE FROM documents WHERE path = $1', [d.path])
        await c.query(`INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at) VALUES ($1,$2,$3,$4,'',$5,$6,'revert',$7,$8)`,
          [d.path, session, l, rev, sha256hex(''), prev === 0 ? null : prev, newCs, now])
      } else {
        const hash = sha256hex(d.prev_body)
        const ftsText = isHtmlDocPath(d.path) ? stripHtmlToText(d.prev_body) : d.prev_body
        const tokenized = deps.tokenize?.(ftsText) ?? (isHtmlDocPath(d.path) ? ftsText.slice(0, 65_536) : '')
        if (isSealedPath(d.path)) {
          await c.query(
            `INSERT INTO documents (path, session, lang, revision, body, body_hash, fts_tokens, created_at, updated_at, agent_access) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,'none')
             ON CONFLICT (path) DO UPDATE SET session = EXCLUDED.session, lang = EXCLUDED.lang, revision = EXCLUDED.revision, body = EXCLUDED.body, body_hash = EXCLUDED.body_hash, fts_tokens = EXCLUDED.fts_tokens, updated_at = EXCLUDED.updated_at, agent_access = 'none'`,
            [d.path, session, l, rev, d.prev_body, hash, tokenized, now])
        } else {
          await c.query(
            `INSERT INTO documents (path, session, lang, revision, body, body_hash, fts_tokens, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
             ON CONFLICT (path) DO UPDATE SET session = EXCLUDED.session, lang = EXCLUDED.lang, revision = EXCLUDED.revision, body = EXCLUDED.body, body_hash = EXCLUDED.body_hash, fts_tokens = EXCLUDED.fts_tokens, updated_at = EXCLUDED.updated_at`,
            [d.path, session, l, rev, d.prev_body, hash, tokenized, now])
        }
        await c.query(`INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,'revert',$8,$9)`,
          [d.path, session, l, rev, d.prev_body, hash, prev === 0 ? null : prev, newCs, now])
      }
      await c.query('INSERT INTO changeset_docs (changeset_id, path, prev_body, next_body) VALUES ($1,$2,$3,$4)', [newCs, d.path, d.next_body, d.prev_body])
      revisions.push({ path: d.path, revision: rev, change: 'revert' })
    }
    // Remove move redirects recorded by the reverted changeset so restored old paths do not redirect to deleted targets.
    await c.query('DELETE FROM document_redirects WHERE changeset_id = $1', [changesetId])
    await c.query('UPDATE changesets SET reverted_at = $2 WHERE id = $1', [changesetId, now])
    written = revisions
    return { ok: true, changeset_id: newCs, revisions: revisions.map((r) => ({ path: r.path, revision: r.revision })) }
  })
  if (out.ok) await emitAll(deps, session, session, out.changeset_id, written)
  return out
}
