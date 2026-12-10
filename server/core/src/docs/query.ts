/** Read-only document helpers. All SQL parameterised. Own work. */
import {
  classifyDocDisplayTier,
  isHtmlDocPath,
  parseFrontmatter,
  resolveDocAudience,
  stripHtmlToText,
  type DocAudience,
  type DocDisplayTier,
} from '@anywhereai/docs'
import { readRevisionBody, resolveRevisionRows } from './history.ts'
import type { DocQ as Queryable } from './types.ts'
import type { DocRow } from './types.ts'
import { detectPgvectorReady, vectorLiteral, type EmbeddingClient } from './embeddings.ts'

const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (m) => '\\' + m)
const HAS_CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const HTML_SAFE_BODY_SQL = "CASE WHEN path ~* '\\.html?$' AND fts_tokens <> '' THEN fts_tokens ELSE body END"
/**
 * SQL path priority tier for search ordering so human main docs sort ahead of agent/system paths
 * (`bots/*`, `handoffs/*`, `system/*`, `AGENTS.md`, `_module.md`, `projects/.../config`, task details)
 * BEFORE `LIMIT` truncation — preventing alphabetical `bots/*`/`handoffs/*` paths from crowding out
 * human main docs in CJK / substring queries.
 */
const SEARCH_PATH_TIER_SQL = `CASE
  WHEN LOWER(path) = 'bots' OR LOWER(path) LIKE 'bots/%'
    OR LOWER(path) = 'handoffs' OR LOWER(path) LIKE 'handoffs/%'
    OR LOWER(path) = 'system' OR LOWER(path) LIKE 'system/%'
    OR LOWER(path) = 'agents.md' OR LOWER(path) LIKE '%/agents.md'
    OR LOWER(path) = '_module.md' OR LOWER(path) LIKE '%/_module.md'
    OR LOWER(path) LIKE 'projects/%/config'
    OR LOWER(path) LIKE 'inbox/task-details/%'
    OR LOWER(path) LIKE 'inbox/tasks/%'
    OR LOWER(path) LIKE '%/task-details/%'
    OR LOWER(path) LIKE 'projects/%/tasks/%'
  THEN 2
  WHEN LOWER(path) LIKE 'projects/%/log'
  THEN 1
  ELSE 0
END`
/** Shared SQL predicate restricting queries to documents visible to agents (excludes `sealed/` case-insensitively and `agent_access='none'`). */
export const AGENT_VISIBLE_DOC_SQL = "agent_access <> 'none' AND LOWER(path) <> 'sealed' AND LOWER(path) NOT LIKE 'sealed/%'"
export type DocMeta = Omit<DocRow, 'body'>
const META = 'path, session, lang, revision, body_hash, created_at, updated_at'

export async function getDoc(q: Queryable, path: string, opts: { revision?: number } = {}): Promise<DocRow | null> {
  if (opts.revision === undefined) {
    const r = await q.query<DocRow>('SELECT path, session, lang, revision, body, body_hash, created_at, updated_at, agent_access FROM documents WHERE path = $1', [path])
    return r.rows[0] ?? null
  }
  const r = await q.query<DocRow & { body_kind?: string }>(
    `SELECT dr.path, dr.session, dr.lang, dr.revision, dr.body, dr.body_hash, dr.body_kind, dr.created_at, dr.created_at AS updated_at,
            CASE
              WHEN LOWER(dr.path) = 'sealed' OR LOWER(dr.path) LIKE 'sealed/%' THEN 'none'
              WHEN d.agent_access = 'none' OR dr.agent_access = 'none' THEN 'none'
              ELSE COALESCE(d.agent_access, dr.agent_access, 'open')
            END AS agent_access
       FROM document_revisions dr
       LEFT JOIN documents d ON d.path = dr.path
      WHERE dr.path = $1 AND dr.revision = $2 AND dr.change_type <> 'delete'`,
    [path, opts.revision],
  )
  const row = r.rows[0]
  if (!row) return null
  const { body_kind: kind, ...doc } = row
  // Older revisions are stored as reverse deltas (migration 0073); rebuild and verify the full text.
  if (kind === 'rdelta') doc.body = (await readRevisionBody(q, path, opts.revision))?.body ?? ''
  return doc
}

