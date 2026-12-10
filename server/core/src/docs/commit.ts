/**
 * The single document write path. Own work. Chain per custom-modules.md §4 (all-or-nothing):
 *   B base revision -> G guide chain read (agents) -> C core policy (agents) -> X `_module.md` field rules -> M Markdown + per-type validation -> P approval.
 * Identical-body writes are skipped (reported in `unchanged`, no revision / changeset / event; only the base_revision check still applies).
 * Everything runs in ONE transaction under per-path advisory locks (sorted, so no deadlocks): a loser of a race re-reads the winner's revision and fails its
 * base_revision check. On success: documents + document_revisions + changesets + changeset_docs are written together; the FTS tsvector is refreshed by the
 * `documents_fts_trg` trigger. The doc_written events go out only after COMMIT, through the injected (awaited) sink (docs/ does not import hub/).
 */
import { ProtocolError, issuesOf, type JsonValue } from '@anywhereai/protocol'
import { requiredGuides, needsApproval, guideIssue, shardWarningOf, docQualityWarningsOf, isGuidePath, parseTodos, scanLines, splitTail, NAV_PATH, isHtmlDocPath, stripHtmlToText, type GuideReceipt } from '@anywhereai/docs'
import { z } from 'zod'
import type { Db, Tx } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { newId, sha256hex } from '../util/ids.ts'
import { guideBodies, receiptsOf } from './guides.ts'
import { DELETED_HASH, type ApprovalNeed, type ApprovalVerifier } from './approvals.ts'
import { agentLockOf, checkWriterPathPolicy, coreRootOf, isSealedPath, shardIssueOf, type DocWriter } from './paths.ts'
import { validateDocBody } from './validate.ts'
import { checkAgainstModule, fmValue, isModulePath, loadModules, parseModule, uniqueClashes, type ModuleDef } from './module.ts'
import { CommitInputSchema, DeleteSchema, Lang, SessionStr, WriteSchema, type AgentAccess, type CommitFail, type CommitFailCode, type CommitInput, type CommitIssue, type CommitResult, type CommitWarning, type DocEventSink, type DocWrittenEvent, type PathWarnings } from './types.ts'

export interface DocDeps {
  db: Db
  log?: Log | undefined
  /** called after COMMIT, once per changed path, awaited in order; exceptions are swallowed (the write is already durable) */
  emit?: DocEventSink | undefined
  /** without a verifier every approval-needing write fails with E_APPROVAL_REQUIRED (secure default) */
  approvals?: ApprovalVerifier | undefined
  /** Chinese word segmentation hook (see docs/tokenize.ts): returns space-separated tokens stored in documents.fts_tokens */
  tokenize?: ((text: string) => string) | undefined
  now?: (() => number) | undefined
}

export const DOC_LOCK_NS = 727_002
export const SYSTEM_SESSION = 'system'
const mirrors=new WeakMap<Db,(paths:string[])=>Promise<void>>()
export function registerDocMirror(db:Db,mirror:(paths:string[])=>Promise<void>):()=>void{mirrors.set(db,mirror);return()=>{if(mirrors.get(db)===mirror)mirrors.delete(db)}}
const changeListeners=new WeakMap<Db,Set<(paths:string[])=>void>>()
export function onDocCommitted(db:Db,fn:(paths:string[])=>void):()=>void{
  let set=changeListeners.get(db)
  if(!set){set=new Set();changeListeners.set(db,set)}
  set.add(fn)
  return()=>{const cur=changeListeners.get(db);cur?.delete(fn);if(cur&&cur.size===0)changeListeners.delete(db)}
}
const accessRevokeListeners=new WeakMap<Db,Set<(paths:string[])=>void>>()
export function onAgentAccessRevoked(db:Db,fn:(paths:string[])=>void):()=>void{
  let set=accessRevokeListeners.get(db)
  if(!set){set=new Set();accessRevokeListeners.set(db,set)}
  set.add(fn)
  return()=>{const cur=accessRevokeListeners.get(db);cur?.delete(fn);if(cur&&cur.size===0)accessRevokeListeners.delete(db)}
}
export async function notifyDocAccessChanged(db:Db,paths:string[],revokedForAgents:boolean):Promise<void>{
  if(paths.length===0)return
  if(revokedForAgents){
    const revokers=accessRevokeListeners.get(db)
    if(revokers)for(const fn of [...revokers]){try{fn(paths)}catch{/* isolate listener */}}
  }
  const listeners=changeListeners.get(db)
  if(listeners)for(const fn of [...listeners]){try{fn(paths)}catch{/* isolate listener */}}
  try{await mirrors.get(db)?.(paths)}catch{/* mirror logs recovery */}
}

type Stage = 'B' | 'G' | 'C' | 'X' | 'M' | 'P'
interface Found { path: string; stage: Stage; issue: CommitIssue }
interface Cur { revision: number; body: string; lang: 'zh' | 'en'; agent_access: AgentAccess }

