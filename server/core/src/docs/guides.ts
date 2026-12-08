/** Guide receipts (E_GUIDE_UNREAD backing store). Guide chains come from @anywhereai/docs `requiredGuides`. Own work. */
import { ProtocolError } from '@anywhereai/protocol'
import { guideHash, isGuidePath, unreadGuides, type GuideReceipt } from '@anywhereai/docs'
import type { DocQ as Queryable } from './types.ts'
import { DocPath } from './types.ts'

import { isSealedPath } from './paths.ts'

/** Current bodies of the given guide paths (missing guides are absent from the map = not required). Matches case-insensitively so mixed-case dir writes cannot bypass ancestor guides. */
export async function guideBodies(q: Queryable, guidePaths: string[], opts: { excludeSealed?: boolean } = {}): Promise<Map<string, string>> {
  if (guidePaths.length === 0) return new Map()
  const filteredPaths = opts.excludeSealed ? guidePaths.filter((p) => !isSealedPath(p)) : guidePaths
  if (filteredPaths.length === 0) return new Map()
  const lowers = [...new Set(filteredPaths.map((p) => p.toLowerCase()))]
  const visClause = opts.excludeSealed ? ` AND agent_access <> 'none' AND lower(path) <> 'sealed' AND lower(path) NOT LIKE 'sealed/%'` : ''
  const r = await q.query<{ path: string; body: string }>(`SELECT path, body FROM documents WHERE lower(path) = ANY($1::text[])${visClause}`, [lowers])
  const exact = new Map(r.rows.map((x) => [x.path, x.body]))
  const byLower = new Map<string, string>()
  for (const x of r.rows) if (!byLower.has(x.path.toLowerCase())) byLower.set(x.path.toLowerCase(), x.body)
  const out = new Map<string, string>()
  for (const gp of filteredPaths) {
    const body = exact.get(gp) ?? byLower.get(gp.toLowerCase())
    if (body !== undefined) out.set(gp, body)
  }
  return out
}

export async function receiptsOf(q: Queryable, sessionId: string, guidePaths: string[]): Promise<GuideReceipt[]> {
  if (guidePaths.length === 0) return []
  const lowers = [...new Set(guidePaths.map((p) => p.toLowerCase()))]
  const r = await q.query<{ guide_path: string; guide_hash: string; read_at: number }>(
    'SELECT guide_path, guide_hash, read_at FROM guide_receipts WHERE session_id = $1 AND lower(guide_path) = ANY($2::text[])', [sessionId, lowers])
  const out: GuideReceipt[] = r.rows.map((x) => ({ path: x.guide_path, hash: x.guide_hash, at: x.read_at }))
  const byLower = new Map(r.rows.map((x) => [x.guide_path.toLowerCase(), x]))
  for (const gp of guidePaths) {
    if (!r.rows.some((x) => x.guide_path === gp)) {
      const hit = byLower.get(gp.toLowerCase())
      if (hit) out.push({ path: gp, hash: hit.guide_hash, at: hit.read_at })
    }
  }
  return out
}

/** Record that `sessionId` read the guide at its current version. Reading a guide that does not exist yet is recorded with an empty hash (nothing required). */
export async function markGuideRead(sessionId: string, session: string, guidePath: string, q: Queryable, now: number = Date.now(), opts: { excludeSealed?: boolean } = {}): Promise<{ hash: string }> {
  if (!DocPath.safeParse(guidePath).success || !isGuidePath(guidePath)) throw new ProtocolError('E_VALIDATION', 'guide_path must be an AGENTS.md path')
  const body = (await guideBodies(q, [guidePath], opts)).get(guidePath)
  const hash = body === undefined ? '' : guideHash(body)
  await q.query(
    `INSERT INTO guide_receipts (session_id, session, guide_path, guide_hash, read_at) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (session_id, guide_path) DO UPDATE SET session = EXCLUDED.session, guide_hash = EXCLUDED.guide_hash, read_at = EXCLUDED.read_at`,
    [sessionId, session, guidePath, hash, now])
  return { hash }
}

/** Which of `guidePaths` (existing guides only) has this session not read at their current version? Empty = all read. */
export async function unreadOf(q: Queryable, sessionId: string, guidePaths: string[]): Promise<string[]> {
  const bodies = await guideBodies(q, guidePaths)
  const receipts = await receiptsOf(q, sessionId, guidePaths)
  const getBody = (p: string): string | undefined => bodies.get(p)
  const missing = new Set<string>()
  // `unreadGuides(docPath, ...)` walks a doc path's chain; a guide path "x/AGENTS.md" has the chain [AGENTS.md, ..., x/AGENTS.md], so test each guide against itself.
  for (const g of guidePaths) if (unreadGuides(g, receipts, getBody).includes(g)) missing.add(g)
  return guidePaths.filter((g) => missing.has(g))
}

export async function hasReadGuides(sessionId: string, guidePaths: string[], q: Queryable): Promise<{ read: boolean; missing: string[] }> {
  const missing = await unreadOf(q, sessionId, [...new Set(guidePaths)])
  return { read: missing.length === 0, missing }
}
