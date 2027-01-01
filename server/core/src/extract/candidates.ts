/**
 * Candidate store, deterministic validation and application (design §4–§5). Own work.
 * Flow: drafts from the model → validated against the window (evidence must be a verbatim quote) → target check
 * → candidate row → user approval (or policy auto-apply for appends) → docs.commit().
 */
import { createHash } from 'node:crypto'
import { serializeTodoDetailDoc, todoDetailPath } from '@anywhereai/docs'
import {
  CandidateDraft, DocPatchDraft, TodoDraft,
  type Candidate, type CandidateBatchDecideResponse, type CandidateBatchDecision, type CandidateBatchItemResult,
  type CandidateKind, type DedupeInfo, type EvidenceRef,
} from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import { commit } from '../docs/commit.ts'
import { createFolder } from '../docs/folders.ts'
import type { DocEventSink } from '../docs/types.ts'
import { AGENT_VISIBLE_DOC_SQL, getDoc } from '../docs/query.ts'
import type { Tokenizer } from '../docs/tokenize.ts'
import type { Log } from '../util/logger.ts'
import { newId } from '../util/ids.ts'
import { KeyedQueue } from '../util/sync.ts'
import { applyPatch, appendTodoLine, renderDiff } from './patch.ts'
import { decide, findSimilarDocs, similarTodoLines, similarity, type SimilarDocHit } from './dedupe.ts'
import { pickTodoDoc, zoneOf, type DocStructure } from '../docs/structure.ts'
import type { EventRow } from './windows.ts'
import { forbiddenTarget } from './policy.ts'
import { inboxBus } from '../kernel/event-bus.ts'

export interface CandidateRow {
  id: string; source_id: string; window_id: string | null; kind: CandidateKind; title: string; payload: Record<string, unknown>
  confidence: number; evidence: EvidenceRef[]; dedupe: DedupeInfo | null; status: string
  decided_by: string | null; decided_at: number | null; decision_reason: string | null
  applied_changeset_id: string | null; proposal_id: string | null; idempotency_key: string | null
  created_at: number; expires_at: number | null
}

export function viewOf(r: CandidateRow): Candidate {
  return {
    id: r.id, sourceId: r.source_id, ...(r.window_id !== null ? { windowId: r.window_id } : {}), kind: r.kind, title: r.title,
    confidence: r.confidence, evidence: r.evidence, payload: r.payload as Candidate['payload'], ...(r.dedupe !== null ? { dedupe: r.dedupe } : {}),
    status: r.status as Candidate['status'], ...(r.decided_by !== null ? { decisionBy: r.decided_by as 'user' | 'system' } : {}),
    ...(r.decided_at !== null ? { decisionAt: r.decided_at } : {}), ...(r.decision_reason !== null ? { decisionReason: r.decision_reason } : {}),
    ...(r.applied_changeset_id !== null ? { appliedChangesetId: r.applied_changeset_id } : {}),
    ...(r.proposal_id !== null ? { proposalId: r.proposal_id } : {}),
    createdAt: r.created_at, ...(r.expires_at !== null ? { expiresAt: r.expires_at } : {}),
  }
}

const normWs = (s: string): string => s.replace(/\s+/g, ' ').trim()
const normQuote = (s: string): string => normWs(s).toLowerCase()

/** Keep only evidence whose quote really appears in one of the window events' text or title (whitespace- and ASCII-case-insensitive). */
export function verifyEvidence(events: EventRow[], evidence: EvidenceRef[]): EvidenceRef[] {
  const out: EvidenceRef[] = []
  for (const ev of evidence) {
    const source = events.find((e) => String(e.id) === ev.externalId || e.external_id === ev.externalId)
    if (source === undefined) continue
    const quote = ev.quote ?? ''
    const nq = normQuote(quote)
    if (nq === '') continue
    const inText = normQuote(source.text).includes(nq)
    const inTitle = !inText && source.title !== '' && (normQuote(source.title).includes(nq) || normQuote(`${source.title} ${source.text}`).includes(nq))
    if (!inText && !inTitle) continue
    out.push(ev)
  }
  return out
}

const VALID_SIDE_EFFECT_KINDS = new Set(['doc_write', 'external_send', 'device_tool', 'spend', 'delete'])
const VALID_URGENCIES = new Set(['normal', 'urgent', 'critical'])
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T/

/**
 * Fill safe defaults for fields already known from the enclosing window (`sourceId`, `confidence`, default todo target,
 * snake_case aliases, string `sideEffectsHint` coercion, and strict-schema hygiene) before strict Zod validation, so
 * both MCP bot callers and Core Worker LLM replies are not tripped up by benign formatting variance.
 */