/** Take the per-path advisory locks (sorted: deadlock free). Shared by commit and revert. */
export async function lockPaths(c: Tx, paths: string[]): Promise<void> {
  // Acquire before any path lock: the library cursor must follow commit order,
  // and mixed multi-document transactions must share one lock order.
  await c.query('SELECT pg_advisory_xact_lock(727003)')
  const sorted = [...new Set(paths)].sort()
  if (sorted.length === 1) {
    await c.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [DOC_LOCK_NS, sorted[0]])
  } else if (sorted.length > 1) {
    await c.query(
      'SELECT pg_advisory_xact_lock($1::int, hashtext(s.p)) FROM (SELECT p FROM unnest($2::text[]) WITH ORDINALITY AS u(p, ord) ORDER BY ord) s',
      [DOC_LOCK_NS, sorted],
    )
  }
}

export async function currentOf(c: Tx, paths: string[]): Promise<{ cur: Map<string, Cur>; lastRev: Map<string, number> }> {
  const cur = new Map<string, Cur>()
  const lastRev = new Map<string, number>()
  if (paths.length === 0) return { cur, lastRev }
  const d = await c.query<{ path: string; revision: number; body: string; lang: 'zh' | 'en'; agent_access: AgentAccess }>('SELECT path, revision, body, lang, agent_access FROM documents WHERE path = ANY($1::text[])', [paths])
  for (const r of d.rows) cur.set(r.path, { revision: r.revision, body: r.body, lang: r.lang, agent_access: r.agent_access })
  const m = await c.query<{ path: string; rev: number }>('SELECT path, max(revision)::bigint AS rev FROM document_revisions WHERE path = ANY($1::text[]) GROUP BY path', [paths])
  for (const r of m.rows) lastRev.set(r.path, r.rev)
  return { cur, lastRev }
}

/**
 * Undo data for a changeset (migration 0073): instead of copying the before/after text, reference the revisions that
 * hold it. The "after" revision was inserted just before with this changeset's text. The "before" text is referenced
 * only when the revision row really holds it (hash match); otherwise it is stored as text, exactly as before 0073.
 */
async function insertChangesetRefs(c: Tx, csId: string, rows: { path: string; prevBody: string | null; prevRev: number | null; nextRev: number | null; prevAccess?: AgentAccess | null }[]): Promise<void> {
  if (rows.length === 0) return
  await c.query(
    `INSERT INTO changeset_docs (changeset_id, path, prev_body, next_body, prev_rev, next_rev, packed, prev_agent_access)
     SELECT $1, t.path, CASE WHEN pr.revision IS NULL THEN t.prev_body END, NULL, pr.revision, t.next_rev, true, t.prev_access
       FROM unnest($2::text[], $3::text[], $4::bigint[], $5::text[], $6::bigint[], $7::text[]) AS t(path, prev_body, prev_rev, prev_hash, next_rev, prev_access)
       LEFT JOIN document_revisions pr
              ON t.prev_body IS NOT NULL AND pr.path = t.path AND pr.revision = t.prev_rev AND pr.body_hash = t.prev_hash`,
    [
      csId,
      rows.map((r) => r.path),
      rows.map((r) => r.prevBody),
      rows.map((r) => r.prevRev),
      rows.map((r) => (r.prevBody === null ? null : sha256hex(r.prevBody))),
      rows.map((r) => r.nextRev),
      rows.map((r) => r.prevAccess ?? null),
    ],
  )
}

export const MAX_LARGE_BATCH = 5_000

const LargeCommitInputSchema = z.object({
  session: SessionStr,
  sessionId: SessionStr.optional(),
  lang: Lang,
  source: z.enum(['human', 'agent', 'sync']).default('agent'),
  writes: z.array(WriteSchema).max(MAX_LARGE_BATCH).default([]),
  deletes: z.array(DeleteSchema).max(MAX_LARGE_BATCH).default([]),
  description: z.string().max(500).default(''),
  approvalToken: z.string().min(8).max(200).optional(),
  docScope: z.array(z.string().min(1).max(200)).max(100).default([]),
}).superRefine((v, ctx) => {
  if (v.writes.length + v.deletes.length === 0) ctx.addIssue({ code: 'custom', message: 'a commit needs at least one write or delete' })
  const seen = new Set<string>()
  for (const p of [...v.writes.map((w) => w.path), ...v.deletes.map((d) => d.path)]) {
    if (seen.has(p)) ctx.addIssue({ code: 'custom', message: `path appears more than once: ${p}` })
    seen.add(p)
  }
})

export interface CommitInternalOpts {
  allowLargeBatch?: boolean
  agentAccessByPath?: ReadonlyMap<string, AgentAccess>
  /** Verified writer identity for per-bot document scope and org-file protection. Defaults to human/system/device_agent based on source+session. */
  writer?: DocWriter | undefined
}

