/**
 * Session digest store (super-agent-tools §3). Own work.
 *  capture : on a root `turn_ended` (and only then) exactly one entry per (session, turn) is written from the stored timeline: the turn's query, the LAST
 *            assistant text (never intermediate trace), outcome, tool counts, touched files, timestamps. Idempotent (UNIQUE(session,turn) + ON CONFLICT DO NOTHING),
 *            runs after commit on a per-session lane so it never slows the append path.
 *  privacy : private / sensitive sessions keep metadata only (no query/reply text, no summaries, no paths); secrets are scrubbed from everything else.
 *  push    : `core.digest.push` (device -> hub, for turns captured on the device) goes through the same sanitiser and dedupes by (session, turn).
 *  read    : head + entries with filters, FTS over query/reply text (application-layer tokenizer hook, substring fallback), freshness (fresh/stale/degraded).
 * No network calls: summarisation is a pluggable `Summarizer` (default truncation).
 */
import { ProtocolError, LIMITS, nativeQuestionReply, type ParamsOf, type ResultOf, type DigestEntry } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { SessionStore, CommitInfo } from '../store/sessions.ts'
import type { Tokenizer } from '../docs/tokenize.ts'
import { KeyedQueue } from '../util/sync.ts'
import { TurnFold, type TurnEvent } from './capture.ts'
import { SummaryWorker, compressText, headTail, truncateText, type Summarizer } from './summarize.ts'
import { scrubText } from './scrub.ts'
import type { SessionRow } from '../store/rows.ts'

const L = LIMITS.digest
const CJK = /[\u2e80-\u9fff\uf900-\ufaff\u3400-\u4dbf\u{20000}-\u{2fa1f}]+/gu
/**
 * Mixed-language segmentation for the FTS hook: CJK runs go through the segmenter (jieba segments ASCII into single letters, which would ruin English
 * matching), everything else is split into lower-case words and left to the 'simple' tsvector.
 */
export function segmentMixed(tokenize: Tokenizer, text: string): string {
  const out: string[] = []
  let last = 0
  for (const m of text.matchAll(CJK)) {
    const i = m.index ?? 0
    out.push(...text.slice(last, i).toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(Boolean))
    const seg = tokenize(m[0]).trim()
    if (seg !== '') out.push(...seg.split(/\s+/))
    last = i + m[0].length
  }
  out.push(...text.slice(last).toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(Boolean))
  return [...new Set(out)].join(' ')
}
const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (m) => '\\' + m)

export type Freshness = { state: 'fresh' | 'stale' | 'degraded'; reason?: string; asOf: number | null; live: { query: string | null; sinceMs: number } | null }

export interface EntryView {
  id: number; sessionId: string; turn: number; queryOrigin: string | null; querySummary: string | null; replySummary: string | null
  outcome: string; startedAt: number | null; endedAt: number | null; filesTouched: { paths: string[]; total: number } | null; toolsUsed: Record<string, number> | null
  redacted: boolean; source: string
  /** detail 'full' only */
  queryText?: string | null; replyText?: string | null; replyLen?: number; replyTruncated?: boolean
  /** search only */
  snippet?: string; rank?: number
}
export interface HeadView {
  sessionId: string; agentId: string; deviceId: string | null; engineRef: string | null; cwd: string | null; title: string | null; startedBy: string | null; taskId: string | null; projectId: string | null
  privacy: 'normal' | 'private' | 'sensitive'; state: string | null; turnCount: number; rollingSummary: string | null; topics: string[] | null
  lastTurnAt: number | null; lastEventSeq: number; digestState: 'fresh' | 'stale' | 'degraded'; freshness: Freshness
}
export interface DigestItem { head: HeadView; entries: EntryView[]; /** private session: only the head is readable */ private: boolean }
export interface DigestQuery {
  session?: string | undefined; agent?: string | undefined; device?: string | undefined; cwd?: string | undefined; task?: string | undefined; project?: string | undefined; excludeProjects?: string[] | undefined; excludeSessions?: string[] | undefined; q?: string | undefined
  state?: string | undefined; since?: number | undefined; limit: number; detail: 'head' | 'entries' | 'full'; entriesPerSession?: number | undefined
}
export interface DigestResult { items: DigestItem[]; asOf: number; stale: string[]; mode?: 'fts' | 'substring' }

/** Emitted after a NEW live entry was committed (not for pushed/backfilled ones). Drives the Chief wake-up events. */
export interface EntryEvent {
  sessionId: string; turn: number; outcome: string; querySummary: string | null; replySummary: string | null; endedAt: number
  agentId: string; deviceId: string | null; startedBy: string; taskId: string | null; privacy: string; fromSeq?: number; toSeq?: number
}

export interface DigestDeps {
  db: Db; log: Log; store: SessionStore
  tokenize?: Tokenizer | undefined
  summarizer?: Summarizer | undefined
  now?: (() => number) | undefined
  /** epoch ms since which the device is offline (undefined = online) */
  offlineSince?: ((deviceId: string) => number | undefined) | undefined
  offlineDegradedMs?: number | undefined
  onEntry?: ((e: EntryEvent) => void) | undefined
  callDevice?: ((deviceId: string, params: ParamsOf<'node.session.digest_pull'>) => Promise<ResultOf<'node.session.digest_pull'>>) | undefined
}