export interface ListOpts { prefix?: string | undefined; lang?: 'zh' | 'en' | undefined; limit?: number | undefined; /** keyset cursor: the last path of the previous page */ after?: string | undefined; excludeSealed?: boolean | undefined }
export async function listDocs(q: Queryable, o: ListOpts = {}): Promise<{ docs: DocMeta[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(o.limit ?? 50, 1), 200)
  const where: string[] = []
  const args: unknown[] = []
  if (o.prefix) { args.push(likeEscape(o.prefix) + '%'); where.push(`path LIKE $${String(args.length)} ESCAPE '\\'`) }
  if (o.lang) { args.push(o.lang); where.push(`lang = $${String(args.length)}`) }
  if (o.after !== undefined) { args.push(o.after); where.push(`path > $${String(args.length)}`) }
  if (o.excludeSealed) { where.push(AGENT_VISIBLE_DOC_SQL) }
  args.push(limit + 1)
  const r = await q.query<DocMeta>(`SELECT ${META} FROM documents ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY path COLLATE "C" LIMIT $${String(args.length)}`, args)
  const more = r.rows.length > limit
  const docs = more ? r.rows.slice(0, limit) : r.rows
  return { docs, nextCursor: more ? (docs[docs.length - 1]?.path ?? null) : null }
}

export interface RevisionRow { revision: number; session: string; lang: 'zh' | 'en'; body_hash: string; prev_revision: number | null; change_type: string; changeset_id: string; created_at: number; body?: string }
export async function getRevisions(q: Queryable, path: string, o: { limit?: number; before?: number; includeBody?: boolean; excludeSealed?: boolean } = {}): Promise<{ revisions: RevisionRow[]; nextBefore: number | null }> {
  const limit = Math.min(Math.max(o.limit ?? 50, 1), 200)
  if (o.excludeSealed) {
    const lp = path.toLowerCase()
    if (lp === 'sealed' || lp.startsWith('sealed/')) return { revisions: [], nextBefore: null }
  }
  const args: unknown[] = [path]
  let cond = ''
  if (o.before !== undefined) { args.push(o.before); cond += ` AND dr.revision < $${String(args.length)}` }
  if (o.excludeSealed) {
    cond += ` AND dr.agent_access <> 'none' AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.path = dr.path AND d.agent_access = 'none')`
  }
  args.push(limit + 1)
  const r = await q.query<RevisionRow & { body_kind?: string; delta_base?: string | null }>(
    `SELECT dr.revision, dr.session, dr.lang, dr.body_hash, dr.prev_revision, dr.change_type, dr.changeset_id, dr.created_at${o.includeBody ? ', dr.body, dr.body_kind, dr.delta_base' : ''} FROM document_revisions dr WHERE dr.path = $1${cond} ORDER BY dr.revision DESC LIMIT $${String(args.length)}`, args)
  const more = r.rows.length > limit
  let revisions: RevisionRow[] = more ? r.rows.slice(0, limit) : r.rows
  if (o.includeBody) {
    const full = await resolveRevisionRows(q, path, revisions as (RevisionRow & { body_kind?: string; delta_base?: string | null })[])
    revisions = revisions.map((row) => {
      const { body_kind: _k, delta_base: _b, ...rest } = row as RevisionRow & { body_kind?: string; delta_base?: string | null }
      return { ...rest, body: full.get(Number(row.revision)) ?? '' }
    })
  }
  return { revisions, nextBefore: more ? (revisions[revisions.length - 1]?.revision ?? null) : null }
}

export interface SearchOpts {
  limit?: number
  prefix?: string | undefined
  lang?: 'zh' | 'en' | undefined
  tokenize?: ((t: string) => string) | undefined
  mode?: 'auto' | 'hybrid' | 'fts' | undefined
  pgvectorEnabled?: boolean | undefined
  embedder?: EmbeddingClient | undefined
  excludeSealed?: boolean | undefined
}