function normalizeDraftInput(raw: unknown, sourceId: string): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw
  const r = raw as Record<string, unknown>
  const out: Record<string, unknown> = { ...r }
  if (typeof out['confidence'] !== 'number') out['confidence'] = 0.8
  if (Array.isArray(out['evidence'])) {
    out['evidence'] = out['evidence'].map((ev) => {
      if (typeof ev !== 'object' || ev === null || Array.isArray(ev)) return ev
      const e = ev as Record<string, unknown>
      const rawExternalId = e['externalId'] ?? e['external_id']
      const rawOccurredAt = e['occurredAt'] ?? e['occurred_at'] ?? e['at'] ?? e['time']
      const occurredAt = typeof rawOccurredAt === 'string' && ISO_TS_RE.test(rawOccurredAt.trim()) ? rawOccurredAt.trim() : undefined
      return {
        sourceId: typeof e['sourceId'] === 'string' && e['sourceId'].trim() !== '' ? e['sourceId'] : sourceId,
        ...(typeof rawExternalId === 'string' || typeof rawExternalId === 'number' ? { externalId: String(rawExternalId) } : {}),
        ...(occurredAt !== undefined ? { occurredAt } : {}),
        ...(typeof e['quote'] === 'string' ? { quote: e['quote'] } : {}),
        ...(typeof e['subjectId'] === 'string' && e['subjectId'] !== '' ? { subjectId: e['subjectId'] } : {}),
      }
    })
  }
  if (out['kind'] === 'todo') {
    const hoistedNotes = out['notes'] ?? out['detail'] ?? out['details'] ?? out['description']
    const hoistedAccept = out['acceptance'] ?? out['done_when'] ?? out['doneWhen'] ?? out['accept']
    const hoistedLinks = out['links']
    const hoistedDue = out['due']
    const hoistedPrio = out['prio']
    const hoistedProject = out['project']
    const hoistedSource = out['source']
    const hoistedDetailDoc = out['detailDoc']
    for (const k of [
      'goal', 'doneWhen', 'done_when', 'accept', 'sideEffectsHint', 'side_effects_hint', 'patch', 'urgency', 'project',
      'notes', 'detail', 'details', 'description', 'acceptance', 'links', 'due', 'prio', 'source', 'detailDoc',
    ]) delete out[k]
    if (typeof out['line'] === 'string') out['line'] = { text: out['line'] }
    else if (out['line'] === undefined && typeof out['text'] === 'string') {
      out['line'] = { text: out['text'] }
      delete out['text']
    }
    if (typeof out['line'] === 'object' && out['line'] !== null && !Array.isArray(out['line'])) {
      const l = out['line'] as Record<string, unknown>
      const cleanLine: Record<string, unknown> = {}
      for (const k of ['text', 'due', 'prio', 'project', 'source', 'detailDoc', 'notes', 'acceptance', 'links']) {
        if (l[k] !== undefined) cleanLine[k] = l[k]
      }
      if (cleanLine['due'] === undefined && typeof hoistedDue === 'string' && hoistedDue.trim() !== '') cleanLine['due'] = hoistedDue.trim()
      if (cleanLine['prio'] === undefined && typeof hoistedPrio === 'string') cleanLine['prio'] = hoistedPrio
      if (cleanLine['project'] === undefined && typeof hoistedProject === 'string' && hoistedProject.trim() !== '') cleanLine['project'] = hoistedProject.trim()
      if (cleanLine['source'] === undefined && typeof hoistedSource === 'string' && hoistedSource.trim() !== '') cleanLine['source'] = hoistedSource.trim()
      if (cleanLine['detailDoc'] === undefined && typeof hoistedDetailDoc === 'string' && hoistedDetailDoc.trim() !== '') cleanLine['detailDoc'] = hoistedDetailDoc.trim()
      if (cleanLine['links'] === undefined && Array.isArray(hoistedLinks)) cleanLine['links'] = hoistedLinks
      if (cleanLine['notes'] === undefined) {
        const aliasNotes = l['detail'] ?? l['details'] ?? l['description'] ?? hoistedNotes
        if (typeof aliasNotes === 'string' && aliasNotes.trim() !== '') cleanLine['notes'] = aliasNotes.trim()
      }
      if (cleanLine['acceptance'] === undefined) {
        const aliasAccept = l['done_when'] ?? l['doneWhen'] ?? l['accept'] ?? hoistedAccept
        if (typeof aliasAccept === 'string' && aliasAccept.trim() !== '') cleanLine['acceptance'] = [aliasAccept.trim()]
        else if (Array.isArray(aliasAccept)) cleanLine['acceptance'] = aliasAccept
      } else if (typeof cleanLine['acceptance'] === 'string' && cleanLine['acceptance'].trim() !== '') {
        cleanLine['acceptance'] = [cleanLine['acceptance'].trim()]
      }
      out['line'] = cleanLine
    }
    const tgt = (typeof out['target'] === 'object' && out['target'] !== null && !Array.isArray(out['target']))
      ? (out['target'] as Record<string, unknown>)
      : {}
    out['target'] = {
      path: typeof tgt['path'] === 'string' && tgt['path'].trim() !== '' ? tgt['path'] : 'inbox/tasks',
      ...(typeof tgt['section'] === 'string' && tgt['section'].trim() !== '' ? { section: tgt['section'] } : {}),
      base_revision: typeof tgt['base_revision'] === 'number' ? tgt['base_revision'] : 0,
    }
  } else if (out['kind'] === 'doc_patch') {
    for (const k of ['goal', 'doneWhen', 'done_when', 'sideEffectsHint', 'side_effects_hint', 'line', 'urgency', 'project']) delete out[k]
    if (typeof out['target'] === 'object' && out['target'] !== null && !Array.isArray(out['target'])) {
      const tgt = out['target'] as Record<string, unknown>
      const cleanTgt: Record<string, unknown> = {}
      for (const k of ['path', 'section', 'base_revision', 'create', 'template']) {
        if (tgt[k] !== undefined) cleanTgt[k] = tgt[k]
      }
      if (typeof cleanTgt['base_revision'] !== 'number') cleanTgt['base_revision'] = 0
      if (cleanTgt['create'] === true && (typeof cleanTgt['template'] !== 'string' || cleanTgt['template'].trim() === '')) cleanTgt['template'] = 'note'
      out['target'] = cleanTgt
    }
    if (typeof out['patch'] === 'object' && out['patch'] !== null && !Array.isArray(out['patch'])) {
      const p = out['patch'] as Record<string, unknown>
      const cleanPatch: Record<string, unknown> = {}
      for (const k of ['op', 'text', 'find']) {
        if (p[k] !== undefined) cleanPatch[k] = p[k]
      }
      out['patch'] = cleanPatch
    }
  } else if (out['kind'] === 'task') {
    for (const k of ['target', 'patch', 'line']) delete out[k]
    if (out['doneWhen'] === undefined && out['done_when'] !== undefined) {
      out['doneWhen'] = out['done_when']
      delete out['done_when']
    }
    if (typeof out['doneWhen'] === 'string' && out['doneWhen'].trim() !== '') {
      out['doneWhen'] = [out['doneWhen'].trim()]
    }
    if (out['sideEffectsHint'] === undefined && out['side_effects_hint'] !== undefined) {
      out['sideEffectsHint'] = out['side_effects_hint']
      delete out['side_effects_hint']
    }
    if (Array.isArray(out['sideEffectsHint'])) {
      const coerced: Array<{ kind: string; detail: string }> = []
      for (const item of out['sideEffectsHint']) {
        if (typeof item === 'string') {
          const k = item.trim().toLowerCase()
          if (VALID_SIDE_EFFECT_KINDS.has(k)) coerced.push({ kind: k, detail: '' })
        } else if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
          const obj = item as Record<string, unknown>
          const k = typeof obj['kind'] === 'string' ? obj['kind'].trim().toLowerCase() : ''
          if (VALID_SIDE_EFFECT_KINDS.has(k)) {
            coerced.push({ kind: k, detail: typeof obj['detail'] === 'string' ? obj['detail'] : '' })
          }
        }
      }
      out['sideEffectsHint'] = coerced
    }
    if (typeof out['urgency'] === 'string') {
      const u = out['urgency'].trim().toLowerCase()
      if (VALID_URGENCIES.has(u)) out['urgency'] = u
      else delete out['urgency']
    } else if (out['urgency'] !== undefined) {
      delete out['urgency']
    }
    if (typeof out['project'] !== 'string' || out['project'].trim() === '') delete out['project']
  }
  return out
}