export async function commit(raw: CommitInput, deps: DocDeps, internalOpts?: CommitInternalOpts): Promise<CommitResult> {
  const schema = internalOpts?.allowLargeBatch ? LargeCommitInputSchema : CommitInputSchema
  const parsed = schema.safeParse(raw)
  if (!parsed.success) throw new ProtocolError('E_VALIDATION', 'invalid commit', { issues: issuesOf(parsed.error) as unknown as JsonValue })
  const input = parsed.data
  const now = (deps.now ?? Date.now)()
  const sid = input.sessionId ?? input.session
  const touched = [...input.writes.map((w) => w.path), ...input.deletes.map((d) => d.path)]

  let written: { path: string; revision: number; change: 'create' | 'update' | 'delete' | 'revert' }[] = []
  const out = await deps.db.tx(async (c): Promise<CommitResult> => {
    await lockPaths(c, touched)
    const { cur, lastRev } = await currentOf(c, touched)
    const found: Found[] = []
    const add = (path: string, stage: Stage, issue: CommitIssue): void => { found.push({ path, stage, issue }) }
    const warningsByPath = new Map<string, CommitWarning[]>()
    const addWarn = (path: string, w: CommitWarning): void => { warningsByPath.set(path, [...(warningsByPath.get(path) ?? []), w]) }

    const untrustedAgent = input.source === 'agent' && input.session !== SYSTEM_SESSION   // the system session is the trusted internal writer, not an LLM
    const effectiveWriter: DocWriter = internalOpts?.writer ?? (untrustedAgent ? { role: 'device_agent' } : input.session === SYSTEM_SESSION ? { role: 'system' } : { role: 'human' })

    // Pre-B Authorization Gate for untrusted agents: run path locks, org-file protection, per-bot write scope,
    // sealed/agent_access checks, and delete prohibition BEFORE Stage B (`base_revision`) and BEFORE `unchanged`
    // short-circuit so restricted or hidden documents NEVER leak `current_revision` or exact content!
    if (untrustedAgent) {
      const authFound: Found[] = []
      const addAuth = (path: string, issue: CommitIssue): void => { authFound.push({ path, stage: 'C', issue }) }
      for (const w of input.writes) {
        const p = w.path
        const lock = agentLockOf(p)
        if (lock !== undefined) {
          addAuth(p, { code: 'E_CORE_LOCKED', line: 1, params: { path: p, root: coreRootOf(p) ?? '', lock },
            expected: lock === 'system' ? 'system/ documents are changed only by the user or the system session (home and nav also need an approval token)' : 'AGENTS.md guides of core directories are changed only by the user or the system session',
            fix: 'ask the user to make this change (or use /customize-docs); write your content into a normal document instead' })
          continue
        }
        if (isSealedPath(p)) {
          addAuth(p, { code: 'E_AGENT_ACCESS', line: 1, params: { path: p, access: 'none' },
            expected: 'this document is open to agent writes', fix: 'ask the user to set “Agent 权限” to 开放 in the document sidebar' })
          continue
        }
        const scopeIssue = checkWriterPathPolicy(p, effectiveWriter)
        if (scopeIssue) {
          addAuth(p, { code: scopeIssue.code, line: 1, params: { path: p, role: effectiveWriter.role, ...(scopeIssue.lock ? { lock: scopeIssue.lock } : {}) },
            expected: scopeIssue.expected, fix: scopeIssue.fix })
          continue
        }
        const curAccess = cur.get(p)?.agent_access
        if (curAccess !== undefined && curAccess !== 'open') {
          addAuth(p, { code: 'E_AGENT_ACCESS', line: 1, params: { path: p, access: curAccess === 'none' ? 'restricted' : curAccess },
            expected: 'this document is open to agent writes', fix: 'ask the user to set “Agent 权限” to 开放 in the document sidebar' })
        }
      }
      for (const d of input.deletes) {
        const p = d.path
        if (isSealedPath(p) || cur.get(p)?.agent_access === 'none') {
          addAuth(p, { code: 'E_AGENT_ACCESS', line: 1, params: { path: p, access: 'restricted' },
            expected: 'this document is open to agent writes', fix: 'ask the user to manage this document directly' })
        } else {
          addAuth(p, { code: 'E_AGENT_DELETE', line: 1, params: { path: p }, expected: 'agents do not delete documents', fix: 'ask the user to delete it, or edit the content instead' })
        }
      }
      if (authFound.length > 0) return fail(authFound, undefined)
    }

    // identical bodies are skipped (no G / C / X / M / P: nothing changes); the base_revision check B still applies
    const unchanged = input.writes.filter((w) => cur.get(w.path)?.body === w.body).map((w) => w.path)
    const unchangedSet = new Set(unchanged)
    const changed = input.writes.filter((w) => !unchangedSet.has(w.path))

    // B: base revision (0 = "must not exist") and delete targets
    for (const x of [...input.writes, ...input.deletes]) {                        // identical-body writes too: a wrong base is still a conflict
      if (x.base_revision === undefined) continue
      const have = cur.get(x.path)?.revision ?? 0
      if (have !== x.base_revision) add(x.path, 'B', { code: 'E_STALE_BASE', line: 1, params: { path: x.path, base_revision: x.base_revision, current_revision: have },
        expected: `"${x.path}" is at revision ${String(x.base_revision)}`, fix: `the document is now at revision ${String(have)}: re-read the current Markdown file, re-apply your change on that revision and commit again` })
    }
    for (const d of input.deletes) if (!cur.has(d.path)) add(d.path, 'B', { code: 'E_DOC_NOT_FOUND', line: 1, params: { path: d.path }, expected: 'an existing document', fix: 'drop this path from deletes' })

    const effective = [...changed.map((w) => w.path), ...input.deletes.map((d) => d.path)]      // an identical-body write is a no-op: nothing to guard

    // G: guide chain (agents only)
    if (untrustedAgent) {
      const chain = [...new Set(effective.flatMap((p) => requiredGuides(p)))]
      const bodies = await guideBodies(c, chain, { excludeSealed: true })
      const receipts: GuideReceipt[] = await receiptsOf(c, sid, chain)
      for (const p of effective) {
        const gi = guideIssue(p, 'agent', receipts, (g) => bodies.get(g))
        if (gi) add(p, 'G', gi)
      }
    }

    // C: core policy content checks for agents (structure locks & scopes were already enforced before Stage B).
    //    no `type` change of an existing core doc; journal paths must be sharded; agents cannot mark todos done directly.
    if (untrustedAgent) {
      for (const w of changed) {
        const p = w.path
        if (coreRootOf(p) !== undefined && !isHtmlDocPath(p)) {
          const before = cur.get(p)
          const was = before ? fmValue(before.body, 'type') : undefined
          const now = fmValue(w.body, 'type')
          if (was !== undefined && was !== now) add(p, 'C', { code: 'E_CORE_LOCKED', line: 1, params: { path: p, reason: 'type_change', from: was, to: now ?? '' },
            expected: `the type of "${p}" stays "${was}" (core document types are locked)`, fix: `keep \`type: ${was}\` in the frontmatter and change only the content` })
        }
        if (!isHtmlDocPath(p)) {
          const sh = shardIssueOf(p)
          if (sh) add(p, 'C', { code: 'E_SHARD_PATH', line: 1, params: { path: p, expected: sh.expected, kind: sh.kind, legacy: sh.legacy ? 1 : 0 },
            expected: sh.legacy ? `new journal documents use the sharded path "${sh.expected}" (the flat path is read-only legacy)` : `journal paths follow the date: ${sh.expected}`,
            fix: `write the document at "${sh.expected}"` })
          else if (p.startsWith('calendar/')) {
            const sw = shardWarningOf(p, w.body)
            if (sw) addWarn(p, sw)
          }
          for (const ti of findAgentTodoDoneIssues(p, cur.get(p)?.body, w.body)) add(p, 'C', ti)
        }
      }
    } else {
      for (const w of input.writes) {
        if (!isHtmlDocPath(w.path) && (w.path.startsWith('journal/') || w.path.startsWith('calendar/'))) {
          const sw = shardWarningOf(w.path, w.body)
          if (sw) addWarn(w.path, sw)
        }
      }
    }

    // X: `_module.md` field declarations. Validating tier only (hint tier is informational). Human + agent writes; `sync` writes only warn (spec §3.7) so they are not checked for blocking errors, though shard: warnings still apply.
    const allDocsForMods = input.writes.filter((w) => !isModulePath(w.path) && !w.path.endsWith('/AGENTS.md') && w.path !== 'AGENTS.md' && !isHtmlDocPath(w.path))
    const pendingForMods = { writes: new Map(changed.map((w) => [w.path, w.body])), deletes: new Set(input.deletes.map((d) => d.path)) }
    const mods = allDocsForMods.length > 0 ? await loadModules(c, allDocsForMods.map((w) => w.path), pendingForMods) : new Map<string, ModuleDef | undefined>()
    for (const w of allDocsForMods) {
      const m = mods.get(w.path)
      if (m && (m.shard === 'YYYY' || m.shard === 'YYYY/MM') && !(warningsByPath.get(w.path)?.some((x) => x.code === 'W_SHARD_PATH'))) {
        const sw = shardWarningOf(w.path, w.body, { shard: m.shard, moduleDir: m.dir })
        if (sw) addWarn(w.path, sw)
      }
    }
    if (input.source !== 'sync') {
      for (const w of changed) if (isModulePath(w.path)) {
        const pm = parseModule(w.path, w.body)
        for (const e of pm.errors) add(w.path, 'X', e)
        if (coreRootOf(w.path) !== undefined && pm.def?.tier === 'validating') add(w.path, 'X', { code: 'E_MODULE_CORE_LOCKED', line: 1, params: { path: w.path },
          expected: 'a _module.md in a core directory only adds optional (hint-tier) fields', fix: 'remove `!`, values, min, max, int, unique and `## rules` from this file' })
      }
      const docs = changed.filter((w) => !isModulePath(w.path) && !w.path.endsWith('/AGENTS.md') && w.path !== 'AGENTS.md' && !isHtmlDocPath(w.path))
      const used = new Map<string, ModuleDef>()
      for (const w of docs) { const m = mods.get(w.path); if (m && m.tier === 'validating') used.set(m.path, m) }
      const clashes = new Map<string, Map<string, string>>()      // `${module}\0${field}` -> value -> existing path (outside this commit)
      for (const m of used.values()) for (const f of m.fields) if (f.unique) {
        const vals = docs.filter((w) => mods.get(w.path)?.path === m.path).map((w) => fmValue(w.body, f.key)).filter((v): v is string => v !== undefined && v !== '')
        clashes.set(`${m.path}\u0000${f.key}`, await uniqueClashes(c, m, f.key, vals, touched, { excludeSealed: untrustedAgent }))
      }
      for (const w of docs) {
        const m = mods.get(w.path)
        if (!m) continue
        const clash = (key: string, value: string): string | undefined => {
          for (const o of docs) if (o.path !== w.path && mods.get(o.path)?.path === m.path && (fmValue(o.body, key) ?? '') === value) return o.path
          return clashes.get(`${m.path}\u0000${key}`)?.get(value)
        }
        for (const i of checkAgainstModule(m, w.path, w.body, clash)) add(w.path, 'X', i)
      }
    }

    // M: Markdown parse + per-type validation
    let dirs: Set<string> | undefined
    if (changed.some((w) => w.path === NAV_PATH)) {
      dirs = new Set((await c.query<{ d: string }>(`SELECT DISTINCT split_part(path, '/', 1) AS d FROM documents WHERE position('/' in path) > 0`)).rows.map((r) => r.d))
      for (const w of changed) if (w.path.includes('/')) dirs.add(w.path.split('/')[0] ?? '')
    }
    const hasDir = dirs ? (d: string): boolean => dirs.has(d) : undefined
    for (const w of changed) for (const i of validateDocBody(w.path, w.body, { source: input.source, ...(hasDir ? { hasDir } : {}) })) add(w.path, 'M', i)
    // Non-blocking E2 mechanical quality warnings (`W_MISSING_SUMMARY`, `W_DOC_TOO_LONG`, `W_RAW_INTERNAL_REF`).
    // Never added to blocking `found`. Short/blank human drafts skip `W_MISSING_SUMMARY` to avoid noisy first-save warnings.
    for (const w of changed) {
      if (isHtmlDocPath(w.path) || isGuidePath(w.path) || isModulePath(w.path)) continue
      const qualityWarns = docQualityWarningsOf(w.path, w.body, { source: input.source })
      if (qualityWarns.length === 0) continue
      const skipShortHumanSummary = input.source !== 'agent' && substantiveBodyChars(w.body) < 120
      for (const warn of qualityWarns) {
        if (skipShortHumanSummary && warn.code === 'W_MISSING_SUMMARY') continue
        addWarn(w.path, warn)
      }
    }

    // P: approval (only meaningful once nothing else is wrong)
    let approvalPaths: string[] | undefined
    if (found.length === 0) {
      const needs: (ApprovalNeed & { kind: string })[] = []
      for (const w of changed) { const a = needsApproval(w.path, { before: cur.get(w.path)?.body, after: w.body }); if (a.needed) needs.push({ path: w.path, bodyHash: sha256hex(w.body), kind: a.kind ?? 'change' }) }
      for (const d of input.deletes) { const a = needsApproval(d.path, { before: cur.get(d.path)?.body, after: '' }); if (a.needed) needs.push({ path: d.path, bodyHash: DELETED_HASH, kind: a.kind ?? 'change' }) }
      if (needs.length > 0 && !(deps.approvals?.take(input.approvalToken, input.session, needs) ?? false)) {
        approvalPaths = needs.map((n) => n.path)
        for (const n of needs) add(n.path, 'P', { code: 'E_APPROVAL_REQUIRED', line: 1, params: { path: n.path, kind: n.kind },
          expected: 'the user confirmed this change and an approvalToken for it is attached', fix: 'show the change to the user, obtain an approval token (POST /api/v1/docs/approvals) and commit again with approvalToken' })
      }
    }

    const warnings: PathWarnings[] = [...warningsByPath].map(([path, warnings]) => ({ path, warnings }))
    if (found.length > 0) return fail(found, approvalPaths)
    if (changed.length === 0 && input.deletes.length === 0) return { ok: true, unchanged, revisions: [], ...(warnings.length > 0 ? { warnings } : {}) }

    // ── write ──────────────────────────────────────────────────────────────────────────────────────────────
    const csId = newId('cs')
    await c.query('INSERT INTO changesets (id, session, description, source, created_at) VALUES ($1,$2,$3,$4,$5)', [csId, input.session, input.description, input.source, now])
    const revisions: { path: string; revision: number; change: 'create' | 'update' | 'delete' }[] = []
    const SQL_CHUNK = 250
    if (changed.length === 1) {
      const w = changed[0]!
      const before = cur.get(w.path)
      const prev = before?.revision ?? lastRev.get(w.path) ?? 0
      const rev = prev + 1
      const hash = sha256hex(w.body)
      const ftsText = isHtmlDocPath(w.path) ? stripHtmlToText(w.body) : w.body
      const tokenized = deps.tokenize?.(ftsText) ?? (isHtmlDocPath(w.path) ? ftsText.slice(0, 65_536) : '')
      const explicitAccess = internalOpts?.agentAccessByPath?.get(w.path) ?? (isSealedPath(w.path) ? 'none' : undefined)
      const effectiveAccess: AgentAccess = explicitAccess ?? before?.agent_access ?? 'open'
      if (explicitAccess !== undefined) {
        await c.query(
          `INSERT INTO documents (path, session, lang, revision, body, body_hash, fts_tokens, created_at, updated_at, agent_access) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9)
           ON CONFLICT (path) DO UPDATE SET session = EXCLUDED.session, lang = EXCLUDED.lang, revision = EXCLUDED.revision, body = EXCLUDED.body, body_hash = EXCLUDED.body_hash, fts_tokens = EXCLUDED.fts_tokens, updated_at = EXCLUDED.updated_at, agent_access = EXCLUDED.agent_access`,
          [w.path, input.session, input.lang, rev, w.body, hash, tokenized, now, explicitAccess])
      } else {
        await c.query(
          `INSERT INTO documents (path, session, lang, revision, body, body_hash, fts_tokens, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
           ON CONFLICT (path) DO UPDATE SET session = EXCLUDED.session, lang = EXCLUDED.lang, revision = EXCLUDED.revision, body = EXCLUDED.body, body_hash = EXCLUDED.body_hash, fts_tokens = EXCLUDED.fts_tokens, updated_at = EXCLUDED.updated_at`,
          [w.path, input.session, input.lang, rev, w.body, hash, tokenized, now])
      }
      await c.query(
        `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at, agent_access) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [w.path, input.session, input.lang, rev, w.body, hash, prev === 0 ? null : prev, before ? 'update' : 'create', csId, now, effectiveAccess])
      await insertChangesetRefs(c, csId, [{ path: w.path, prevBody: before?.body ?? null, prevRev: before?.revision ?? null, nextRev: rev, prevAccess: before?.agent_access ?? null }])
      revisions.push({ path: w.path, revision: rev, change: before ? 'update' : 'create' })
    } else if (changed.length > 1) {
      interface PreparedWrite {
        path: string
        rev: number
        prev: number | null
        body: string
        prevBody: string | null
        prevAccess: AgentAccess | null
        hash: string
        tokenized: string
        change: 'create' | 'update'
        explicitAccess: AgentAccess | undefined
        effectiveAccess: AgentAccess
      }
      const prepared: PreparedWrite[] = changed.map((w) => {
        const before = cur.get(w.path)
        const prev = before?.revision ?? lastRev.get(w.path) ?? 0
        const rev = prev + 1
        const hash = sha256hex(w.body)
        const ftsText = isHtmlDocPath(w.path) ? stripHtmlToText(w.body) : w.body
        const tokenized = deps.tokenize?.(ftsText) ?? (isHtmlDocPath(w.path) ? ftsText.slice(0, 65_536) : '')
        const change: 'create' | 'update' = before ? 'update' : 'create'
        const explicitAccess = internalOpts?.agentAccessByPath?.get(w.path) ?? (isSealedPath(w.path) ? 'none' : undefined)
        const effectiveAccess: AgentAccess = explicitAccess ?? before?.agent_access ?? 'open'
        revisions.push({ path: w.path, revision: rev, change })
        return {
          path: w.path,
          rev,
          prev: prev === 0 ? null : prev,
          body: w.body,
          prevBody: before?.body ?? null,
          prevAccess: before?.agent_access ?? null,
          hash,
          tokenized,
          change,
          explicitAccess,
          effectiveAccess,
        }
      })
      for (let off = 0; off < prepared.length; off += SQL_CHUNK) {
        const slice = prepared.slice(off, off + SQL_CHUNK)
        const withAccess = slice.filter((r) => r.explicitAccess !== undefined)
        const withoutAccess = slice.filter((r) => r.explicitAccess === undefined)
        if (withoutAccess.length > 0) {
          await c.query(
            `INSERT INTO documents (path, session, lang, revision, body, body_hash, fts_tokens, created_at, updated_at)
             SELECT t.path, $1, $2, t.rev, t.body, t.hash, t.tok, $3, $3
               FROM unnest($4::text[], $5::bigint[], $6::text[], $7::text[], $8::text[]) AS t(path, rev, body, hash, tok)
             ON CONFLICT (path) DO UPDATE SET session = EXCLUDED.session, lang = EXCLUDED.lang, revision = EXCLUDED.revision, body = EXCLUDED.body, body_hash = EXCLUDED.body_hash, fts_tokens = EXCLUDED.fts_tokens, updated_at = EXCLUDED.updated_at`,
            [
              input.session,
              input.lang,
              now,
              withoutAccess.map((r) => r.path),
              withoutAccess.map((r) => r.rev),
              withoutAccess.map((r) => r.body),
              withoutAccess.map((r) => r.hash),
              withoutAccess.map((r) => r.tokenized),
            ],
          )
        }
        if (withAccess.length > 0) {
          await c.query(
            `INSERT INTO documents (path, session, lang, revision, body, body_hash, fts_tokens, created_at, updated_at, agent_access)
             SELECT t.path, $1, $2, t.rev, t.body, t.hash, t.tok, $3, $3, t.access
               FROM unnest($4::text[], $5::bigint[], $6::text[], $7::text[], $8::text[], $9::text[]) AS t(path, rev, body, hash, tok, access)
             ON CONFLICT (path) DO UPDATE SET session = EXCLUDED.session, lang = EXCLUDED.lang, revision = EXCLUDED.revision, body = EXCLUDED.body, body_hash = EXCLUDED.body_hash, fts_tokens = EXCLUDED.fts_tokens, updated_at = EXCLUDED.updated_at, agent_access = EXCLUDED.agent_access`,
            [
              input.session,
              input.lang,
              now,
              withAccess.map((r) => r.path),
              withAccess.map((r) => r.rev),
              withAccess.map((r) => r.body),
              withAccess.map((r) => r.hash),
              withAccess.map((r) => r.tokenized),
              withAccess.map((r) => r.explicitAccess!),
            ],
          )
        }
        await c.query(
          `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at, agent_access)
           SELECT t.path, $1, $2, t.rev, t.body, t.hash, t.prev_rev, t.change_type, $3, $4, t.access
             FROM unnest($5::text[], $6::bigint[], $7::text[], $8::text[], $9::bigint[], $10::text[], $11::text[]) AS t(path, rev, body, hash, prev_rev, change_type, access)`,
          [
            input.session,
            input.lang,
            csId,
            now,
            slice.map((r) => r.path),
            slice.map((r) => r.rev),
            slice.map((r) => r.body),
            slice.map((r) => r.hash),
            slice.map((r) => r.prev),
            slice.map((r) => r.change),
            slice.map((r) => r.effectiveAccess),
          ],
        )
        await insertChangesetRefs(c, csId, slice.map((r) => ({ path: r.path, prevBody: r.prevBody, prevRev: r.prevBody === null ? null : r.prev, nextRev: r.rev, prevAccess: r.prevAccess })))
      }
    }
    const privateDeletedPaths: string[] = []
    if (input.deletes.length === 1) {
      const d = input.deletes[0]!
      const before = cur.get(d.path)!
      const rev = before.revision + 1
      const delAccess: AgentAccess = isSealedPath(d.path) || before.agent_access === 'none' ? 'none' : before.agent_access
      if (delAccess === 'none') privateDeletedPaths.push(d.path)
      await c.query('DELETE FROM documents WHERE path = $1', [d.path])
      await c.query(
        `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at, agent_access) VALUES ($1,$2,$3,$4,'',$5,$6,'delete',$7,$8,$9)`,
        [d.path, input.session, before.lang, rev, sha256hex(''), before.revision, csId, now, delAccess])
      await insertChangesetRefs(c, csId, [{ path: d.path, prevBody: before.body, prevRev: before.revision, nextRev: null, prevAccess: before.agent_access }])
      revisions.push({ path: d.path, revision: rev, change: 'delete' })
    } else if (input.deletes.length > 1) {
      const emptyHash = sha256hex('')
      const preparedDel = input.deletes.map((d) => {
        const before = cur.get(d.path)!
        const rev = before.revision + 1
        const delAccess: AgentAccess = isSealedPath(d.path) || before.agent_access === 'none' ? 'none' : before.agent_access
        if (delAccess === 'none') privateDeletedPaths.push(d.path)
        revisions.push({ path: d.path, revision: rev, change: 'delete' })
        return { path: d.path, lang: before.lang, rev, prev: before.revision, prevBody: before.body, prevAccess: before.agent_access, delAccess }
      })
      for (let off = 0; off < preparedDel.length; off += SQL_CHUNK) {
        const slice = preparedDel.slice(off, off + SQL_CHUNK)
        await c.query('DELETE FROM documents WHERE path = ANY($1::text[])', [slice.map((r) => r.path)])
        await c.query(
          `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at, agent_access)
           SELECT t.path, $1, t.lang, t.rev, '', $2, t.prev_rev, 'delete', $3, $4, t.access
             FROM unnest($5::text[], $6::text[], $7::bigint[], $8::bigint[], $9::text[]) AS t(path, lang, rev, prev_rev, access)`,
          [
            input.session,
            emptyHash,
            csId,
            now,
            slice.map((r) => r.path),
            slice.map((r) => r.lang),
            slice.map((r) => r.rev),
            slice.map((r) => r.prev),
            slice.map((r) => r.delAccess),
          ],
        )
        await insertChangesetRefs(c, csId, slice.map((r) => ({ path: r.path, prevBody: r.prevBody, prevRev: r.prev, nextRev: null, prevAccess: r.prevAccess })))
      }
    }
    if (privateDeletedPaths.length > 0) {
      await c.query(`UPDATE document_revisions SET agent_access = 'none' WHERE path = ANY($1::text[])`, [privateDeletedPaths])
      await c.query(`UPDATE document_changes SET agent_access = 'none' WHERE path = ANY($1::text[])`, [privateDeletedPaths])
    }
    written = revisions
    return {
      ok: true,
      changeset_id: csId,
      revisions: revisions.map((r) => ({ path: r.path, revision: r.revision })),
      ...(unchanged.length > 0 ? { unchanged } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  })

  if (out.ok && out.changeset_id !== undefined) await emitAll(deps, input.session, sid, out.changeset_id, written)
  return out
}

/** Hand every changed path to the sink, in order, after COMMIT. A failing sink is logged and skipped: the document write is already durable. */
export async function emitAll(deps: Pick<DocDeps, 'db' | 'emit' | 'log'>, session: string, sessionId: string, changesetId: string, revisions: { path: string; revision: number; change: DocWrittenEvent['change'] }[]): Promise<void> {
  const changedPaths = revisions.map((r) => r.path)
  const listeners=changeListeners.get(deps.db)
  if(listeners)for(const fn of [...listeners]){try{fn(changedPaths)}catch{/* isolate stream listener */}}
  try { await mirrors.get(deps.db)?.(changedPaths) } catch { deps.log?.warn({code:'E_VAULT_MIRROR'},'document committed; Markdown mirror requires recovery') }
  if (!deps.emit) return
  for (const r of revisions) {
    try { await deps.emit({ kind: 'doc_written', session, sessionId, path: r.path, revision: r.revision, changesetId, change: r.change }) }
    catch (err) { deps.log?.warn({ err: (err as Error).message }, 'doc_written sink failed') }
  }
}

const TODO_LINE_RE = /^(\s*[-*+]\s+)\[( |x|X)\](\s+)(\S.*)$/

/** Agents cannot mark open todos as done (`- [x]` or `state=done`); only the user checks off completed todos. */
function findAgentTodoDoneIssues(path: string, beforeBody: string | undefined, afterBody: string): CommitIssue[] {
  const out: CommitIssue[] = []
  const openById = new Set<string>()
  const openByText = new Set<string>()
  const alreadyDoneById = new Set<string>()
  if (beforeBody !== undefined) {
    for (const t of parseTodos(path, beforeBody)) {
      if (!t.done) {
        openById.add(t.id)
        openByText.add(t.text)
      } else {
        alreadyDoneById.add(t.id)
      }
    }
  }
  const reportedLines = new Set<number>()
  if (openById.size > 0 || openByText.size > 0) {
    for (const t of parseTodos(path, afterBody)) {
      if (!t.done) continue
      if (openById.has(t.id) || openByText.has(t.text)) {
        const line = t.doc?.line ?? 1
        reportedLines.add(line)
        out.push({
          code: 'E_AGENT_TODO_DONE',
          line,
          params: { path, todoId: t.id },
          expected: 'agents cannot mark open todos as done directly; the only legitimate way for an agent to complete a todo is to submit an acceptance card via review_request(todo=...) and get user approval',
          fix: `keep \`- [ ]\` (optionally with \`state=review\`) and call \`review_request(todo="${t.id}", title=..., context=..., criteria=..., result=...)\`; once the user accepts in Inbox, the platform automatically marks the todo done`,
        })
      }
    }
  }
  for (const l of scanLines(afterBody)) {
    if (l.inFence || l.inFront) continue
    const m = TODO_LINE_RE.exec(l.raw)
    if (!m) continue
    const ln = l.i + 1
    if (reportedLines.has(ln)) continue
    const { comment } = splitTail(m[4]!, 'todo')
    const tid = comment?.id ?? ''
    if (comment?.fields?.state === 'done' && (m[2] === ' ' || !beforeBody || openById.has(tid) || !alreadyDoneById.has(tid))) {
      out.push({
        code: 'E_AGENT_TODO_DONE',
        line: ln,
        params: { path, todoId: tid },
        expected: 'agents cannot set todo state=done directly; the only legitimate way to complete a todo is via review_request(todo=...) accepted by the user',
        fix: tid
          ? `keep \`- [ ]\` (or \`state=review\`) and call \`review_request(todo="${tid}", title=..., context=..., criteria=..., result=...)\` so the user's acceptance automatically marks it done`
          : 'keep `- [ ]` (or `state=review`) and call `review_request(todo="<todo_id>", ...)` so the user\'s acceptance automatically marks it done',
      })
    }
  }
  return out
}