export interface SearchHit {
  path: string
  revision: number
  lang: 'zh' | 'en'
  rank: number
  snippet: string
  line?: number
  score?: number
  matchedBy?: ('vector' | 'fts' | 'substring')[]
  ftsRank?: number
  vectorScore?: number
  /** Effective document audience (`'human' | 'agent'`) derived from path & frontmatter. */
  audience?: DocAudience
  /** Frontmatter `type` value when present on Markdown docs. */
  docType?: string
  /** E1 logical display tier (`'main' | 'ai_memory' | 'project_log' | 'agent_system'`). */
  displayTier?: DocDisplayTier
}

function unquoteFmScalar(raw: string | undefined): string {
  if (!raw) return ''
  const v = raw.replace(/\s+#.*$/, '').trim()
  if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) {
    return v.slice(1, -1).trim()
  }
  return v
}

function extractSearchHitMeta(path: string, body: string | undefined): {
  audience: DocAudience
  docType?: string
  displayTier: DocDisplayTier
} {
  const safeBody = typeof body === 'string' && !isHtmlDocPath(path) ? body : undefined
  let docType: string | undefined
  if (safeBody) {
    const fm = parseFrontmatter(safeBody)
    if (fm && !('unclosed' in fm)) {
      const t = unquoteFmScalar(fm.fields.type)
      if (t) docType = t
    }
  }
  const audience = resolveDocAudience(path, docType, safeBody)
  const displayTier = classifyDocDisplayTier(path, docType, safeBody)
  return { audience, ...(docType ? { docType } : {}), displayTier }
}

function displayTierRank(tier: DocDisplayTier | undefined): number {
  if (tier === 'agent_system') return 2
  if (tier === 'project_log') return 1
  return 0
}

/**
 * Find the 1-based line number of the best match for `query` inside a Markdown document body,
 * skipping YAML frontmatter. Prefers an exact substring match of the full query, then the line
 * matching the highest number of query tokens.
 */
