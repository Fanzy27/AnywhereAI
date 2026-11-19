/**
 * The single document write path. Own work. Chain per custom-modules.md §4 (all-or-nothing):
 *   B base revision -> G guide chain read (agents) -> C core lock (agents) -> X extension rules (P1: pass-through) -> M Markdown + per-type validation -> P approval.
 * Everything runs in ONE transaction under per-path advisory locks (sorted, so no deadlocks): a loser of a race re-reads the winner's revision and fails its
 * base_revision check. On success: documents + document_revisions + changesets + changeset_docs are written together; the FTS tsvector is refreshed by the
 * `documents_fts_trg` trigger. The doc_written events go out only after COMMIT, through the injected sink (docs/ does not import hub/).
 */
import { ProtocolError, issuesOf, type JsonValue } from '@anywhereai/protocol'
import { requiredGuides, needsApproval, guideIssue, NAV_PATH, type GuideReceipt } from '@anywhereai/docs'
import type { Db, Tx } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { newId, sha256hex } from '../util/ids.ts'
import { guideBodies, receiptsOf } from './guides.ts'
import { DELETED_HASH, type ApprovalNeed, type ApprovalVerifier } from './approvals.ts'
import { coreRootOf, inScope } from './paths.ts'
import { validateDocBody } from './validate.ts'
import { CommitInputSchema, type CommitFail, type CommitFailCode, type CommitInput, type CommitIssue, type CommitResult, type DocEventSink } from './types.ts'

export interface DocDeps {
  db: Db
  log?: Log | undefined
  /** called after COMMIT, once per touched path; exceptions are swallowed (the write is already durable) */
  emit?: DocEventSink | undefined
  /** without a verifier every approval-needing write fails with E_APPROVAL_REQUIRED (secure default) */
  approvals?: ApprovalVerifier | undefined
  /** Chinese word segmentation hook (nodejieba, later step): returns space-separated tokens stored in documents.fts_tokens */
  tokenize?: ((text: string) => string) | undefined
  now?: (() => number) | undefined
}

export const DOC_LOCK_NS = 727_002
export const SYSTEM_SESSION = 'system'

type Stage = 'B' | 'G' | 'C' | 'X' | 'M' | 'P'
interface Found { path: string; stage: Stage; issue: CommitIssue }
interface Cur { revision: number; body: string; lang: 'zh' | 'en' }

/** Take the per-path advisory locks (sorted: deadlock free). Shared by commit and revert. */
export async function lockPaths(c: Tx, paths: string[]): Promise<void> {
  for (const p of [...new Set(paths)].sort()) await c.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [DOC_LOCK_NS, p])
}

export async function currentOf(c: Tx, paths: string[]): Promise<{ cur: Map<string, Cur>; lastRev: Map<string, number> }> {
  const cur = new Map<string, Cur>()
  const lastRev = new Map<string, number>()
  if (paths.length === 0) return { cur, lastRev }
  const d = await c.query<{ path: string; revision: number; body: string; lang: 'zh' | 'en' }>('SELECT path, revision, body, lang FROM documents WHERE path = ANY($1::text[])', [paths])
  for (const r of d.rows) cur.set(r.path, { revision: r.revision, body: r.body, lang: r.lang })
  const m = await c.query<{ path: string; rev: number }>('SELECT path, max(revision)::bigint AS rev FROM document_revisions WHERE path = ANY($1::text[]) GROUP BY path', [paths])
  for (const r of m.rows) lastRev.set(r.path, r.rev)
  return { cur, lastRev }
}