interface HeadRow {
  session_id: string; agent_id: string; device_id: string | null; engine_ref: string | null; cwd: string | null; title: string | null; started_by: string | null; task_id: string | null; project_id: string | null
  privacy: 'normal' | 'private' | 'sensitive'; state: string | null; turn_count: number; rolling_summary: string | null; topics: string[] | null; last_turn_at: number | null
  last_event_seq: number; digest_state: 'fresh' | 'stale' | 'degraded'; live_query: string | null; live_since: number | null; s_state: string; turn_active: boolean; s_last_at: number
}
interface EntryRow {
  id: number; session_id: string; turn: number; query_origin: string | null; query_text: string | null; query_summary: string | null; reply_text: string | null; reply_summary: string | null
  reply_len: number; reply_truncated: boolean; outcome: string; files_touched: { paths: string[]; total: number } | null; tools_used: Record<string, number> | null
  started_at: number | null; ended_at: number | null; redacted: boolean; source: string; snippet?: string; rank?: number
}
const ENTRY_COLS = `e.id, e.session_id, e.turn, e.query_origin, e.query_text, e.query_summary, e.reply_text, e.reply_summary, e.reply_len, e.reply_truncated, e.outcome,
  e.files_touched, e.tools_used, e.started_at, e.ended_at, e.redacted, e.source`

interface BuiltEntry {
  turn: number; source: 'live' | 'push' | 'pull'; queryOrigin: string | null; queryText: string | null; querySummary: string | null; replyText: string | null; replySummary: string | null
  replyLen: number; replyTruncated: boolean; outcome: DigestEntry['outcome']; filesTouched: { paths: string[]; total: number } | null; toolsUsed: Record<string, number> | null
  startedAt: number | null; endedAt: number | null; tokens: { in: number; out: number } | null; turnRef: unknown; redacted: boolean; ftsTokens: string; degraded: boolean
}
interface RawEntry {
  turn: number; source: BuiltEntry['source']; queryOrigin?: string | undefined; queryText?: string | undefined; querySummary?: string | undefined; replyText?: string | undefined; replySummary?: string | undefined
  replyLen?: number | undefined; replyTruncated?: boolean | undefined; outcome: DigestEntry['outcome']; filesTouched?: { paths: string[]; total: number } | undefined; toolsUsed?: Record<string, number> | undefined
  startedAt?: number | undefined; endedAt?: number | undefined; tokens?: { in: number; out: number } | undefined; turnRef?: unknown
}

export class DigestService {
  private readonly lane = new KeyedQueue()
  private readonly pulls = new KeyedQueue()
  private readonly worker: SummaryWorker
  private readonly d: DigestDeps
  private readonly now: () => number
  private pending = 0
  private idleWaiters: (() => void)[] = []
  readonly stats = { captured: 0, duplicates: 0, skipped: 0, degraded: 0, failures: 0 }

  constructor(d: DigestDeps) { this.d = d; this.now = d.now ?? Date.now; this.worker = new SummaryWorker(d.summarizer) }

  /** Subscribe to the session store (post-commit): turn capture + head mirror. Returns the unsubscribe function. */
  attach(): () => void {
    return this.d.store.addListener({
      onEvents: (c) => this.onCommit(c),
      onMeta: (m) => { if (m.kind !== 'ask-fork' && m.worker !== true) this.enqueue(m.id, async () => { await this.mirrorHead(m.id, m.privacy ?? 'normal') }) },
    })
  }

  /** Resolves when every queued capture / mirror task has finished (tests, graceful shutdown). */
  async idle(): Promise<void> {
    if (this.pending === 0) return
    await new Promise<void>((r) => this.idleWaiters.push(r))
  }
  private enqueue(sessionId: string, fn: () => Promise<void>): void {
    this.pending++
    void this.lane.run(sessionId, fn)
      .catch((e: Error) => { this.stats.failures++; this.d.log.error({ err: e.message, sessionId }, 'digest task failed') })
      .finally(() => { this.pending--; if (this.pending === 0) { const w = this.idleWaiters; this.idleWaiters = []; for (const r of w) r() } })
  }

  private onCommit(c: CommitInfo): void {
    for (const ev of c.events) {
      if (ev.agentPath.length > 0) continue
      const e = ev as unknown as { seq: number; kind: string; input?: unknown; receivedAt: number }
      if (e.kind === 'turn_ended') this.enqueue(c.sessionId, () => this.capture(c.sessionId, e.seq))
      else if (e.kind === 'turn_started') this.enqueue(c.sessionId, () => this.setLive(c.sessionId, e.receivedAt, typeof e.input === 'string' ? e.input : undefined, true))
      else if (e.kind === 'user_message' && typeof e.input === 'string' && !nativeQuestionReply(e.input)) this.enqueue(c.sessionId, () => this.setLive(c.sessionId, e.receivedAt, e.input as string, false))
    }
  }