/** The text used for similarity / idempotency of a draft. */
export function draftText(d: CandidateDraft): string {
  if (d.kind === 'doc_patch') return `${d.title} ${d.patch.text}`
  if (d.kind === 'todo') return `${d.title} ${d.line.text}`
  return `${d.title} ${d.goal}`
}

export interface InsertCtx {
  db: Db
  sourceId: string
  windowId: string
  sourceKind: string
  events: EventRow[]
  structure: DocStructure
  tokenize?: ((t: string) => string) | undefined
  log?: Log | undefined
  now?: (() => number) | undefined
  /** false for derived candidates (e.g. a task turned into a todo by Anywhere): evidence was verified on the source task */
  verifyEvidence?: boolean | undefined
}

export interface CandidateSkipReason {
  index: number
  code: 'schema' | 'evidence' | 'target'
  message: string
}

export interface InsertResult {
  inserted: Candidate[]
  skipped: number
  needsReview: number
  alreadyStored: number
  reasons: CandidateSkipReason[]
}

/** Validate + persist the drafts of one window (with replay idempotency, no bigram suppression). */
export async function insertCandidates(ctx: InsertCtx, drafts: unknown[]): Promise<InsertResult> {
  const now = ctx.now ?? Date.now
  const inserted: Candidate[] = []
  const reasons: CandidateSkipReason[] = []
  let skipped = 0, needsReview = 0, alreadyStored = 0
  for (let index = 0; index < drafts.length; index++) {
    const raw = normalizeDraftInput(drafts[index], ctx.sourceId)
    const parsed = CandidateDraft.safeParse(raw)
    if (!parsed.success) {
      skipped++
      const msg = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')
      reasons.push({ index, code: 'schema', message: msg || 'invalid candidate shape' })
      continue
    }
    const d = parsed.data
    const evidence = ctx.verifyEvidence === false ? d.evidence : verifyEvidence(ctx.events, d.evidence)
    if (evidence.length === 0) {
      skipped++
      reasons.push({ index, code: 'evidence', message: 'evidence externalId not in window or quote is not a verbatim substring of the event text' })
      continue
    }

    // ── target resolution + informational similarity hits (never suppresses candidates) ────────────────────
    let payload: Record<string, unknown> = d as unknown as Record<string, unknown>
    let similar: SimilarDocHit[] = []
    let action: DedupeInfo['action'] = 'new'
    if (d.kind === 'doc_patch') {
      const target = d.target
      if (!target.create) {
        // The structure index only holds the newest docs; older agent-visible docs are still valid targets.
        const known = ctx.structure.docs.find((x) => x.path === target.path) ?? (await agentVisibleDocExists(ctx.db, target.path) ? { headings: undefined as string[] | undefined } : undefined)
        if (known === undefined) { needsReview++; reasons.push({ index, code: 'target', message: `unknown target doc: ${target.path}` }); continue }
        const forbidden = forbiddenTarget(target.path)
        if (forbidden !== undefined) { needsReview++; reasons.push({ index, code: 'target', message: forbidden }); continue }
        const current = await getDoc(ctx.db, target.path)
        if (current === null) { needsReview++; reasons.push({ index, code: 'target', message: `doc not found: ${target.path}` }); continue }
        const dryRun = applyPatch(current.body, target, d.patch)
        if (!dryRun.ok) {
          const headings = known.headings && known.headings.length > 0 ? `（现有章节：${known.headings.map((h) => '## ' + h).join(' / ')}）` : ''
          needsReview++
          reasons.push({ index, code: 'target', message: `${dryRun.issue.message}${headings}` })
          continue
        }
        similar = await findSimilarDocs(ctx.db, draftText(d), ctx.tokenize !== undefined ? { tokenize: ctx.tokenize } : {})
        const todoLines = similarTodoLines(current.body, d.patch.text, target.path)
        action = decide([...todoLines, ...similar.filter((h) => h.path === target.path)], similar.filter((h) => h.path !== target.path)).action
        similar = [...todoLines, ...similar]
        payload = { ...d, target: { ...target, base_revision: current.revision } } as unknown as Record<string, unknown>
      } else {
        const forbidden = forbiddenTarget(target.path)
        if (forbidden !== undefined) { needsReview++; reasons.push({ index, code: 'target', message: forbidden }); continue }
        const exists = ctx.structure.docs.find((x) => x.path === target.path) ?? (await agentVisibleDocExists(ctx.db, target.path) ? true : undefined)
        if (exists !== undefined) { needsReview++; reasons.push({ index, code: 'target', message: `doc already exists (set create=false): ${target.path}` }); continue }
        similar = await findSimilarDocs(ctx.db, draftText(d), ctx.tokenize !== undefined ? { tokenize: ctx.tokenize } : {})
        action = 'new'
      }
    } else if (d.kind === 'todo') {
      if (d.line.detailDoc !== undefined) {
        const badDetail = forbiddenTarget(d.line.detailDoc)
        if (badDetail !== undefined) { needsReview++; reasons.push({ index, code: 'target', message: badDetail }); continue }
      }
      const chosen = pickTodoDoc(ctx.structure, { ...(d.line.project !== undefined ? { project: d.line.project } : {}), ...(d.target.path !== '' ? { path: d.target.path } : {}) })
      if (chosen === undefined) { needsReview++; reasons.push({ index, code: 'target', message: 'no todo doc found in Vault' }); continue }
      const forbidden = forbiddenTarget(chosen.path)
      if (forbidden !== undefined || zoneOf(chosen.path) === 'system') { needsReview++; reasons.push({ index, code: 'target', message: forbidden ?? `system target forbidden: ${chosen.path}` }); continue }
      const current = await getDoc(ctx.db, chosen.path)
      if (current === null) { needsReview++; reasons.push({ index, code: 'target', message: `todo doc missing: ${chosen.path}` }); continue }
      similar = similarTodoLines(current.body, d.line.text, chosen.path)
      action = decide(similar, []).action
      payload = { ...d, target: { path: chosen.path, section: chosen.section, base_revision: current.revision } } as unknown as Record<string, unknown>
    } else {
      payload = d as unknown as Record<string, unknown>
    }

    const dedupe: DedupeInfo = { hits: similar.slice(0, 6).map((h) => ({ path: h.path, ...(h.section !== undefined ? { section: h.section } : {}), score: h.score, ...(h.excerpt !== undefined ? { excerpt: h.excerpt } : {}) })), action }
    const idem = createHash('sha256').update([ctx.sourceId, ctx.windowId, d.kind, normWs(draftText(d))].join('\u0000')).digest('hex')
    const r = await ctx.db.query<CandidateRow>(
      `INSERT INTO candidates(id, source_id, window_id, kind, title, payload, confidence, evidence, dedupe, status, idempotency_key, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8::jsonb,$9::jsonb,'pending',$10,$11,$12)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
      [newId('cand'), ctx.sourceId, ctx.windowId, d.kind, d.title, JSON.stringify(payload), d.confidence, JSON.stringify(evidence), JSON.stringify(dedupe), idem, now(), now() + 30 * 86_400_000])
    const row = r.rows[0]
    if (row === undefined) { skipped++; alreadyStored++; continue }
    inserted.push(viewOf(row))
  }
  if (inserted.length > 0) inboxBus.emit()
  return { inserted, skipped, needsReview, alreadyStored, reasons }
}

// ── reading ────────────────────────────────────────────────────────────────────────────────────────────────
export interface ListFilter { status?: string | undefined; kind?: CandidateKind | undefined; sourceId?: string | undefined; limit: number; before?: number | undefined }
export async function listCandidates(db: Db, f: ListFilter): Promise<Candidate[]> {
  const where: string[] = []
  const args: unknown[] = []
  if (f.status !== undefined) { args.push(f.status); where.push(`status = $${String(args.length)}`) }
  if (f.kind !== undefined) { args.push(f.kind); where.push(`kind = $${String(args.length)}`) }
  if (f.sourceId !== undefined) { args.push(f.sourceId); where.push(`source_id = $${String(args.length)}`) }
  if (f.before !== undefined) { args.push(f.before); where.push(`created_at < $${String(args.length)}`) }
  args.push(Math.min(Math.max(f.limit, 1), 200))
  const rows = (await db.query<CandidateRow>(`SELECT * FROM candidates ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, id DESC LIMIT $${String(args.length)}`, args)).rows
  return rows.map(viewOf)
}

export async function getCandidate(db: Db, id: string): Promise<CandidateRow | undefined> {
  return (await db.query<CandidateRow>(`SELECT * FROM candidates WHERE id=$1`, [id])).rows[0]
}

// ── applying ──────────────────────────────────────────────────────────────────────────────────────────────
export interface ApplyDeps { db: Db; tokenize?: ((t: string) => string) | undefined; log?: Log | undefined; emit?: DocEventSink | undefined; now?: (() => number) | undefined }
export type ApplyOutcome = { ok: true; changesetId: string; body: string; diff: { added: string[]; removed: string[] } } | { ok: false; code: string; message: string; hint: string }
export interface ApplyCandidateOpts {
  batchLatestRev?: Map<string, { base: number; next: number }> | undefined
  rebaseStaleTodo?: boolean | undefined
  /** Internal: caller already atomically claimed the candidate row under `candidateApplyQueue`. */
  alreadyClaimed?: boolean | undefined
}

const candidateApplyQueue = new KeyedQueue()

type ClaimableCandidateStatus = 'pending' | 'needs_review'

async function claimCandidateForApply(
  db: Db,
  id: string,
  allowedStatuses: readonly ClaimableCandidateStatus[],
): Promise<
  | { claimed: true; previousStatus: ClaimableCandidateStatus; row: CandidateRow }
  | { claimed: false; currentStatus: string | null; row?: CandidateRow }
> {
  return db.tx(async (c) => {
    const cur = (await c.query<CandidateRow>(`SELECT * FROM candidates WHERE id = $1 FOR UPDATE`, [id])).rows[0]
    if (cur === undefined) return { claimed: false, currentStatus: null }
    if (!allowedStatuses.includes(cur.status as ClaimableCandidateStatus)) {
      return { claimed: false, currentStatus: cur.status, row: cur }
    }
    const previousStatus = cur.status as ClaimableCandidateStatus
    // Use DB-valid intermediate status `'approved'` (permitted by `candidates_status_check`) as the atomic
    // in-flight claim for doc_patch / todo applications; rolled back to `previousStatus` on any failure.
    const updated = (await c.query<CandidateRow>(
      `UPDATE candidates SET status = 'approved' WHERE id = $1 AND status = $2 RETURNING *`,
      [id, previousStatus],
    )).rows[0]
    if (updated === undefined) return { claimed: false, currentStatus: cur.status, row: cur }
    return { claimed: true, previousStatus, row: updated }
  })
}

async function rollbackCandidateClaim(db: Db, id: string, previousStatus: ClaimableCandidateStatus): Promise<void> {
  await db.query(
    `UPDATE candidates SET status = $2 WHERE id = $1 AND status = 'approved'`,
    [id, previousStatus],
  )
}

async function dropPendingCandidateWake(db: Db, id: string): Promise<void> {
  await db.query(
    `UPDATE chief_wakes SET status='dropped', last_error='candidate no longer pending', lease_until=NULL
      WHERE kind='task_candidate' AND status='pending'
        AND (
          (COALESCE(jsonb_typeof(payload->'candidateIds'), '') <> 'array' AND payload->>'candidateId'=$1)
          OR (
            jsonb_typeof(payload->'candidateIds') = 'array'
            AND payload->'candidateIds' ? $1
            AND NOT EXISTS (
              SELECT 1 FROM candidates c
               WHERE c.status = 'pending'
                 AND c.id IN (SELECT jsonb_array_elements_text(chief_wakes.payload->'candidateIds'))
            )
          )
        )`,
    [id],
  ).catch(() => undefined)
}

/** Apply an approved doc_patch / todo candidate through the single commit pipeline with atomic per-candidate claim. */
export async function applyCandidate(deps: ApplyDeps, row: CandidateRow, opts?: ApplyCandidateOpts): Promise<ApplyOutcome> {
  if (opts?.alreadyClaimed === true) {
    return applyCandidateCore(deps, row, opts)
  }
  return candidateApplyQueue.run(row.id, async () => {
    const claim = await claimCandidateForApply(deps.db, row.id, ['pending', 'needs_review'])
    if (!claim.claimed && claim.currentStatus !== null) {
      return { ok: false, code: 'E_CANDIDATE_DECIDED', message: `candidate is ${claim.currentStatus}`, hint: '该候选已处理或正在处理中' }
    }
    try {
      const outcome = await applyCandidateCore(deps, row, opts)
      if (!outcome.ok && claim.claimed) {
        await rollbackCandidateClaim(deps.db, row.id, claim.previousStatus)
      }
      return outcome
    } catch (err) {
      if (claim.claimed) {
        await rollbackCandidateClaim(deps.db, row.id, claim.previousStatus).catch(() => undefined)
      }
      throw err
    }
  })
}

async function applyCandidateCore(deps: ApplyDeps, row: CandidateRow, opts?: ApplyCandidateOpts): Promise<ApplyOutcome> {
  const payload = row.payload
  const now = deps.now ?? Date.now
  const docDeps = { db: deps.db, ...(deps.log ? { log: deps.log } : {}), ...(deps.tokenize ? { tokenize: deps.tokenize } : {}), ...(deps.emit ? { emit: deps.emit } : {}), now }
  let path: string, body: string, before: string
  let currentRev: number | null = null
  const extraWrites: { path: string; body: string; base_revision: number }[] = []
  if (row.kind === 'doc_patch') {
    const d = DocPatchDraft.safeParse(payload)
    if (!d.success) return { ok: false, code: 'E_CANDIDATE_TARGET', message: '候选内容不完整', hint: '重新生成候选' }
    const t = d.data.target
    const forbidden = forbiddenTarget(t.path)
    if (forbidden !== undefined) return { ok: false, code: 'E_CANDIDATE_TARGET', message: forbidden, hint: '这类文档不能由信息源Bot 写' }
    const current = await getDoc(deps.db, t.path)
    if (current === null) {
      if (!t.create) return { ok: false, code: 'E_DOC_NOT_FOUND', message: '目标文档不存在', hint: '重新分析这一窗，或批准时改目标' }
      const rendered = renderCreatedDocPatch(t, d.data.title, d.data.patch, now())
      if (!rendered.ok) return { ok: false, code: rendered.issue.code, message: rendered.issue.message, hint: rendered.issue.hint }
      path = t.path; before = ''; body = rendered.body
    } else {
      if (current.agent_access !== undefined && current.agent_access !== 'open') {
        return { ok: false, code: 'E_CANDIDATE_TARGET', message: '目标文档对 Agent/信息源Bot 设为只读或屏蔽', hint: '请先在文档权限设置中恢复为 open' }
      }
      currentRev = current.revision
      path = t.path; before = current.body
      const res = applyPatch(current.body, t, d.data.patch)
      if (!res.ok) return { ok: false, code: res.issue.code, message: res.issue.message, hint: res.issue.hint }
      body = res.body
    }
  } else if (row.kind === 'todo') {
    const d = TodoDraft.safeParse(payload)
    if (!d.success) return { ok: false, code: 'E_CANDIDATE_TARGET', message: '候选内容不完整', hint: '重新生成候选' }
    path = d.data.target.path
    const forbidden = forbiddenTarget(path)
    if (forbidden !== undefined) return { ok: false, code: 'E_CANDIDATE_TARGET', message: forbidden, hint: '这类文档不能由信息源Bot 写' }
    const current = await getDoc(deps.db, path)
    if (current === null) return { ok: false, code: 'E_DOC_NOT_FOUND', message: '目标待办文档不存在', hint: '重新分析这一窗' }
    if (current.agent_access !== undefined && current.agent_access !== 'open') {
      return { ok: false, code: 'E_CANDIDATE_TARGET', message: '目标待办文档对 Agent/信息源Bot 设为只读或屏蔽', hint: '请先在文档权限设置中恢复为 open' }
    }
    currentRev = current.revision
    before = current.body
    const quotes = row.evidence.map((e) => e.quote?.trim()).filter((q): q is string => Boolean(q))
    // Keep internal extraction/triage rationale (`d.data.why`) OUT of the user/agent-facing todo detail doc.
    // The detail doc only holds actionable `line.notes` (plus verbatim source quotes for traceability).
    const noteParts = [
      d.data.line.notes?.trim() ?? '',
      quotes.length ? `原始消息摘录：\n${quotes.map((q) => `> ${q.replace(/\n/g, '\n> ')}`).join('\n')}` : '',
    ].filter(Boolean)
    const mergedNotes = noteParts.join('\n\n').trim() || undefined
    const hasDetail = Boolean(mergedNotes || d.data.line.acceptance?.length || d.data.line.links?.length)
    let detailDoc = d.data.line.detailDoc
    if (detailDoc !== undefined) {
      const badDetail = forbiddenTarget(detailDoc)
      if (badDetail !== undefined) {
        return { ok: false, code: 'E_CANDIDATE_TARGET', message: badDetail, hint: '这类文档不能由信息源Bot 写' }
      }
    }
    if (hasDetail && !detailDoc) {
      detailDoc = todoDetailPath(path, d.data.line.text, row.id)
    }
    let detailWritten = false
    if (detailDoc && forbiddenTarget(detailDoc) === undefined) {
      const existingDetail = await getDoc(deps.db, detailDoc)
      if (existingDetail && existingDetail.agent_access !== undefined && existingDetail.agent_access !== 'open') {
        return { ok: false, code: 'E_CANDIDATE_TARGET', message: '关联详情文档对 Agent/信息源Bot 设为只读或屏蔽', hint: '请先在文档权限设置中恢复为 open' }
      }
      const detailBody = serializeTodoDetailDoc({
        title: d.data.line.text,
        todoDocPath: path,
        due: d.data.line.due,
        priority: d.data.line.prio,
        project: d.data.line.project,
        notes: mergedNotes,
        acceptance: d.data.line.acceptance,
        links: d.data.line.links,
        created: new Date(now()).toISOString().slice(0, 10),
        existingBody: existingDetail?.body,
      })
      const detailSlash = detailDoc.lastIndexOf('/')
      if (detailSlash > 0) {
        await createFolder(deps.db, detailDoc.slice(0, detailSlash), now)
      }
      extraWrites.push({ path: detailDoc, body: detailBody, base_revision: existingDetail?.revision ?? 0 })
      detailWritten = true
    }
    const lineInput = detailWritten
      ? {
          text: d.data.line.text,
          ...(d.data.line.due !== undefined ? { due: d.data.line.due } : {}),
          ...(d.data.line.prio !== undefined ? { prio: d.data.line.prio } : {}),
          ...(d.data.line.project !== undefined ? { project: d.data.line.project } : {}),
          ...(d.data.line.source !== undefined ? { source: d.data.line.source } : {}),
          ...(detailDoc ? { detailDoc } : {}),
        }
      : { ...d.data.line, ...(detailDoc ? { detailDoc } : {}), ...(mergedNotes ? { notes: mergedNotes } : {}) }
    const res = appendTodoLine(current.body, d.data.target.section, lineInput, path)
    if (!res.ok) return { ok: false, code: res.issue.code, message: res.issue.message, hint: res.issue.hint }
    body = res.body
  } else {
    return { ok: false, code: 'E_CANDIDATE_TARGET', message: 'task 候选不走文档写入', hint: 'task 候选应当生成提案' }
  }
  const storedBase = (payload.target as { base_revision?: number } | undefined)?.base_revision ?? 0
  let base = storedBase
  if (currentRev !== null) {
    const chain = opts?.batchLatestRev?.get(path)
    if (chain !== undefined && chain.base === storedBase && currentRev === chain.next) {
      base = chain.next
    } else if (opts?.rebaseStaleTodo === true && row.kind === 'todo' && storedBase > 0 && currentRev > storedBase) {
      base = currentRev
    }
  }
  const committed = await commit({ session: 'extract', lang: 'zh', source: 'human', writes: [...extraWrites, { path, body, base_revision: base }], description: `信息源Bot：${row.title.slice(0, 300)}` }, docDeps)
  if (!committed.ok) {
    const first = committed.issues[0]?.issues[0]
    return { ok: false, code: committed.code, message: first?.expected ?? '文档写入被拒绝', hint: first?.fix ?? '重新读取文档后再试' }
  }
  if (committed.changeset_id === undefined) return { ok: false, code: 'E_CONFLICT', message: '内容与现有文档相同，未产生修改', hint: '忽略即可' }
  if (opts?.batchLatestRev) {
    const revEntry = committed.revisions.find((r) => r.path === path)
    if (revEntry) {
      const prevChain = opts.batchLatestRev.get(path)
      opts.batchLatestRev.set(path, { base: prevChain ? prevChain.base : storedBase, next: revEntry.revision })
    }
  }
  return { ok: true, changesetId: committed.changeset_id, body, diff: renderDiff(before, body) }
}

/**
 * Batch triage (`POST /api/v1/candidates/batch-decide`):
 * Deduplicates IDs preserving order, enforces strict low-risk allowlists on approve,
 * executes sequentially with intra-batch `base_revision` chaining, and returns per-item
 * reconciliation without ever swallowing partial failures.
 */
export async function batchDecideCandidates(
  deps: ApplyDeps,
  input: CandidateBatchDecision,
): Promise<CandidateBatchDecideResponse> {
  const now = deps.now ?? Date.now
  const seen = new Set<string>()
  const ids: string[] = []
  for (const id of input.ids) {
    if (!seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }

  const batchLatestRev = new Map<string, { base: number; next: number }>()
  const results: CandidateBatchItemResult[] = []

  for (const id of ids) {
    const itemResult = await candidateApplyQueue.run(id, async (): Promise<CandidateBatchItemResult> => {
      try {
        if (input.action === 'reject') {
          const rej = await deps.db.tx(async (c) => {
            const cur = (await c.query<CandidateRow>(`SELECT * FROM candidates WHERE id = $1 FOR UPDATE`, [id])).rows[0]
            if (cur === undefined) return { outcome: 'not_found' as const }
            if (!['pending', 'needs_review'].includes(cur.status)) {
              return { outcome: 'decided' as const, row: cur }
            }
            await c.query(
              `UPDATE candidates
                  SET status = 'rejected', decided_by = 'user', decided_at = $2, decision_reason = $3
                WHERE id = $1 AND status = $4`,
              [id, now(), (input.reason ?? '').slice(0, 2000), cur.status],
            )
            return { outcome: 'rejected' as const, row: cur }
          })
          if (rej.outcome === 'not_found') {
            return { id, ok: false, status: 'failed', error: { code: 'E_NOT_FOUND', message: 'candidate not found' } }
          }
          if (rej.outcome === 'decided') {
            return {
              id,
              ok: false,
              status: 'skipped',
              kind: rej.row.kind,
              error: { code: 'E_CANDIDATE_DECIDED', message: `candidate is ${rej.row.status}` },
            }
          }
          await dropPendingCandidateWake(deps.db, id)
          inboxBus.emit()
          return { id, ok: true, status: 'rejected', kind: rej.row.kind }
        }

        // action === 'approve': strictly pending-only with atomic DB claim (`pending` -> `approved`)
        const claim = await claimCandidateForApply(deps.db, id, ['pending'])
        if (!claim.claimed) {
          if (claim.currentStatus === null) {
            return { id, ok: false, status: 'failed', error: { code: 'E_NOT_FOUND', message: 'candidate not found' } }
          }
          return {
            id,
            ok: false,
            status: 'skipped',
            ...(claim.row !== undefined ? { kind: claim.row.kind } : {}),
            error: { code: 'E_CANDIDATE_DECIDED', message: `candidate is ${claim.currentStatus}` },
          }
        }

        const row = claim.row
        let committedDoc = false
        try {
          if (row.kind === 'task') {
            return {
              id,
              ok: false,
              status: 'failed',
              kind: 'task',
              error: { code: 'E_CANDIDATE_TARGET', message: 'task candidates require proposal assessment and cannot be batch-approved' },
            }
          }

          let targetPath: string | undefined
          if (row.kind === 'doc_patch') {
            const parsed = DocPatchDraft.safeParse(row.payload)
            if (!parsed.success) {
              return {
                id,
                ok: false,
                status: 'failed',
                kind: 'doc_patch',
                error: { code: 'E_CANDIDATE_TARGET', message: '候选内容不完整' },
              }
            }
            targetPath = parsed.data.target.path
            if (!input.allowDocPatchAppend || parsed.data.patch.op !== 'append' || parsed.data.target.create === true) {
              return {
                id,
                ok: false,
                status: 'failed',
                kind: 'doc_patch',
                targetPath,
                error: { code: 'E_CANDIDATE_TARGET', message: 'only non-create doc_patch append is allowed in batch mode when allowDocPatchAppend=true' },
              }
            }
            const forbidden = forbiddenTarget(targetPath)
            if (forbidden !== undefined) {
              return {
                id,
                ok: false,
                status: 'failed',
                kind: 'doc_patch',
                targetPath,
                error: { code: 'E_CANDIDATE_TARGET', message: forbidden },
              }
            }
            const doc = await getDoc(deps.db, targetPath)
            if (doc !== null && doc.agent_access !== undefined && doc.agent_access !== 'open') {
              return {
                id,
                ok: false,
                status: 'failed',
                kind: 'doc_patch',
                targetPath,
                error: { code: 'E_CANDIDATE_TARGET', message: '目标文档对 Agent/信息源Bot 设为只读或屏蔽' },
              }
            }
          } else if (row.kind === 'todo') {
            const parsed = TodoDraft.safeParse(row.payload)
            if (!parsed.success) {
              return {
                id,
                ok: false,
                status: 'failed',
                kind: 'todo',
                error: { code: 'E_CANDIDATE_TARGET', message: '候选内容不完整' },
              }
            }
            targetPath = parsed.data.target.path
            const forbidden = forbiddenTarget(targetPath)
            if (forbidden !== undefined) {
              return {
                id,
                ok: false,
                status: 'failed',
                kind: 'todo',
                targetPath,
                error: { code: 'E_CANDIDATE_TARGET', message: forbidden },
              }
            }
            const doc = await getDoc(deps.db, targetPath)
            if (doc !== null && doc.agent_access !== undefined && doc.agent_access !== 'open') {
              return {
                id,
                ok: false,
                status: 'failed',
                kind: 'todo',
                targetPath,
                error: { code: 'E_CANDIDATE_TARGET', message: '目标待办文档对 Agent/信息源Bot 设为只读或屏蔽' },
              }
            }
          }

          const applied = await applyCandidate(deps, row, {
            batchLatestRev,
            rebaseStaleTodo: input.rebaseStaleTodos,
            alreadyClaimed: true,
          })
          if (!applied.ok) {
            return {
              id,
              ok: false,
              status: 'failed',
              kind: row.kind,
              ...(targetPath !== undefined ? { targetPath } : {}),
              error: { code: applied.code, message: applied.message },
            }
          }

          committedDoc = true
          await markCandidate(deps.db, id, { status: 'applied', by: 'user', changesetId: applied.changesetId }, now())
          return {
            id,
            ok: true,
            status: 'applied',
            kind: row.kind,
            changesetId: applied.changesetId,
            ...(targetPath !== undefined ? { targetPath } : {}),
          }
        } finally {
          if (!committedDoc) {
            await rollbackCandidateClaim(deps.db, id, claim.previousStatus).catch(() => undefined)
          }
        }
      } catch (err) {
        return {
          id,
          ok: false,
          status: 'failed',
          error: { code: 'E_INTERNAL', message: err instanceof Error ? err.message : 'unexpected error' },
        }
      }
    })
    results.push(itemResult)
  }

  const succeededCount = results.filter((r) => r.ok).length
  const failedCount = results.length - succeededCount
  return {
    ok: failedCount === 0,
    action: input.action,
    total: results.length,
    succeededCount,
    failedCount,
    results,
  }
}

/** Schema-compliant new-document skeleton for a template, aligned with `@anywhereai/docs` FIXED_SECTIONS. */
function newDocumentOf(path: string, template: string, title: string, now: number): { body: string; defaultSection: string } {
  const day = new Date(now).toISOString().slice(0, 10)
  const type = template === 'project' ? 'project'
    : template === 'person' ? 'person'
      : template === 'paper' ? 'paper'
        : template === 'tasks' ? 'tasks'
          : template === 'daily' ? 'daily'
            : 'note'
  const extraFm = type === 'project' ? ['status: active'] : []
  const sections = type === 'project' ? ['目标', '下一步', '待办', '近期日志']
    : type === 'person' ? ['基本信息', '最近互动']
      : type === 'paper' ? ['一句话摘要', '笔记']
        : type === 'tasks' ? ['待办']
          : type === 'daily' ? ['今日重点', '记录']
            : ['核心结论', '记录']
  const defaultSection = type === 'project' ? '## 近期日志'
    : type === 'person' ? '## 最近互动'
      : type === 'paper' ? '## 笔记'
        : type === 'tasks' ? '## 待办'
          : '## 记录'
  const name = title.replace(/\s+/g, ' ').slice(0, 80) || path.split('/').pop() || '未命名'
  const body = ['---', `type: ${type}`, `created: ${day}`, ...extraFm, '---', `# ${name}`, '', ...sections.flatMap((s) => [`## ${s}`, ''])].join('\n')
  return { body, defaultSection }
}

/** Build a brand-new document for a `doc_patch` with `create: true` AND apply its patch content so nothing is lost. */
export function renderCreatedDocPatch(
  target: { path: string; section?: string | undefined; template?: string | undefined },
  title: string,
  patch: { op: 'append' | 'replace_text' | 'set_field'; text: string; find?: string | undefined },
  now = Date.now(),
): ReturnType<typeof applyPatch> {
  const template = target.template ?? 'note'
  const { body: skeleton, defaultSection } = newDocumentOf(target.path, template, title, now)
  if (patch.text.trim() === '') return { ok: true, body: skeleton }
  if (patch.op === 'set_field') return applyPatch(skeleton, target, patch)
  const section = target.section?.trim()
  if (section) {
    const direct = applyPatch(skeleton, { section }, { op: 'append', text: patch.text })
    if (direct.ok) return direct
    // For freeform notes, honor a custom heading requested by the monitor rather than dropping it.
    if (template === 'note') {
      const heading = section.startsWith('#') ? section : `## ${section}`
      return { ok: true, body: `${skeleton.replace(/\s+$/, '')}\n\n${heading}\n\n${patch.text.trim()}\n` }
    }
  }
  return applyPatch(skeleton, { section: defaultSection }, { op: 'append', text: patch.text })
}

/** Mark a candidate decided (rejected / applied / superseded) and drop any stale pending wake for it. */
export async function markCandidate(db: Db, id: string, o: { status: string; by: 'user' | 'system'; reason?: string | undefined; changesetId?: string | undefined; proposalId?: string | undefined }, now = Date.now()): Promise<void> {
  await db.query(
    `UPDATE candidates SET status=$2, decided_by=$3, decided_at=$4, decision_reason=$5, applied_changeset_id=COALESCE($6, applied_changeset_id), proposal_id=COALESCE($7, proposal_id) WHERE id=$1`,
    [id, o.status, o.by, now, o.reason === undefined ? null : o.reason.slice(0, 2000), o.changesetId ?? null, o.proposalId ?? null])
  if (o.status !== 'pending') {
    await dropPendingCandidateWake(db, id)
  }
  inboxBus.emit()
}

/** Dedupe decision for one payload (used by the API when the user edits a card before approving). */
export function similarityOf(a: string, b: string): number { return similarity(a, b) }

async function agentVisibleDocExists(db: Db, path: string): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM documents WHERE path = $1 AND ${AGENT_VISIBLE_DOC_SQL}`, [path])).rows.length > 0
}
