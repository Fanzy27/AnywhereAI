/**
 * Deterministic similarity lookup for Vault context and Inbox hints. Own work.
 * Used as read-only reference (`source_window_get`, extraction prompt context, and Inbox card similarity hints);
 * Core never auto-suppresses candidates by character-bigram similarity.
 */
import { createHash } from 'node:crypto'
import type { DedupeHit } from '@anywhereai/protocol'
import type { DocQ } from '../docs/types.ts'
import { AGENT_VISIBLE_DOC_SQL } from '../docs/query.ts'
import { searchTargets } from '../docs/structure.ts'

/** Lowercase, strip whitespace/punctuation, normalize dates so "11月17日" and "2026-11-17" compare equal. */
export function normalizeText(input: string): string {
  let s = input.toLowerCase()
  s = s.replace(/(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})\s*日?/g, (_m, y: string, mo: string, d: string) => `${y}-${String(Number(mo))}-${String(Number(d))}`)
  s = s.replace(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/g, (_m, mo: string, d: string) => `-${String(Number(mo))}-${String(Number(d))}`)
  s = s.replace(/[\s\u3000]+/g, '')
  s = s.replace(/[，。！？；：、,.!?;:"'“”‘’（）()【】[\]<>《》\-—_~`|/\\*#>]+/g, '')
  return s
}

/** Character bigrams: cheap, language-agnostic, good enough for Chinese short entries. */
export function bigrams(s: string): Set<string> {
  const out = new Set<string>()
  const n = normalizeText(s)
  for (let i = 0; i < n.length - 1; i++) out.add(n.slice(i, i + 2))
  if (n.length === 1) out.add(n)
  return out
}

/** Jaccard over bigrams. Identical short strings (<= 3 chars) score 1 when equal. */
export function similarity(a: string, b: string): number {
  return similarityPrepared(prepareSimilarity(a), b)
}

/** A query string normalized and split into bigrams once, for scoring against many paragraphs. */
interface PreparedText { norm: string; grams: Set<string> | undefined }
function prepareSimilarity(a: string): PreparedText { return { norm: normalizeText(a), grams: undefined } }
function similarityPrepared(pa: PreparedText, b: string): number {
  const na = pa.norm, nb = normalizeText(b)
  if (na === '' || nb === '') return 0
  if (na === nb) return 1
  const A = pa.grams ??= bigrams(na), B = bigrams(nb)
  let inter = 0
  for (const x of A) if (B.has(x)) inter++
  return inter / (A.size + B.size - inter)
}

/** A stable hash of the semantic content used for idempotency keys. */
export function contentKey(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32)
}

export interface SimilarDocHit extends DedupeHit { mode: 'fts' | 'substring' }

/**
 * Search the document library for text similar to `text`. FTS is used as a first pass, but Chinese bodies often need
 * paragraph-level scoring, so the newest `scan` documents are also compared directly (bounded, deterministic).
 * A long document must not automatically suppress a short entry: only the best-scoring paragraph counts.
 */
export async function findSimilarDocs(q: DocQ, text: string, opts: { limit?: number; tokenize?: ((t: string) => string) | undefined; scan?: number } = {}): Promise<SimilarDocHit[]> {
  const limit = opts.limit ?? 8
  const scan = Math.min(Math.max(opts.scan ?? 200, 1), 1_000)
  const paths = new Set<string>()
  try {
    const { hits } = await searchTargets(q, text, { limit, ...(opts.tokenize ? { tokenize: opts.tokenize } : {}) })
    for (const h of hits) paths.add(h.path)
  } catch { /* FTS is best-effort; the paragraph scan below is the source of truth */ }
  const bodies = new Map((await q.query<{ path: string; body: string }>(
    `SELECT path, left(body, 20000) AS body FROM documents WHERE path NOT LIKE 'system/%' AND ${AGENT_VISIBLE_DOC_SQL} ORDER BY updated_at DESC LIMIT $1`, [scan])).rows.map((r) => [r.path, r.body]))
  const missing = [...paths].filter((p) => !bodies.has(p))
  if (missing.length > 0) {
    const rows = (await q.query<{ path: string; body: string }>(`SELECT path, left(body, 20000) AS body FROM documents WHERE path = ANY($1::text[]) AND ${AGENT_VISIBLE_DOC_SQL}`, [missing])).rows
    const byPath = new Map(rows.map((r) => [r.path, r.body]))
    for (const p of missing) { const b = byPath.get(p); if (b !== undefined) bodies.set(p, b) }
  }
  const prepared = prepareSimilarity(text)
  const out: SimilarDocHit[] = []
  for (const [path, body] of bodies) {
    const best = bestParagraphPrepared(body, prepared)
    if (best.score < 0.35) continue
    out.push({ path, ...(best.section !== undefined ? { section: best.section } : {}), score: Math.min(1, Number(best.score.toFixed(3))), excerpt: best.excerpt.slice(0, 300), mode: paths.has(path) ? 'fts' : 'substring' })
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit)
}