export function findFirstMatchLine(body: string, query: string): number | undefined {
  const needle = query.trim().toLowerCase()
  if (!body || !needle) return undefined
  const lines = body.split(/\r?\n/)
  let start = 0
  if (lines[0]?.trim() === '---') {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i]?.trim() === '---') {
        start = i + 1
        break
      }
    }
  }
  for (let i = start; i < lines.length; i++) {
    if (lines[i]!.toLowerCase().includes(needle)) return i + 1
  }
  const tokens = [...new Set(needle.split(/[\s,;:()[\]{}"'`]+/).filter((t) => t.length > 0))].slice(0, 8)
  if (tokens.length <= 1) return undefined
  let bestLine: number | undefined
  let bestCount = 0
  for (let i = start; i < lines.length; i++) {
    const low = lines[i]!.toLowerCase()
    let count = 0
    for (const tok of tokens) {
      if (low.includes(tok)) count++
    }
    if (count > bestCount) {
      bestCount = count
      bestLine = i + 1
      if (count === tokens.length) break
    }
  }
  return bestLine
}

export type DegradedReason =
  | 'pgvector_disabled'
  | 'pgvector_unavailable'
  | 'embedding_unconfigured'
  | 'embedding_failed'
  | 'no_embeddings'

export interface SearchResult {
  mode: 'hybrid' | 'fts' | 'substring'
  degradedReason?: DegradedReason
  hits: SearchHit[]
}

function filterClause(startIndex: number, o: Pick<SearchOpts, 'prefix' | 'lang' | 'excludeSealed'>): { sql: string; args: unknown[] } {
  const filt: string[] = []
  const args: unknown[] = []
  let idx = startIndex
  if (o.prefix) {
    idx++
    args.push(likeEscape(o.prefix) + '%')
    filt.push(`AND path LIKE $${String(idx)} ESCAPE '\\'`)
  }
  if (o.lang) {
    idx++
    args.push(o.lang)
    filt.push(`AND lang = $${String(idx)}`)
  }
  if (o.excludeSealed) {
    filt.push(`AND ${AGENT_VISIBLE_DOC_SQL}`)
  }
  return { sql: filt.join(' '), args }
}

async function lexicalSearch(
  q: Queryable,
  text: string,
  o: SearchOpts,
  limit: number,
): Promise<{ mode: 'fts' | 'substring'; hits: SearchHit[] }> {
  const trimmed = text.trim()
  if (trimmed === '') {
    return { mode: 'fts', hits: [] }
  }
  // Without a CJK tokenizer, Postgres `'simple'` tsvector cannot segment continuous CJK runs
  // (returning partial hits for space-isolated words while silently missing unspaced CJK docs).
  // Go straight to escaped substring matching so recall is complete and `mode: 'substring'` is honest.
  const skipSimpleFtsForCjk = !o.tokenize && HAS_CJK.test(trimmed)
  if (!skipSimpleFtsForCjk) {
    const words = o.tokenize?.(trimmed).trim() ?? ''
    const ftsQuery = words !== '' ? words : trimmed
    const ftsFilter = filterClause(1, o)
    const ftsArgs = [ftsQuery, ...ftsFilter.args, limit]
    const fts = await q.query<{ path: string; revision: number; lang: 'zh' | 'en'; body?: string; rank: number; snippet: string }>(
      `WITH q AS (SELECT plainto_tsquery('simple', $1) AS query),
            ranked AS (
              SELECT path, revision, lang, body, fts_tokens, ts_rank(fts, q.query)::float8 AS rank
                FROM documents, q
               WHERE fts @@ q.query ${ftsFilter.sql}
               ORDER BY rank DESC, ${SEARCH_PATH_TIER_SQL} ASC, path COLLATE "C"
               LIMIT $${String(ftsArgs.length)}
            )
       SELECT path, revision, lang, body, rank,
              ts_headline('simple', ${HTML_SAFE_BODY_SQL}, (SELECT query FROM q), 'MaxWords=24, MinWords=8, ShortWord=0') AS snippet
         FROM ranked
        ORDER BY rank DESC, ${SEARCH_PATH_TIER_SQL} ASC, path COLLATE "C"`,
      ftsArgs,
    )
    if (fts.rows.length > 0) {
      return {
        mode: 'fts',
        hits: fts.rows.map((r) => {
          const line = isHtmlDocPath(r.path) ? undefined : findFirstMatchLine(r.body ?? '', trimmed)
          const meta = extractSearchHitMeta(r.path, r.body)
          return {
            path: r.path,
            revision: r.revision,
            lang: r.lang,
            rank: r.rank,
            snippet: r.snippet,
            ...(line !== undefined ? { line } : {}),
            score: r.rank,
            ftsRank: r.rank,
            matchedBy: ['fts'],
            ...meta,
          }
        }),
      }
    }
  }
  const pat = '%' + likeEscape(trimmed) + '%'
  const subFetchLimit = Math.min(Math.max(limit * 2, 60), 200)
  const subFilter = filterClause(1, o)
  const subArgs = [pat, ...subFilter.args, subFetchLimit]
  let sub = await q.query<{ path: string; revision: number; lang: 'zh' | 'en'; body: string }>(
    `SELECT path, revision, lang, body
       FROM documents
      WHERE (${HTML_SAFE_BODY_SQL} ILIKE $1 ESCAPE '\\' OR path ILIKE $1 ESCAPE '\\') ${subFilter.sql}
      ORDER BY ${SEARCH_PATH_TIER_SQL} ASC, path COLLATE "C"
      LIMIT $${String(subArgs.length)}`,
    subArgs,
  )
  if (sub.rows.length === 0) {
    const terms = trimmed.split(/\s+/).filter(Boolean).slice(0, 8)
    if (terms.length >= 2) {
      const termPats = terms.map((t) => '%' + likeEscape(t) + '%')
      const termPreds = terms.map((_, i) => `(${HTML_SAFE_BODY_SQL} ILIKE $${String(i + 1)} ESCAPE '\\' OR path ILIKE $${String(i + 1)} ESCAPE '\\')`).join(' AND ')
      const multiFilter = filterClause(terms.length, o)
      const multiArgs = [...termPats, ...multiFilter.args, subFetchLimit]
      sub = await q.query<{ path: string; revision: number; lang: 'zh' | 'en'; body: string }>(
        `SELECT path, revision, lang, body
           FROM documents
          WHERE ${termPreds} ${multiFilter.sql}
          ORDER BY ${SEARCH_PATH_TIER_SQL} ASC, path COLLATE "C"
          LIMIT $${String(multiArgs.length)}`,
        multiArgs,
      )
    }
  }
  const rankedSubHits: SearchHit[] = sub.rows
    .map((r) => {
      const html = isHtmlDocPath(r.path)
      const line = html ? undefined : findFirstMatchLine(r.body ?? '', trimmed)
      const meta = extractSearchHitMeta(r.path, r.body)
      return {
        path: r.path,
        revision: r.revision,
        lang: r.lang,
        rank: 0,
        score: 0,
        matchedBy: ['substring'] as ('vector' | 'fts' | 'substring')[],
        snippet: snippetOf(html ? stripHtmlToText(r.body ?? '') : (r.body ?? ''), trimmed),
        ...(line !== undefined ? { line } : {}),
        ...meta,
      }
    })
    .sort((a, b) => displayTierRank(a.displayTier) - displayTierRank(b.displayTier) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .slice(0, limit)

  return {
    mode: 'substring',
    hits: rankedSubHits,
  }
}

/**
 * Document search: hybrid RRF (`k=60`) over pgvector cosine similarity + FTS when enabled and ready,
 * with graceful fallback to FTS (`'simple'` + `fts_tokens`) and case-insensitive substring match.
 */
export async function searchDocs(q: Queryable, text: string, o: SearchOpts = {}): Promise<SearchResult> {
  const limit = Math.min(Math.max(o.limit ?? 20, 1), 100)
  const mode = o.mode ?? 'auto'

  if (text.trim() === '') {
    const base = await lexicalSearch(q, text, o, limit)
    if (mode === 'hybrid' && !o.pgvectorEnabled) return { ...base, degradedReason: 'pgvector_disabled' }
    return base
  }

  if (mode === 'fts') {
    return lexicalSearch(q, text, o, limit)
  }

  if (!o.pgvectorEnabled) {
    const base = await lexicalSearch(q, text, o, limit)
    return mode === 'hybrid' ? { ...base, degradedReason: 'pgvector_disabled' } : base
  }

  const pgv = await detectPgvectorReady(q)
  if (!pgv.ready) {
    const base = await lexicalSearch(q, text, o, limit)
    return { ...base, degradedReason: 'pgvector_unavailable' }
  }

  if (!o.embedder?.configured) {
    const base = await lexicalSearch(q, text, o, limit)
    return { ...base, degradedReason: 'embedding_unconfigured' }
  }

  let queryVec: number[]
  let queryLit: string
  try {
    const vecs = await o.embedder.embed([text])
    if (!vecs[0]) throw new Error('empty embedding returned')
    queryVec = vecs[0]
    queryLit = vectorLiteral(queryVec)
  } catch {
    const base = await lexicalSearch(q, text, o, limit)
    return { ...base, degradedReason: 'embedding_failed' }
  }

  const candLimit = Math.min(limit * 3, 100)
  const vecFilter = filterClause(2, o)
  const vecArgs = [queryLit, queryVec.length, ...vecFilter.args, candLimit]
  const [vecAttempt, lex] = await Promise.all([
    q.query<{ path: string; revision: number; lang: 'zh' | 'en'; body: string; vscore: number }>(
      `SELECT path, revision, lang, body, (1 - (embedding <=> $1::vector))::float8 AS vscore
         FROM documents
        WHERE embedding IS NOT NULL AND vector_dims(embedding) = $2 ${vecFilter.sql}
        ORDER BY embedding <=> $1::vector ASC, path COLLATE "C"
        LIMIT $${String(vecArgs.length)}`,
      vecArgs,
    ).then((res) => ({ ok: true as const, res }), () => ({ ok: false as const })),
    lexicalSearch(q, text, o, candLimit),
  ])
  if (!vecAttempt.ok) {
    return { mode: lex.mode, hits: lex.hits.slice(0, limit), degradedReason: 'pgvector_unavailable' }
  }
  const vecRes = vecAttempt.res

  if (vecRes.rows.length === 0) {
    return { mode: lex.mode, hits: lex.hits.slice(0, limit), degradedReason: 'no_embeddings' }
  }

  const K = 60
  interface CombinedEntry {
    path: string
    revision: number
    lang: 'zh' | 'en'
    snippet: string
    line?: number
    rrf: number
    matchedBy: ('vector' | 'fts' | 'substring')[]
    ftsRank?: number
    vectorScore?: number
    audience?: DocAudience
    docType?: string
    displayTier?: DocDisplayTier
  }
  const byPath = new Map<string, CombinedEntry>()

  const seenLex = new Set<string>()
  let lexPos = 0
  for (const h of lex.hits) {
    if (seenLex.has(h.path)) continue
    seenLex.add(h.path)
    lexPos++
    byPath.set(h.path, {
      path: h.path,
      revision: h.revision,
      lang: h.lang,
      snippet: h.snippet,
      ...(h.line !== undefined ? { line: h.line } : {}),
      rrf: 0.5 / (K + lexPos),
      matchedBy: [lex.mode],
      ...(lex.mode === 'fts' ? { ftsRank: h.rank } : {}),
      ...(h.audience ? { audience: h.audience } : {}),
      ...(h.docType ? { docType: h.docType } : {}),
      ...(h.displayTier ? { displayTier: h.displayTier } : {}),
    })
  }

  const seenVec = new Set<string>()
  let vecPos = 0
  for (const v of vecRes.rows) {
    if (seenVec.has(v.path)) continue
    seenVec.add(v.path)
    vecPos++
    const vecTerm = 0.5 / (K + vecPos)
    const cur = byPath.get(v.path)
    if (cur) {
      cur.rrf += vecTerm
      cur.vectorScore = v.vscore
      if (!cur.matchedBy.includes('vector')) cur.matchedBy.push('vector')
    } else {
      const html = isHtmlDocPath(v.path)
      const line = html ? undefined : findFirstMatchLine(v.body, text)
      const meta = extractSearchHitMeta(v.path, v.body)
      byPath.set(v.path, {
        path: v.path,
        revision: v.revision,
        lang: v.lang,
        snippet: snippetOf(html ? stripHtmlToText(v.body) : v.body, text),
        ...(line !== undefined ? { line } : {}),
        rrf: vecTerm,
        matchedBy: ['vector'],
        vectorScore: v.vscore,
        ...meta,
      })
    }
  }

  const hits: SearchHit[] = [...byPath.values()]
    .sort((a, b) => (b.rrf - a.rrf) || (displayTierRank(a.displayTier) - displayTierRank(b.displayTier)) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .slice(0, limit)
    .map((e) => ({
      path: e.path,
      revision: e.revision,
      lang: e.lang,
      rank: e.rrf,
      score: e.rrf,
      snippet: e.snippet,
      ...(e.line !== undefined ? { line: e.line } : {}),
      matchedBy: e.matchedBy,
      ...(e.ftsRank !== undefined ? { ftsRank: e.ftsRank } : {}),
      ...(e.vectorScore !== undefined ? { vectorScore: e.vectorScore } : {}),
      ...(e.audience ? { audience: e.audience } : {}),
      ...(e.docType ? { docType: e.docType } : {}),
      ...(e.displayTier ? { displayTier: e.displayTier } : {}),
    }))

  return { mode: 'hybrid', hits }
}

function snippetOf(body: string, needle: string): string {
  const lower = body.toLowerCase()
  const i = lower.indexOf(needle.toLowerCase())
  if (i >= 0) return body.slice(Math.max(0, i - 40), i + needle.length + 80)
  for (const term of needle.trim().split(/\s+/).filter(Boolean)) {
    const idx = lower.indexOf(term.toLowerCase())
    if (idx >= 0) return body.slice(Math.max(0, idx - 40), idx + term.length + 80)
  }
  return body.slice(0, 120)
}