/** Count substantive non-heading body characters outside frontmatter and HTML comments (used to avoid W_MISSING_SUMMARY noise on fresh/short human drafts). */
function substantiveBodyChars(body: string): number {
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  let start = 0
  if (lines[0]?.trim() === '---') {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i]?.trim() === '---') {
        start = i + 1
        break
      }
    }
  }
  const rest = lines.slice(start).join('\n').replace(/<!--[\s\S]*?-->/g, '')
  let chars = 0
  for (const raw of rest.split('\n')) {
    const trimmed = raw.trim()
    if (!trimmed || /^#{1,6}(?:\s|$)/.test(trimmed)) continue
    chars += trimmed.length
  }
  return chars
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
    const firstCode = sorted[0]!.issue.code
    code = s === 'G'
      ? 'E_GUIDE_UNREAD'
      : s === 'C'
        ? (firstCode === 'E_SHARD_PATH' ? 'E_SHARD_PATH' : firstCode === 'E_AGENT_ACCESS' ? 'E_AGENT_ACCESS' : 'E_CORE_LOCKED')
        : s === 'P'
          ? 'E_APPROVAL_REQUIRED'
          : 'E_DOC_INVALID'
  }
  return { ok: false, code, issues: [...byPath].map(([path, issues]) => ({ path, issues })), ...(approvalPaths ? { approvalPaths } : {}) }
}