/** Best-scoring paragraph (or line block) of a Markdown body, with its nearest preceding heading. */
export function bestParagraph(body: string, text: string): { score: number; excerpt: string; section?: string } {
  return bestParagraphPrepared(body, prepareSimilarity(text))
}

function bestParagraphPrepared(body: string, text: PreparedText): { score: number; excerpt: string; section?: string } {
  const lines = body.split(/\r?\n/)
  let heading: string | undefined
  let best: { score: number; excerpt: string; section?: string } = { score: 0, excerpt: '' }
  let block: string[] = []
  const flush = (): void => {
    if (block.length === 0) return
    const para = block.join(' ').trim()
    block = []
    if (para === '') return
    const score = similarityPrepared(text, para)
    if (score > best.score) best = { score, excerpt: para, ...(heading !== undefined ? { section: heading } : {}) }
  }
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line)) { flush(); heading = line.trim(); continue }
    if (line.trim() === '') { flush(); continue }
    block.push(line.replace(/^\s*[-*+]\s+\[[ xX]\]\s*/, ''))
  }
  flush()
  return best
}

/** Compare against existing todo lines of a target document. */
export function similarTodoLines(body: string, text: string, path: string): SimilarDocHit[] {
  const prepared = prepareSimilarity(text)
  const out: SimilarDocHit[] = []
  for (const line of body.split(/\r?\n/)) {
    if (!/^\s*[-*+]\s+\[[ xX]\]/.test(line)) continue
    const plain = line.replace(/^\s*[-*+]\s+\[[ xX]\]\s*/, '').replace(/<!--.*$/s, '').replace(/@[a-z]+\([^)]*\)/g, '').trim()
    const score = similarityPrepared(prepared, plain)
    if (score >= 0.6) out.push({ path, score: Math.min(1, Number(score.toFixed(3))), excerpt: plain.slice(0, 200), mode: 'substring' })
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 5)
}

export interface SimilarityDecision { hits: DedupeHit[]; action: 'new' | 'append' | 'update' }

/**
 * Summarize informational document similarity hits for UI display (`new` | `append` | `update`).
 * Candidates are never auto-suppressed by bigram score.
 */
export function decide(existingTodo: SimilarDocHit[], docs: SimilarDocHit[], o: { updateAt?: number } = {}): SimilarityDecision {
  const updateAt = o.updateAt ?? 0.8
  const all = [...existingTodo, ...docs].filter((h) => h.score >= 0.35).sort((a, b) => b.score - a.score).slice(0, 6)
  const hits: DedupeHit[] = all.map((h) => ({ path: h.path, ...(h.section !== undefined ? { section: h.section } : {}), score: h.score, ...(h.excerpt !== undefined ? { excerpt: h.excerpt } : {}) }))
  const top = all[0]
  const action: SimilarityDecision['action'] = top === undefined ? 'new'
    : top.score >= updateAt ? 'update'
      : all.some((h) => h.score >= 0.6) ? 'append' : 'new'
  return { hits, action }
}
