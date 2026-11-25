/** Read-only document helpers. All SQL parameterised. Own work. */
import type { DocQ as Queryable } from './types.ts'
import type { DocRow } from './types.ts'

const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (m) => '\\' + m)
export type DocMeta = Omit<DocRow, 'body'>
const META = 'path, session, lang, revision, body_hash, created_at, updated_at'

export async function getDoc(q: Queryable, path: string, opts: { revision?: number } = {}): Promise<DocRow | null> {
  if (opts.revision === undefined) {
    const r = await q.query<DocRow>('SELECT path, session, lang, revision, body, body_hash, created_at, updated_at, agent_access FROM documents WHERE path = $1', [path])
    return r.rows[0] ?? null
  }
  const r = await q.query<DocRow>(
    `SELECT path, session, lang, revision, body, body_hash, created_at, created_at AS updated_at FROM document_revisions WHERE path = $1 AND revision = $2 AND change_type <> 'delete'`, [path, opts.revision])
  return r.rows[0] ?? null
}

export interface ListOpts { prefix?: string | undefined; lang?: 'zh' | 'en' | undefined; limit?: number | undefined; /** keyset cursor: the last path of the previous page */ after?: string | undefined }
export async function listDocs(q: Queryable, o: ListOpts = {}): Promise<{ docs: DocMeta[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(o.limit ?? 50, 1), 200)
  const where: string[] = []
  const args: unknown[] = []
  if (o.prefix) { args.push(likeEscape(o.prefix) + '%'); where.push(`path LIKE $${String(args.length)} ESCAPE '\\'`) }
  if (o.lang) { args.push(o.lang); where.push(`lang = $${String(args.length)}`) }
  if (o.after !== undefined) { args.push(o.after); where.push(`path > $${String(args.length)}`) }
  args.push(limit + 1)
  const r = await q.query<DocMeta>(`SELECT ${META} FROM documents ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY path COLLATE "C" LIMIT $${String(args.length)}`, args)
  const more = r.rows.length > limit
  const docs = more ? r.rows.slice(0, limit) : r.rows
  return { docs, nextCursor: more ? (docs[docs.length - 1]?.path ?? null) : null }
}

export interface RevisionRow { revision: number; session: string; lang: 'zh' | 'en'; body_hash: string; prev_revision: number | null; change_type: string; changeset_id: string; created_at: number; body?: string }
export async function getRevisions(q: Queryable, path: string, o: { limit?: number; before?: number; includeBody?: boolean } = {}): Promise<{ revisions: RevisionRow[]; nextBefore: number | null }> {
  const limit = Math.min(Math.max(o.limit ?? 50, 1), 200)
  const args: unknown[] = [path]
  let cond = ''
  if (o.before !== undefined) { args.push(o.before); cond = ` AND revision < $${String(args.length)}` }
  args.push(limit + 1)
  const r = await q.query<RevisionRow>(
    `SELECT revision, session, lang, body_hash, prev_revision, change_type, changeset_id, created_at${o.includeBody ? ', body' : ''} FROM document_revisions WHERE path = $1${cond} ORDER BY revision DESC LIMIT $${String(args.length)}`, args)
  const more = r.rows.length > limit
  const revisions = more ? r.rows.slice(0, limit) : r.rows
  return { revisions, nextBefore: more ? (revisions[revisions.length - 1]?.revision ?? null) : null }
}

export interface SearchHit { path: string; revision: number; lang: 'zh' | 'en'; rank: number; snippet: string }
/**
 * Full-text search over documents.fts ('simple' config + fts_tokens filled by the tokenizer hook, nodejieba when available). When the tsvector finds nothing
 * (e.g. a CJK fragment that the simple parser kept inside a longer token) it falls back to a case-insensitive substring match, flagged by `mode`.
 */
export async function searchDocs(q: Queryable, text: string, o: { limit?: number; prefix?: string | undefined; lang?: 'zh' | 'en' | undefined; tokenize?: ((t: string) => string) | undefined } = {}): Promise<{ mode: 'fts' | 'substring'; hits: SearchHit[] }> {
  const limit = Math.min(Math.max(o.limit ?? 20, 1), 100)
  const filt: string[] = []
  // with a tokenizer the query is segmented the same way the documents were (fts_tokens), so "交叉实验" matches a body that has those words
  const words = o.tokenize?.(text).trim() ?? ''
  const base: unknown[] = [words !== '' ? words : text]
  if (o.prefix) { base.push(likeEscape(o.prefix) + '%'); filt.push(`AND path LIKE $${String(base.length)} ESCAPE '\\'`) }
  if (o.lang) { base.push(o.lang); filt.push(`AND lang = $${String(base.length)}`) }
  const extra = filt.join(' ')
  const args = [...base, limit]
  const fts = await q.query<SearchHit>(
    `SELECT path, revision, lang, ts_rank(fts, query)::float8 AS rank, ts_headline('simple', body, query, 'MaxWords=24, MinWords=8, ShortWord=0') AS snippet
       FROM documents, plainto_tsquery('simple', $1) AS query WHERE fts @@ query ${extra} ORDER BY rank DESC, path COLLATE "C" LIMIT $${String(args.length)}`, args)
  if (fts.rows.length > 0 || text.trim() === '') return { mode: 'fts', hits: fts.rows }
  const pat = '%' + likeEscape(text) + '%'
  const sargs: unknown[] = [pat]
  const sfilt: string[] = []
  if (o.prefix) { sargs.push(likeEscape(o.prefix) + '%'); sfilt.push(`AND path LIKE $${String(sargs.length)} ESCAPE '\\'`) }
  if (o.lang) { sargs.push(o.lang); sfilt.push(`AND lang = $${String(sargs.length)}`) }
  sargs.push(limit)
  const sub = await q.query<{ path: string; revision: number; lang: 'zh' | 'en'; body: string }>(
    `SELECT path, revision, lang, body FROM documents WHERE (body ILIKE $1 ESCAPE '\\' OR path ILIKE $1 ESCAPE '\\') ${sfilt.join(' ')} ORDER BY path COLLATE "C" LIMIT $${String(sargs.length)}`, sargs)
  return { mode: 'substring', hits: sub.rows.map((r) => ({ path: r.path, revision: r.revision, lang: r.lang, rank: 0, snippet: snippetOf(r.body, text) })) }
}

function snippetOf(body: string, needle: string): string {
  const i = body.toLowerCase().indexOf(needle.toLowerCase())
  if (i < 0) return body.slice(0, 120)
  return body.slice(Math.max(0, i - 40), i + needle.length + 80)
}