  // ── head ──────────────────────────────────────────────────────────────────────────────────────────────────
  /** Create / refresh the head from the sessions row (the hub's session row is authoritative for every mirrored field). */
  private async upsertHead(sessionId: string, patch: { lastTurnAt?: number | undefined; lastEventSeq?: number | undefined; digestState?: 'fresh' | 'stale' | 'degraded' | undefined; rolling?: string | undefined; topics?: string[] | undefined; clearLive?: boolean | undefined } = {}): Promise<void> {
    await this.d.db.query(
      `INSERT INTO session_digest_head AS h (session_id, agent_id, device_id, engine_ref, cwd, title, started_by, task_id, project_id, privacy, state, turn_count, last_turn_at, last_event_seq, digest_state, rolling_summary, topics)
       SELECT s.id, s.agent_id, s.device_id, s.engine_ref, s.cwd, s.title, s.started_by, s.task_id, s.project_id, s.privacy, s.state, s.turn_count, $2::bigint, COALESCE($3::bigint, 0), COALESCE($4::text, 'fresh'), $5::text, $6::jsonb
         FROM sessions s WHERE s.id = $1 FOR SHARE
       ON CONFLICT (session_id) DO UPDATE SET
         agent_id = EXCLUDED.agent_id, device_id = EXCLUDED.device_id, engine_ref = EXCLUDED.engine_ref, cwd = EXCLUDED.cwd, title = EXCLUDED.title, started_by = EXCLUDED.started_by,
         task_id = EXCLUDED.task_id, project_id = EXCLUDED.project_id, privacy = EXCLUDED.privacy, state = EXCLUDED.state, turn_count = GREATEST(h.turn_count, EXCLUDED.turn_count),
         last_turn_at = CASE WHEN $2::bigint IS NULL THEN h.last_turn_at ELSE GREATEST(COALESCE(h.last_turn_at, 0), $2::bigint) END,
         last_event_seq = CASE WHEN $3::bigint IS NULL THEN h.last_event_seq ELSE GREATEST(h.last_event_seq, $3::bigint) END,
         digest_state = COALESCE($4::text, h.digest_state), rolling_summary = COALESCE($5::text, h.rolling_summary), topics = COALESCE($6::jsonb, h.topics),
         live_query = CASE WHEN $7::boolean THEN NULL ELSE h.live_query END, live_since = CASE WHEN $7::boolean THEN NULL ELSE h.live_since END`,
      [sessionId, patch.lastTurnAt ?? null, patch.lastEventSeq ?? null, patch.digestState ?? null, patch.rolling ?? null, patch.topics ? JSON.stringify(patch.topics) : null, patch.clearLive === true])
  }

  /** Head follows the session row; a session turning private/sensitive loses the text it already had in the digest. */
  private async mirrorHead(sessionId: string, privacy: string): Promise<void> {
    if (privacy !== 'normal') await this.stripText(sessionId)
    await this.upsertHead(sessionId)
  }
  private async stripText(sessionId: string): Promise<void> {
    await this.d.db.query(
      `UPDATE session_digest_entry SET query_text=NULL, query_summary=NULL, reply_text='', reply_summary=NULL, reply_len=0, files_touched=NULL, fts_tokens='', redacted=false
        WHERE session_id=$1 AND (query_text IS NOT NULL OR reply_text <> '' OR query_summary IS NOT NULL OR reply_summary IS NOT NULL OR files_touched IS NOT NULL)`, [sessionId])
    await this.d.db.query(`UPDATE session_digest_head SET live_query=NULL, rolling_summary=NULL, topics=NULL WHERE session_id=$1`, [sessionId])
  }

  private async setLive(sessionId: string, since: number, query: string | undefined, resetSince: boolean): Promise<void> {
    const s = await this.d.store.getRow(sessionId)
    if (!s || s.kind === 'ask-fork' || s.worker === true) return
    await this.upsertHead(sessionId)
    const q = query === undefined ? null : truncateText(scrubText(query).text, L.querySummary)
    await this.d.db.query(
      `UPDATE session_digest_head h SET live_since = CASE WHEN $4::boolean THEN $2::bigint ELSE COALESCE(h.live_since, $2::bigint) END,
              live_query = CASE WHEN s.privacy = 'normal' THEN COALESCE($3::text, h.live_query) ELSE NULL END
         FROM sessions s WHERE h.session_id = $1 AND s.id = h.session_id`, [sessionId, since, q, resetSince])
  }

  /** Heads for sessions that predate the digest feature (boot). */
  async backfillHeads(): Promise<number> {
    const r = await this.d.db.query(
      `INSERT INTO session_digest_head (session_id, agent_id, device_id, engine_ref, cwd, title, started_by, task_id, project_id, privacy, state, turn_count)
       SELECT s.id, s.agent_id, s.device_id, s.engine_ref, s.cwd, s.title, s.started_by, s.task_id, s.project_id, s.privacy, s.state, s.turn_count FROM sessions s WHERE s.kind = 'normal' AND s.worker = false ON CONFLICT DO NOTHING`)
    await this.d.db.query(
      `UPDATE session_digest_head h SET project_id = s.project_id FROM sessions s WHERE h.session_id = s.id AND h.project_id IS DISTINCT FROM s.project_id`)
    return r.rowCount ?? 0
  }