export async function commit(raw: CommitInput, deps: DocDeps): Promise<CommitResult> {
  const parsed = CommitInputSchema.safeParse(raw)
  if (!parsed.success) throw new ProtocolError('E_VALIDATION', 'invalid commit', { issues: issuesOf(parsed.error) as unknown as JsonValue })
  const input = parsed.data
  const now = (deps.now ?? Date.now)()
  const sid = input.sessionId ?? input.session
  const touched = [...input.writes.map((w) => w.path), ...input.deletes.map((d) => d.path)]

  const out = await deps.db.tx(async (c): Promise<CommitResult> => {
    await lockPaths(c, touched)
    const { cur, lastRev } = await currentOf(c, touched)
    const found: Found[] = []
    const add = (path: string, stage: Stage, issue: CommitIssue): void => { found.push({ path, stage, issue }) }

    // B: base revision (0 = "must not exist") and delete targets
    for (const x of [...input.writes, ...input.deletes]) {
      if (x.base_revision === undefined) continue
      const have = cur.get(x.path)?.revision ?? 0
      if (have !== x.base_revision) add(x.path, 'B', { code: 'E_STALE_BASE', line: 1, params: { path: x.path, base_revision: x.base_revision, current_revision: have },
        expected: `"${x.path}" is at revision ${String(x.base_revision)}`, fix: `the document is now at revision ${String(have)}: re-read it (doc_read), re-apply your change on that revision and commit again` })
    }
    for (const d of input.deletes) if (!cur.has(d.path)) add(d.path, 'B', { code: 'E_DOC_NOT_FOUND', line: 1, params: { path: d.path }, expected: 'an existing document', fix: 'drop this path from deletes' })

    // G: guide chain (agents only; the system session is the trusted internal writer, not an LLM, so it has nothing to read)
    if (input.source === 'agent' && input.session !== SYSTEM_SESSION) {
      const chain = [...new Set(touched.flatMap((p) => requiredGuides(p)))]
      const bodies = await guideBodies(c, chain)
      const receipts: GuideReceipt[] = await receiptsOf(c, sid, chain)
      for (const p of touched) {
        const gi = guideIssue(p, 'agent', receipts, (g) => bodies.get(g))
        if (gi) add(p, 'G', gi)
      }
    }

    // C: core lock (agents other than the system session; deletes by agents are never allowed)
    if (input.source === 'agent' && input.session !== SYSTEM_SESSION) {
      for (const p of touched) {
        const root = coreRootOf(p)
        if (root !== undefined && !inScope(p, input.docScope)) add(p, 'C', { code: 'E_CORE_LOCKED', line: 1, params: { path: p, root },
          expected: `core path "${root}" is only writable by the system session or inside the agent's declared doc_scope`, fix: 'write outside the core directories, or ask the user to make this change' })
      }
      for (const d of input.deletes) add(d.path, 'C', { code: 'E_AGENT_DELETE', line: 1, params: { path: d.path }, expected: 'agents do not delete documents', fix: 'ask the user to delete it, or edit the content instead' })
    }

    // X: extension / module rules (_module.md field declarations): deferred to P1+, pass through.

    // M: Markdown parse + per-type validation
    let dirs: Set<string> | undefined
    if (input.writes.some((w) => w.path === NAV_PATH)) {
      dirs = new Set((await c.query<{ d: string }>(`SELECT DISTINCT split_part(path, '/', 1) AS d FROM documents WHERE position('/' in path) > 0`)).rows.map((r) => r.d))
      for (const w of input.writes) if (w.path.includes('/')) dirs.add(w.path.split('/')[0] ?? '')
    }
    const hasDir = dirs ? (d: string): boolean => dirs.has(d) : undefined
    for (const w of input.writes) for (const i of validateDocBody(w.path, w.body, { source: input.source, ...(hasDir ? { hasDir } : {}) })) add(w.path, 'M', i)

    // P: approval (only meaningful once nothing else is wrong)
    let approvalPaths: string[] | undefined
    if (found.length === 0) {
      const needs: (ApprovalNeed & { kind: string })[] = []
      for (const w of input.writes) { const a = needsApproval(w.path, { before: cur.get(w.path)?.body, after: w.body }); if (a.needed) needs.push({ path: w.path, bodyHash: sha256hex(w.body), kind: a.kind ?? 'change' }) }
      for (const d of input.deletes) { const a = needsApproval(d.path, { before: cur.get(d.path)?.body, after: '' }); if (a.needed) needs.push({ path: d.path, bodyHash: DELETED_HASH, kind: a.kind ?? 'change' }) }
      if (needs.length > 0 && !(deps.approvals?.take(input.approvalToken, input.session, needs) ?? false)) {
        approvalPaths = needs.map((n) => n.path)
        for (const n of needs) add(n.path, 'P', { code: 'E_APPROVAL_REQUIRED', line: 1, params: { path: n.path, kind: n.kind },
          expected: 'the user confirmed this change and an approvalToken for it is attached', fix: 'show the change to the user, obtain an approval token (POST /api/v1/docs/approvals) and commit again with approvalToken' })
      }
    }

    if (found.length > 0) return fail(found, approvalPaths)

    // ── write ──────────────────────────────────────────────────────────────────────────────────────────────
    const csId = newId('cs')
    await c.query('INSERT INTO changesets (id, session, description, created_at) VALUES ($1,$2,$3,$4)', [csId, input.session, input.description, now])
    const revisions: { path: string; revision: number }[] = []
    for (const w of input.writes) {
      const before = cur.get(w.path)
      const prev = before?.revision ?? lastRev.get(w.path) ?? 0
      const rev = prev + 1
      const hash = sha256hex(w.body)
      await c.query(
        `INSERT INTO documents (path, session, lang, revision, body, body_hash, fts_tokens, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
         ON CONFLICT (path) DO UPDATE SET session = EXCLUDED.session, lang = EXCLUDED.lang, revision = EXCLUDED.revision, body = EXCLUDED.body, body_hash = EXCLUDED.body_hash, fts_tokens = EXCLUDED.fts_tokens, updated_at = EXCLUDED.updated_at`,
        [w.path, input.session, input.lang, rev, w.body, hash, deps.tokenize?.(w.body) ?? '', now])
      await c.query(
        `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [w.path, input.session, input.lang, rev, w.body, hash, prev === 0 ? null : prev, before ? 'update' : 'create', csId, now])
      await c.query('INSERT INTO changeset_docs (changeset_id, path, prev_body, next_body) VALUES ($1,$2,$3,$4)', [csId, w.path, before?.body ?? null, w.body])
      revisions.push({ path: w.path, revision: rev })
    }
    for (const d of input.deletes) {
      const before = cur.get(d.path)!
      const rev = before.revision + 1
      await c.query('DELETE FROM documents WHERE path = $1', [d.path])
      await c.query(
        `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at) VALUES ($1,$2,$3,$4,'',$5,$6,'delete',$7,$8)`,
        [d.path, input.session, before.lang, rev, sha256hex(''), before.revision, csId, now])
      await c.query('INSERT INTO changeset_docs (changeset_id, path, prev_body, next_body) VALUES ($1,$2,$3,NULL)', [csId, d.path, before.body])
      revisions.push({ path: d.path, revision: rev })
    }
    return { ok: true, changeset_id: csId, revisions }
  })

  if (out.ok) emitAll(deps, input.session, out.changeset_id, out.revisions)
  return out
}

export function emitAll(deps: Pick<DocDeps, 'emit' | 'log'>, session: string, changesetId: string, revisions: { path: string; revision: number }[]): void {
  if (!deps.emit) return
  for (const r of revisions) {
    try { deps.emit({ kind: 'doc_written', session, payload: { path: r.path, revision: r.revision, changeset_id: changesetId } }) }
    catch (err) { deps.log?.warn({ err: (err as Error).message }, 'doc_written sink failed') }
  }
}

const STAGE_ORDER: Stage[] = ['B', 'G', 'C', 'X', 'M', 'P']
function fail(found: Found[], approvalPaths: string[] | undefined): CommitFail {
  const sorted = [...found].sort((a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage) || a.issue.line - b.issue.line)
  const byPath = new Map<string, CommitIssue[]>()
  for (const f of sorted) byPath.set(f.path, [...(byPath.get(f.path) ?? []), f.issue])
  const has = (code: string): boolean => found.some((f) => f.issue.code === code)
  let code: CommitFailCode
  if (has('E_STALE_BASE')) code = 'E_CONFLICT'
  else if (has('E_DOC_NOT_FOUND')) code = 'E_DOC_NOT_FOUND'
  else {
    const s = sorted[0]!.stage
    code = s === 'G' ? 'E_GUIDE_UNREAD' : s === 'C' ? 'E_CORE_LOCKED' : s === 'P' ? 'E_APPROVAL_REQUIRED' : 'E_DOC_INVALID'
  }
  return { ok: false, code, issues: [...byPath].map(([path, issues]) => ({ path, issues })), ...(approvalPaths ? { approvalPaths } : {}) }
}