  // ── building entries (shared by capture / push / pull) ────────────────────────────────────────────────────
  private async build(privacy: string, raw: RawEntry): Promise<BuiltEntry> {
    const base: BuiltEntry = {
      turn: raw.turn, source: raw.source, queryOrigin: raw.queryOrigin ? raw.queryOrigin.slice(0, 200) : null, queryText: null, querySummary: null, replyText: '', replySummary: null,
      replyLen: 0, replyTruncated: false, outcome: raw.outcome, filesTouched: null, toolsUsed: raw.toolsUsed ?? null, startedAt: raw.startedAt ?? null, endedAt: raw.endedAt ?? null,
      tokens: raw.tokens ?? null, turnRef: raw.turnRef ?? null, redacted: false, ftsTokens: '', degraded: false,
    }
    if (privacy !== 'normal') return base                       // metadata only: outcome, times, tool counts
    let redacted = false
    const clean = (s: string): string => { const r = scrubText(s); if (r.changed) redacted = true; return r.text }
    const q = clean(raw.queryText ?? '')
    const rt = clean(raw.replyText ?? '')
    const qCap = headTail(q, L.queryText, 0.3)
    const rCap = headTail(rt, L.replyText, 0.2)
    const qs = raw.querySummary !== undefined ? { text: truncateText(clean(raw.querySummary), L.querySummary), degraded: false } : await this.worker.run(q, L.querySummary)
    const rs = raw.replySummary !== undefined ? { text: truncateText(clean(raw.replySummary), L.replySummary), degraded: false }
      : rt === '' ? { text: raw.filesTouched && raw.filesTouched.total > 0 ? `(no text reply; touched ${String(raw.filesTouched.total)} file(s))` : '(no text reply)', degraded: false } : await this.worker.run(rt, L.replySummary)
    base.queryText = q === '' ? null : qCap.text
    base.querySummary = qs.text === '' ? null : qs.text
    base.replyText = rCap.text
    base.replySummary = rs.text
    base.replyLen = Math.max(raw.replyLen ?? rt.length, rt.length)
    base.replyTruncated = (raw.replyTruncated ?? false) || rCap.truncated || base.replyLen > rCap.text.length
    base.filesTouched = raw.filesTouched ? { paths: raw.filesTouched.paths.slice(0, 20).map((p) => clean(p).slice(0, 4_096)), total: raw.filesTouched.total } : null
    base.redacted = redacted
    base.degraded = qs.degraded || rs.degraded
    base.ftsTokens = this.d.tokenize ? segmentMixed(this.d.tokenize, `${base.queryText ?? ''}\n${base.replyText}`) : ''
    return base
  }

  private async insertEntry(sessionId: string, e: BuiltEntry): Promise<boolean> {
    const r = await this.d.db.query(
      `INSERT INTO session_digest_entry (session_id, turn, turn_ref, query_origin, query_text, query_summary, reply_text, reply_summary, reply_len, reply_truncated, outcome,
                                         files_touched, tools_used, started_at, ended_at, tokens, redacted, source, fts_tokens)
       VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16::jsonb,$17,$18,$19) ON CONFLICT (session_id, turn) DO NOTHING`,
      [sessionId, e.turn, e.turnRef === null ? null : JSON.stringify(e.turnRef), e.queryOrigin, e.queryText, e.querySummary, e.replyText, e.replySummary, e.replyLen, e.replyTruncated, e.outcome,
        e.filesTouched ? JSON.stringify(e.filesTouched) : null, e.toolsUsed ? JSON.stringify(e.toolsUsed) : null, e.startedAt, e.endedAt, e.tokens ? JSON.stringify(e.tokens) : null, e.redacted, e.source, e.ftsTokens])
    return (r.rowCount ?? 0) > 0
  }

  // ── capture (turn_ended) ──────────────────────────────────────────────────────────────────────────────────
  private async capture(sessionId: string, endSeq: number): Promise<void> {
    const s = await this.d.store.getRow(sessionId)
    if (!s || s.kind === 'ask-fork' || s.worker === true) return
    const prev = (await this.d.db.query<{ seq: number | null }>(
      `SELECT max(seq) AS seq FROM session_events WHERE session_id=$1 AND seq < $2 AND kind='turn_ended' AND agent_path='[]'::jsonb`, [sessionId, endSeq])).rows[0]?.seq ?? 0
    const fold = new TurnFold()
    let after = prev
    for (;;) {
      const page = (await this.d.db.query<{ seq: number; kind: string; payload: Record<string, unknown>; received_at: number }>(
        `SELECT seq, kind, payload, received_at FROM session_events WHERE session_id=$1 AND seq > $2 AND seq <= $3 AND agent_path='[]'::jsonb ORDER BY seq ASC LIMIT 2000`, [sessionId, after, endSeq])).rows
      for (const r of page) fold.feed({ seq: r.seq, kind: r.kind, payload: r.payload, agentPath: [], receivedAt: r.received_at } satisfies TurnEvent)
      if (page.length < 2000) break
      after = page[page.length - 1]?.seq ?? endSeq
    }
    const f = fold.result()
    if (!f || !f.hasContent) { this.stats.skipped++; await this.upsertHead(sessionId, { clearLive: true }); return }
    const ordinal = f.explicitTurn ?? ((await this.d.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM session_events WHERE session_id=$1 AND kind='turn_ended' AND agent_path='[]'::jsonb AND seq <= $2`, [sessionId, endSeq])).rows[0]?.n ?? 1) - 1
    const entry = await this.build(s.privacy, {
      turn: ordinal, source: 'live', queryOrigin: f.queryOrigin, queryText: f.queryText, replyText: f.reply?.text ?? '', replyLen: f.reply?.len ?? 0, replyTruncated: f.reply?.truncated ?? false,
      outcome: f.outcome, filesTouched: f.files.total > 0 ? f.files : undefined, toolsUsed: Object.keys(f.toolsUsed).length > 0 ? f.toolsUsed : undefined,
      startedAt: f.startedAt, endedAt: f.endedAt, turnRef: Object.fromEntries(Object.entries(f.turnRef).filter(([, v]) => v !== undefined)),
    })
    const inserted = await this.insertEntry(sessionId, entry)
    if (entry.degraded) this.stats.degraded++
    const rolling = s.privacy === 'normal' ? await this.computeRollingSummary(sessionId) : undefined
    await this.upsertHead(sessionId, { lastTurnAt: f.endedAt ?? this.now(), lastEventSeq: endSeq, ...(rolling !== undefined ? { rolling } : {}), ...(entry.degraded ? { digestState: 'degraded' as const } : {}), clearLive: true })
    if (!inserted) { this.stats.duplicates++; return }
    this.stats.captured++
    this.emitEntry(s, entry)
  }

  /**
   * Deterministic zero-cost rolling summary of a session (kept in `session_digest_head.rolling_summary`):
   * initial goal + touched files + error count + latest outcome/conclusion, bounded by `LIMITS.digest.rollingSummary`.
   */
  private async computeRollingSummary(sessionId: string): Promise<string | undefined> {
    const rows = (await this.d.db.query<{ turn: number; query_summary: string | null; reply_summary: string | null; outcome: string; files_touched: { paths?: string[] } | null }>(
      `SELECT turn, query_summary, reply_summary, outcome, files_touched FROM session_digest_entry WHERE session_id=$1 ORDER BY turn ASC LIMIT 200`,
      [sessionId],
    )).rows
    if (rows.length === 0) return undefined
    const first = rows[0]!
    const last = rows[rows.length - 1]!
    const files = new Set<string>()
    let failed = 0
    for (const r of rows) {
      if (r.outcome === 'failed' || r.outcome === 'stopped' || r.outcome === 'interrupted') failed++
      const ps = r.files_touched?.paths
      if (Array.isArray(ps)) for (const p of ps) if (typeof p === 'string' && p.trim() !== '') files.add(p.trim())
    }
    const parts: string[] = []
    if (first.query_summary) parts.push(`初始目标：${compressText(first.query_summary, 260)}`)
    if (rows.length > 1 && last.query_summary && last.query_summary !== first.query_summary) {
      parts.push(`最近轮次（第 ${String(rows.length)} 轮）请求：${compressText(last.query_summary, 220)}`)
    }
    if (last.reply_summary) parts.push(`最新结果（${last.outcome}）：${compressText(last.reply_summary, 520)}`)
    if (files.size > 0) {
      const list = [...files]
      parts.push(`改动文件（${String(list.length)}）：${list.slice(0, 8).join('、')}${list.length > 8 ? ` 等共 ${String(list.length)} 个` : ''}`)
    }
    if (failed > 0) parts.push(`含 ${String(failed)} 轮异常/中断`)
    if (parts.length === 0) return undefined
    return compressText(parts.join('｜'), L.rollingSummary, 0.5)
  }

  private emitEntry(s: SessionRow, e: BuiltEntry): void {
    try {
      this.d.onEntry?.({ sessionId: s.id, turn: e.turn, outcome: e.outcome, querySummary: e.querySummary, replySummary: e.replySummary, endedAt: e.endedAt ?? this.now(), agentId: s.agent_id, deviceId: s.device_id, startedBy: s.started_by, taskId: s.task_id, privacy: s.privacy, ...(e.turnRef && typeof e.turnRef === 'object' ? { fromSeq: (e.turnRef as {fromSeq?:number}).fromSeq, toSeq: (e.turnRef as {toSeq?:number}).toSeq } : {}) })
    } catch (err) { this.d.log.error({ err: (err as Error).message }, 'digest onEntry listener failed') }
  }

  // ── push / pull (device -> hub) ───────────────────────────────────────────────────────────────────────────
  /** `core.digest.push`: only the device's own sessions; the hub's session row decides privacy; duplicates (session, turn) are ignored. Returns the number of NEW entries. */
  async push(deviceId: string, p: ParamsOf<'core.digest.push'>): Promise<number> {
    const bySession = new Map<string, DigestEntry[]>()
    for (const e of p.entries) { const l = bySession.get(e.sessionId) ?? []; l.push(e); bySession.set(e.sessionId, l) }
    if (p.head && !bySession.has(p.head.sessionId)) bySession.set(p.head.sessionId, [])
    let accepted = 0
    for (const [sessionId, entries] of bySession) {
      await this.d.store.requireOwned(deviceId, sessionId)
      accepted += await this.lane.run(sessionId, async () => {
        const s = await this.d.store.require(sessionId)
        const n = await this.ingest(s, entries, 'push')
        const h = p.head?.sessionId === sessionId ? p.head : undefined
        const maxSeq = Math.max(h?.lastEventSeq ?? 0, ...entries.map((e) => (e.turnRef as { toSeq?: number } | undefined)?.toSeq ?? 0))
        const maxEnd = Math.max(0, ...entries.map((e) => e.endedAt ?? 0))
        await this.upsertHead(sessionId, {
          ...(maxSeq > 0 ? { lastEventSeq: maxSeq } : {}), ...(maxEnd > 0 ? { lastTurnAt: maxEnd } : {}),
          digestState: h?.digestState ?? (n.inserted > 0 ? 'degraded' : undefined),
          ...(h?.rollingSummary !== undefined && s.privacy === 'normal' ? { rolling: truncateText(scrubText(h.rollingSummary).text, L.rollingSummary) } : {}),
          ...(h?.topics !== undefined && s.privacy === 'normal' ? { topics: h.topics.map((t) => scrubText(t).text.slice(0, 100)).slice(0, 8) } : {}),
        })
        return n.inserted
      })
    }
    return accepted
  }

  private async ingest(s: SessionRow, entries: DigestEntry[], source: 'push' | 'pull'): Promise<{ inserted: number }> {
    let inserted = 0
    for (const e of entries) {
      const built = await this.build(s.privacy, {
        turn: e.turn, source, queryOrigin: e.queryOrigin, queryText: e.queryText, querySummary: e.querySummary, replyText: e.replyText, replySummary: e.replySummary, replyLen: e.replyLen,
        replyTruncated: e.replyTruncated, outcome: e.outcome, filesTouched: e.filesTouched, toolsUsed: e.toolsUsed, startedAt: e.startedAt, endedAt: e.endedAt, tokens: e.tokens, turnRef: e.turnRef,
      })
      if (await this.insertEntry(s.id, built)) inserted++
      else this.stats.duplicates++
    }
    return { inserted }
  }

  /** Hub-initiated back-fill (`node.session.digest_pull`): degraded while pulling, fresh once the device reports `hasMore:false`. Returns the number of new entries. */
  async pullFromDevice(sessionId: string): Promise<number> {
    return this.pulls.run(sessionId, () => this.pullPages(sessionId))
  }

  private async pullPages(sessionId: string): Promise<number> {
    const call = this.d.callDevice
    if (!call) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'digest pull is not wired')
    const s = await this.d.store.require(sessionId)
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    await this.lane.run(sessionId, () => this.upsertHead(sessionId, { digestState: 'degraded' }))
    let total = 0
    for (let guard = 0; guard < 100; guard++) {
      const since = (await this.d.db.query<{ device_digest_seq: number }>('SELECT device_digest_seq FROM session_digest_head WHERE session_id=$1', [sessionId])).rows[0]?.device_digest_seq ?? 0
      const r = await call(s.device_id, { sessionId, sinceSeq: since, limit: 200 })
      const wrong = r.entries.find((e) => e.sessionId !== sessionId)
      if (wrong) throw new ProtocolError('E_VALIDATION', 'digest_pull returned an entry for another session')
      total += await this.lane.run(sessionId, async () => {
        const n = await this.ingest(await this.d.store.require(sessionId), r.entries, 'pull')
        const maxEnd = Math.max(0, ...r.entries.map((e) => e.endedAt ?? 0))
        if (r.throughSeq < since || (r.hasMore && r.throughSeq <= since)) throw new ProtocolError('E_VALIDATION', 'digest_pull cursor did not advance')
        // Advance only after ingest; a crash before this write safely repeats the page.
        await this.d.db.query('UPDATE session_digest_head SET device_digest_seq=$2 WHERE session_id=$1', [sessionId, r.throughSeq])
        await this.upsertHead(sessionId, { ...(maxEnd > 0 ? { lastTurnAt: maxEnd } : {}), ...(r.hasMore ? {} : { digestState: 'fresh' as const }) })
        return n.inserted
      })
      if (!r.hasMore || r.throughSeq <= since) break
    }
    return total
  }

  /** "Forget this session's digest" (design §3.4): physically deletes entries and head. */
  async forget(sessionId: string): Promise<{ entries: number }> {
    return this.lane.run(sessionId, async () => {
      const e = await this.d.db.query(`DELETE FROM session_digest_entry WHERE session_id=$1`, [sessionId])
      await this.d.db.query(`DELETE FROM session_digest_head WHERE session_id=$1`, [sessionId])
      return { entries: e.rowCount ?? 0 }
    })
  }

  // ── reads ─────────────────────────────────────────────────────────────────────────────────────────────────
  private freshness(h: HeadRow): Freshness {
    const now = this.now()
    const asOf = h.last_turn_at
    const live = h.s_state === 'running' || h.turn_active
    const off = h.device_id ? this.d.offlineSince?.(h.device_id) : undefined
    const thr = this.d.offlineDegradedMs ?? 600_000
    const liveInfo = live ? { query: h.live_query, sinceMs: h.live_since !== null ? Math.max(0, now - h.live_since) : 0 } : null
    if (off !== undefined && now - off >= thr) return { state: 'degraded', reason: 'device_offline', asOf, live: liveInfo }
    if (h.digest_state === 'degraded') return { state: 'degraded', reason: 'backfill_or_summary', asOf, live: liveInfo }
    if (live) return { state: 'stale', reason: 'turn_running', asOf, live: liveInfo }
    return { state: 'fresh', asOf, live: null }
  }

  private headView(h: HeadRow): HeadView {
    const priv = h.privacy !== 'normal'
    return {
      sessionId: h.session_id, agentId: h.agent_id, deviceId: h.device_id, engineRef: h.engine_ref, cwd: h.cwd, title: h.title, startedBy: h.started_by, taskId: h.task_id, projectId: h.project_id,
      privacy: h.privacy, state: h.s_state, turnCount: h.turn_count, rollingSummary: priv ? null : h.rolling_summary, topics: priv ? null : h.topics, lastTurnAt: h.last_turn_at,
      lastEventSeq: h.last_event_seq, digestState: h.digest_state, freshness: this.freshness(priv ? { ...h, live_query: null } : h),
    }
  }

  private entryView(r: EntryRow, detail: 'entries' | 'full'): EntryView {
    const v: EntryView = {
      id: r.id, sessionId: r.session_id, turn: r.turn, queryOrigin: r.query_origin, querySummary: r.query_summary, replySummary: r.reply_summary, outcome: r.outcome,
      startedAt: r.started_at, endedAt: r.ended_at, filesTouched: r.files_touched, toolsUsed: r.tools_used, redacted: r.redacted, source: r.source,
    }
    if (detail === 'full') { v.queryText = r.query_text; v.replyText = r.reply_text; v.replyLen = r.reply_len; v.replyTruncated = r.reply_truncated }
    if (r.snippet !== undefined) v.snippet = r.snippet
    if (r.rank !== undefined) v.rank = r.rank
    return v
  }

  private headSql(q: DigestQuery, args: unknown[]): string {
    const w: string[] = [q.session ? `s.kind = 'normal'` : `s.kind = 'normal' AND s.worker = false`]
    const add = (sql: string, v: unknown): void => { args.push(v); w.push(sql.replace('?', `$${String(args.length)}`)) }
    if (q.session) add('h.session_id = ?', q.session)
    if (q.agent) add('h.agent_id = ?', q.agent)
    if (q.device) add('h.device_id = ?', q.device)
    if (q.task) add('h.task_id = ?', q.task)
    if (q.project) add('h.project_id = ?', q.project)
    if (q.excludeProjects && q.excludeProjects.length > 0) {
      args.push(q.excludeProjects)
      w.push(`(h.project_id IS NULL OR NOT (h.project_id = ANY($${String(args.length)}::text[])))`)
    }
    if (q.excludeSessions && q.excludeSessions.length > 0) {
      args.push(q.excludeSessions)
      w.push(`NOT (h.session_id = ANY($${String(args.length)}::text[]))`)
    }
    if (q.cwd) add(`h.cwd LIKE ? ESCAPE '\\'`, likeEscape(q.cwd) + '%')
    if (q.state) add('s.state = ?', q.state)
    return w.join(' AND ')
  }
  private static readonly HEAD_COLS = `h.session_id, h.agent_id, h.device_id, h.engine_ref, h.cwd, h.title, h.started_by, h.task_id, h.project_id, h.privacy, h.state, h.turn_count, h.rolling_summary, h.topics,
    h.last_turn_at, h.last_event_seq, h.digest_state, h.live_query, h.live_since, s.state AS s_state, s.turn_active, s.last_at AS s_last_at`

  /** Heads (+ entries) by filters; with `q` it is a full-text search over the entries' query/reply text (private sessions never match). */
  async query(q: DigestQuery): Promise<DigestResult> {
    const limit = Math.min(Math.max(1, q.limit), 50)
    const per = Math.min(Math.max(1, q.entriesPerSession ?? (q.detail === 'full' ? 5 : 3)), 20)
    let heads: HeadRow[]
    let entries = new Map<string, EntryRow[]>()
    let mode: 'fts' | 'substring' | undefined
    if (q.q !== undefined && q.q.trim() !== '') {
      const hits = await this.search(q, limit)
      mode = hits.mode
      const order: string[] = []
      for (const r of hits.rows) { const l = entries.get(r.session_id); if (!l) { if (order.length >= limit) continue; order.push(r.session_id); entries.set(r.session_id, [r]) } else if (l.length < per) l.push(r) }
      if (order.length === 0) return { items: [], asOf: this.now(), stale: [], mode }
      const args: unknown[] = []
      const where = this.headSql({ ...q, session: undefined, agent: undefined, device: undefined, task: undefined, cwd: undefined, state: undefined }, args)
      args.push(order)
      const rows = (await this.d.db.query<HeadRow>(`SELECT ${DigestService.HEAD_COLS} FROM session_digest_head h JOIN sessions s ON s.id = h.session_id WHERE ${where} AND h.session_id = ANY($${String(args.length)}::text[])`, args)).rows
      const byId = new Map(rows.map((r) => [r.session_id, r]))
      heads = order.map((id) => byId.get(id)).filter((x): x is HeadRow => x !== undefined)
    } else {
      const args: unknown[] = []
      let where = this.headSql(q, args)
      if (q.since !== undefined) { args.push(q.since); where += ` AND COALESCE(h.last_turn_at, s.last_at) >= $${String(args.length)}` }
      args.push(limit)
      heads = (await this.d.db.query<HeadRow>(
        `SELECT ${DigestService.HEAD_COLS} FROM session_digest_head h JOIN sessions s ON s.id = h.session_id WHERE ${where} ORDER BY COALESCE(h.last_turn_at, s.last_at) DESC, h.session_id LIMIT $${String(args.length)}`, args)).rows
      if (q.detail !== 'head' && heads.length > 0) {
        const ids = heads.filter((h) => h.privacy !== 'private').map((h) => h.session_id)
        const rows = ids.length === 0 ? [] : (await this.d.db.query<EntryRow>(
          `SELECT * FROM (SELECT ${ENTRY_COLS}, row_number() OVER (PARTITION BY e.session_id ORDER BY e.turn DESC) AS rn FROM session_digest_entry e WHERE e.session_id = ANY($1::text[])) t WHERE rn <= $2 ORDER BY session_id, turn DESC`,
          [ids, per])).rows
        entries = new Map()
        for (const r of rows) { const l = entries.get(r.session_id) ?? []; l.push(r); entries.set(r.session_id, l) }
      }
    }
    const detail: 'entries' | 'full' = q.detail === 'full' ? 'full' : 'entries'
    const items: DigestItem[] = heads.map((h) => ({
      head: this.headView(h), private: h.privacy === 'private',
      entries: q.detail === 'head' || h.privacy === 'private' ? [] : (entries.get(h.session_id) ?? []).map((r) => this.entryView(r, detail)),
    }))
    return { items, asOf: this.now(), stale: items.filter((i) => i.head.freshness.state !== 'fresh').map((i) => i.head.sessionId), ...(mode ? { mode } : {}) }
  }

  private async search(q: DigestQuery, limit: number): Promise<{ rows: EntryRow[]; mode: 'fts' | 'substring' }> {
    const text = (q.q ?? '').trim()
    const words = this.d.tokenize ? segmentMixed(this.d.tokenize, text).trim() : ''
    const args: unknown[] = [words !== '' ? words : text]
    const where = this.headSql(q, args) + ` AND h.privacy = 'normal'`
    let extra = ''
    if (q.since !== undefined) { args.push(q.since); extra = ` AND COALESCE(e.ended_at, 0) >= $${String(args.length)}` }
    args.push(limit * 20)
    const fts = (await this.d.db.query<EntryRow>(
      `SELECT ${ENTRY_COLS}, ts_rank(e.fts, query)::float8 AS rank, ts_headline('simple', coalesce(e.reply_text, ''), query, 'MaxWords=24, MinWords=8, ShortWord=0') AS snippet
         FROM session_digest_entry e JOIN session_digest_head h ON h.session_id = e.session_id JOIN sessions s ON s.id = e.session_id, plainto_tsquery('simple', $1) AS query
        WHERE e.fts @@ query AND ${where}${extra} ORDER BY rank DESC, e.ended_at DESC NULLS LAST LIMIT $${String(args.length)}`, args)).rows
    if (fts.length > 0) return { rows: fts, mode: 'fts' }
    // fallback: a CJK fragment the segmenter did not produce as a word (or no tokenizer): case-insensitive substring
    const sargs: unknown[] = ['%' + likeEscape(text) + '%']
    const swhere = this.headSql(q, sargs) + ` AND h.privacy = 'normal'`
    let sextra = ''
    if (q.since !== undefined) { sargs.push(q.since); sextra = ` AND COALESCE(e.ended_at, 0) >= $${String(sargs.length)}` }
    sargs.push(limit * 20)
    const sub = (await this.d.db.query<EntryRow>(
      `SELECT ${ENTRY_COLS} FROM session_digest_entry e JOIN session_digest_head h ON h.session_id = e.session_id JOIN sessions s ON s.id = e.session_id
        WHERE (e.reply_text ILIKE $1 ESCAPE '\\' OR e.query_text ILIKE $1 ESCAPE '\\' OR e.reply_summary ILIKE $1 ESCAPE '\\' OR e.query_summary ILIKE $1 ESCAPE '\\') AND ${swhere}${sextra}
        ORDER BY e.ended_at DESC NULLS LAST LIMIT $${String(sargs.length)}`, sargs)).rows
    const lower = text.toLowerCase()
    return { rows: sub.map((r) => ({ ...r, snippet: snippetOf(r.reply_text ?? r.reply_summary ?? '', lower) })), mode: 'substring' }
  }

  /** One session: head + its entries (newest first, paged by `beforeTurn`). Full text; private sessions have none stored. */
  async forSession(sessionId: string, o: { limit?: number; beforeTurn?: number } = {}): Promise<{ head: HeadView; entries: EntryView[]; nextBeforeTurn: number | null; private: boolean }> {
    await this.d.store.require(sessionId)
    await this.lane.run(sessionId, () => this.upsertHead(sessionId))
    const hr = (await this.d.db.query<HeadRow>(`SELECT ${DigestService.HEAD_COLS} FROM session_digest_head h JOIN sessions s ON s.id = h.session_id WHERE h.session_id = $1`, [sessionId])).rows[0]
    if (!hr) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
    const limit = Math.min(Math.max(1, o.limit ?? 20), 100)
    const isPrivate = hr.privacy === 'private'
    const rows = isPrivate ? [] : (await this.d.db.query<EntryRow>(
      `SELECT ${ENTRY_COLS} FROM session_digest_entry e WHERE e.session_id = $1 AND ($2::int IS NULL OR e.turn < $2::int) ORDER BY e.turn DESC LIMIT $3`, [sessionId, o.beforeTurn ?? null, limit + 1])).rows
    const page = rows.slice(0, limit)
    return { head: this.headView(hr), entries: page.map((r) => this.entryView(r, 'full')), nextBeforeTurn: rows.length > limit ? (page[page.length - 1]?.turn ?? null) : null, private: isPrivate }
  }
}

function snippetOf(text: string, lowerNeedle: string): string {
  const i = text.toLowerCase().indexOf(lowerNeedle)
  if (i < 0) return text.slice(0, 120)
  return text.slice(Math.max(0, i - 40), i + lowerNeedle.length + 80)
}
