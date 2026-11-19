/**
 * Session + timeline store. Own work; recovery semantics from Agents-Anywhere docs/api/realtime.md + session-cache.md and
 * deepseek-harness session-projection (snapshot + asOfSeq), re-implemented on Postgres.
 *
 * Invariants
 *  - `session_events.seq` is assigned by the hub inside the append transaction while holding the session row lock (FOR UPDATE) => gapless, strictly
 *    increasing per session; `sessions.last_seq` is updated in the same transaction, so `last_seq = N` implies every event <= N is committed & visible.
 *  - Events are published to live subscribers only AFTER commit ("durable before visible").
 *  - Appends are idempotent by source triple (stream, seq, index): a replay after a reconnect is counted as `duplicates` and stored once.
 *  - Reads (snapshot / after / history) run in one REPEATABLE READ READ ONLY transaction so the watermark and the rows agree.
 */
import { ProtocolError, LIMITS, QUEUE_LIMIT, formatCursor, type SessionEvent, type SessionEventDraft, type SessionMeta, type SessionQueueState,
  type SnapshotResponse, type EventsAfterResponse, type SnapshotRequiredReason, type JsonValue, type PendingRequestSummary } from '@anywhereai/protocol'
import type { Db, Tx } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { KeyedQueue } from '../util/sync.ts'
import { newId } from '../util/ids.ts'
import { rowToEvent, rowToMeta, sourceKey, splitDraft, type EventRow, type SessionRow } from './rows.ts'
import { applyEvent, deriveState, type DerivedState } from './derive.ts'

export interface CommitInfo { sessionId: string; events: SessionEvent[]; meta: SessionMeta }
export interface StoreListener {
  onEvents?(c: CommitInfo): void
  onMeta?(meta: SessionMeta): void
  onQueue?(q: SessionQueueState): void
  onReset?(sessionId: string, resetSeq: number): void
}

export interface StoreConfig { catchupMaxEvents: number; now?: () => number }

export interface AppendResult { lastSeq: number; accepted: number; duplicates: number }

export interface SessionListFilter { deviceId?: string | undefined; agentId?: string | undefined; state?: string | undefined; includeHidden?: boolean | undefined; limit: number; before?: number | undefined }

const SESSION_COLS = `id, agent_id, device_id, title, cwd, engine_ref, state, started_by, writes, task_id, queued_count, privacy, kind, parent_session_id,
  turn_count, turn_active, last_seq, reset_seq, last_source, pending_requests, queue, queue_revision, created_at, last_at`

export class SessionStore {
  private readonly lanes = new KeyedQueue()
  private readonly listeners = new Set<StoreListener>()
  private readonly now: () => number
  readonly stats = { appended: 0, duplicates: 0, appendBatches: 0 }

  readonly db: Db
  readonly log: Log
  readonly cfg: StoreConfig
  constructor(db: Db, log: Log, cfg: StoreConfig) { this.db = db; this.log = log; this.cfg = cfg; this.now = cfg.now ?? Date.now }

  addListener(l: StoreListener): () => void { this.listeners.add(l); return () => this.listeners.delete(l) }
  private emit<K extends keyof StoreListener>(k: K, ...args: Parameters<NonNullable<StoreListener[K]>>): void {
    for (const l of this.listeners) {
      try { (l[k] as ((...a: unknown[]) => void) | undefined)?.(...args) } catch (e) { this.log.error({ err: (e as Error).message, hook: k }, 'store listener failed') }
    }
  }
  get laneCount(): number { return this.lanes.size }

  // ── sessions ────────────────────────────────────────────────────────────────────────────────────────────────
  async getRow(id: string, q?: Tx): Promise<SessionRow | undefined> {
    const r = q ? await q.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1`, [id]) : await this.db.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1`, [id])
    return r.rows[0]
  }
  async getMeta(id: string): Promise<SessionMeta | undefined> { const r = await this.getRow(id); return r ? rowToMeta(r) : undefined }

  /** Row the caller may see/act on; a session owned by another device is reported as not found (no existence leak to devices). */
  async requireOwned(deviceId: string, sessionId: string, c?: Tx): Promise<SessionRow> {
    const r = await this.getRow(sessionId, c)
    if (!r || r.device_id !== deviceId) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
    return r
  }
  async require(sessionId: string): Promise<SessionRow> {
    const r = await this.getRow(sessionId)
    if (!r) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
    return r
  }

  /** Create/update a session reported by its device. State is derived by the hub; only an explicit device-side `archived` is honoured. */
  async upsertSession(deviceId: string, m: SessionMeta, leases?: { acquire(c: Tx, deviceId: string, cwd: string, sessionId: string, title: string): Promise<void>; release(c: Tx, sessionId: string, reason: string): Promise<void> }): Promise<SessionMeta> {
    const t = this.now()
    const out = await this.lanes.run(m.id, () => this.db.tx(async (c) => {
      const cur = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [m.id])).rows[0]
      if (cur && cur.device_id !== deviceId) throw new ProtocolError('E_SESSION_BOUND_ELSEWHERE', 'session belongs to another device')
      const wantWrites = m.writes && m.cwd !== undefined
      if (!cur) {
        await c.query(
          `INSERT INTO sessions(id, agent_id, device_id, title, cwd, engine_ref, state, started_by, writes, task_id, privacy, kind, parent_session_id, created_at, last_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,false,$9,$10,$11,$12,$13,$13)`,
          [m.id, m.agentId, deviceId, m.title, m.cwd ?? null, m.engineRef ?? null, m.state === 'archived' ? 'archived' : 'idle', m.startedBy, m.taskId ?? null,
            m.privacy ?? 'normal', m.kind ?? 'normal', m.parentSessionId ?? null, m.createdAt ?? t])
      } else {
        const archived = cur.state === 'archived' || m.state === 'archived'
        await c.query(
          `UPDATE sessions SET agent_id=$2, title=$3, cwd=COALESCE($4,cwd), engine_ref=COALESCE($5,engine_ref), task_id=COALESCE($6,task_id), privacy=$7,
                  state=$8, last_at=GREATEST(last_at,$9) WHERE id=$1`,
          [m.id, m.agentId, m.title, m.cwd ?? null, m.engineRef ?? null, m.taskId ?? null, m.privacy ?? cur.privacy,
            archived ? 'archived' : cur.state, m.lastAt ?? cur.last_at])
      }
      if (leases) {
        const archivedNow = (cur?.state === 'archived') || m.state === 'archived'
        if (wantWrites && !archivedNow) { await leases.acquire(c, deviceId, m.cwd as string, m.id, m.title); await c.query(`UPDATE sessions SET writes=true WHERE id=$1`, [m.id]) }
        else { await leases.release(c, m.id, archivedNow ? 'archived' : 'manual'); await c.query(`UPDATE sessions SET writes=false WHERE id=$1`, [m.id]) }
      }
      return rowToMeta((await this.getRow(m.id, c)) as SessionRow)
    }))
    this.emit('onMeta', out)
    return out
  }

  async list(f: SessionListFilter): Promise<{ sessions: SessionMeta[]; nextBefore: number | null }> {
    const where: string[] = []; const v: unknown[] = []
    const add = (sql: string, val: unknown) => { v.push(val); where.push(sql.replace('?', `$${v.length}`)) }
    if (f.deviceId) add('device_id = ?', f.deviceId)
    if (f.agentId) add('agent_id = ?', f.agentId)
    if (f.state) add('state = ?', f.state)
    if (!f.includeHidden) where.push(`kind = 'normal'`)
    if (f.before !== undefined) add('last_at < ?', f.before)
    v.push(f.limit + 1)
    const rows = (await this.db.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY last_at DESC, id LIMIT $${v.length}`, v)).rows
    const page = rows.slice(0, f.limit)
    return { sessions: page.map(rowToMeta), nextBefore: rows.length > f.limit ? (page[page.length - 1]?.last_at ?? null) : null }
  }

  /** Resume cursors the device needs after `core.hello` (what the hub already holds). */
  async cursorsFor(deviceId: string, max = 5_000): Promise<{ sessionId: string; lastSeq: number; lastSource?: NonNullable<SessionRow['last_source']> }[]> {
    const r = await this.db.query<{ id: string; last_seq: number; last_source: SessionRow['last_source'] }>(
      `SELECT id, last_seq, last_source FROM sessions WHERE device_id=$1 AND state <> 'archived' ORDER BY last_at DESC LIMIT $2`, [deviceId, max])
    return r.rows.map((x) => (x.last_source ? { sessionId: x.id, lastSeq: x.last_seq, lastSource: x.last_source } : { sessionId: x.id, lastSeq: x.last_seq }))
  }

  async archive(sessionId: string): Promise<SessionMeta> {
    const meta = await this.lanes.run(sessionId, () => this.db.tx(async (c) => {
      const r = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
      if (!r) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      await c.query(`UPDATE sessions SET state='archived', writes=false, turn_active=false WHERE id=$1`, [sessionId])
      await c.query(`UPDATE leases SET released_at=$2, release_reason='archived' WHERE session_id=$1 AND released_at IS NULL`, [sessionId, this.now()])
      return rowToMeta((await this.getRow(sessionId, c)) as SessionRow)
    }))
    this.emit('onMeta', meta)
    return meta
  }

  /** Drop the write lease mirror of a session (device released it) and clear `writes`. */
  async releaseWrites(sessionId: string, reason: string): Promise<SessionMeta> {
    const meta = await this.lanes.run(sessionId, () => this.db.tx(async (c) => {
      const r = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
      if (!r) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      await c.query(`UPDATE sessions SET writes=false WHERE id=$1`, [sessionId])
      await c.query(`UPDATE leases SET released_at=$2, release_reason=$3 WHERE session_id=$1 AND released_at IS NULL`, [sessionId, this.now(), reason])
      return rowToMeta((await this.getRow(sessionId, c)) as SessionRow)
    }))
    this.emit('onMeta', meta)
    return meta
  }

  // ── append ────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Idempotent append of a device batch. `deviceId = null` is for hub-generated events (no source, never deduped).
   * Returns after COMMIT; live fan-out happens afterwards, in seq order per session.
   */
  async append(deviceId: string | null, sessionId: string, drafts: SessionEventDraft[], raw?: JsonValue[]): Promise<AppendResult> {
    if (drafts.length === 0) throw new ProtocolError('E_VALIDATION', 'empty batch')
    if (drafts.length > LIMITS.maxBatchEvents) throw new ProtocolError('E_PAYLOAD_TOO_LARGE', 'batch too large', { max: LIMITS.maxBatchEvents })
    for (const d of drafts) if (d.sessionId !== sessionId) throw new ProtocolError('E_VALIDATION', 'event.sessionId does not match the batch sessionId')
    return this.lanes.run(sessionId, async () => {
      const t = this.now()
      const res = await this.db.tx(async (c) => {
        const cur = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
        if (!cur || (deviceId !== null && cur.device_id !== deviceId)) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
        if (cur.state === 'archived' && deviceId !== null) { /* late events of an archived session are still stored (history stays complete) */ }

        // 1) drop duplicates: already stored, or repeated inside this batch
        const seen = new Set<string>()
        const fresh: SessionEventDraft[] = []
        const keyed: { i: number; k: NonNullable<ReturnType<typeof sourceKey>> }[] = []
        drafts.forEach((d, i) => {
          const k = sourceKey(d.source)
          if (k) { const id = `${k.stream}\u0000${k.seq}\u0000${k.index}`; if (seen.has(id)) return; seen.add(id); keyed.push({ i, k }) }
          fresh.push(d)
        })
        let stored = new Set<string>()
        if (keyed.length > 0) {
          const q = await c.query<{ st: string; sq: number; ix: number }>(
            `SELECT e.source_stream AS st, e.source_seq AS sq, e.source_index AS ix
               FROM unnest($2::text[], $3::bigint[], $4::int[]) AS u(st, sq, ix)
               JOIN session_events e ON e.session_id=$1 AND e.source_stream=u.st AND e.source_seq=u.sq AND e.source_index=u.ix`,
            [sessionId, keyed.map((x) => x.k.stream), keyed.map((x) => x.k.seq), keyed.map((x) => x.k.index)])
          stored = new Set(q.rows.map((r) => `${r.st}\u0000${r.sq}\u0000${r.ix}`))
        }
        const toInsert = fresh.filter((d) => { const k = sourceKey(d.source); return !k || !stored.has(`${k.stream}\u0000${k.seq}\u0000${k.index}`) })
        const duplicates = drafts.length - toInsert.length
        if (toInsert.length === 0) return { cur, events: [] as SessionEvent[], duplicates, meta: rowToMeta(cur), accepted: 0 }

        // 2) assign seq + fold derived state
        const ds: DerivedState = { turnActive: cur.turn_active, turnCount: cur.turn_count, pending: [...cur.pending_requests] }
        let seq = cur.last_seq
        const events: SessionEvent[] = []
        const cols = { seq: [] as number[], ap: [] as string[], kind: [] as string[], payload: [] as string[], src: [] as (string | null)[], ss: [] as (string | null)[], sq: [] as (number | null)[], ix: [] as (number | null)[], ra: [] as number[] }
        for (const d of toInsert) {
          seq += 1
          const { payload, source } = splitDraft(d)
          const k = sourceKey(source)
          cols.seq.push(seq); cols.ap.push(JSON.stringify(d.agentPath)); cols.kind.push(d.kind); cols.payload.push(JSON.stringify(payload))
          cols.src.push(source ? JSON.stringify(source) : null); cols.ss.push(k ? k.stream : null); cols.sq.push(k ? k.seq : null); cols.ix.push(k ? k.index : null); cols.ra.push(d.receivedAt)
          applyEvent(ds, { kind: d.kind, agentPath: d.agentPath, requestId: (d as { requestId?: unknown }).requestId })
          events.push({ ...(d as object), seq } as unknown as SessionEvent)
        }
        await c.query(
          `INSERT INTO session_events(session_id, seq, agent_path, kind, payload, source, source_stream, source_seq, source_index, received_at)
           SELECT $1, u.seq, u.ap::jsonb, u.kind, u.payload::jsonb, u.src::jsonb, u.ss, u.sq, u.ix, u.ra
             FROM unnest($2::bigint[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::bigint[], $9::int[], $10::bigint[]) AS u(seq, ap, kind, payload, src, ss, sq, ix, ra)`,
          [sessionId, cols.seq, cols.ap, cols.kind, cols.payload, cols.src, cols.ss, cols.sq, cols.ix, cols.ra])
        if (raw && raw.length > 0) {
          await c.query(`INSERT INTO event_raw(session_id, received_at, payload) SELECT $1, $2, x::jsonb FROM unnest($3::text[]) AS x`, [sessionId, t, raw.map((r) => JSON.stringify(r))])
        }
        const lastSource = toInsert[toInsert.length - 1]?.source ?? cur.last_source
        const state = deriveState(cur.state, ds, cur.queued_count)
        await c.query(
          `UPDATE sessions SET last_seq=$2, last_at=GREATEST(last_at,$3), last_source=$4, turn_active=$5, turn_count=$6, pending_requests=$7, state=$8 WHERE id=$1`,
          [sessionId, seq, t, lastSource ? JSON.stringify(lastSource) : null, ds.turnActive, ds.turnCount, JSON.stringify(ds.pending), state])
        const meta = rowToMeta({ ...cur, last_seq: seq, last_at: Math.max(cur.last_at, t), turn_active: ds.turnActive, turn_count: ds.turnCount, pending_requests: ds.pending, state })
        return { cur, events, duplicates, meta, accepted: events.length }
      })
      this.stats.appendBatches++; this.stats.appended += res.accepted; this.stats.duplicates += res.duplicates
      if (res.events.length > 0) this.emit('onEvents', { sessionId, events: res.events, meta: res.meta })
      if (res.events.length > 0 && res.meta.state !== res.cur.state) this.emit('onMeta', res.meta)
      return { lastSeq: res.meta.lastSeq ?? res.cur.last_seq, accepted: res.accepted, duplicates: res.duplicates }
    })
  }

  // ── queue ─────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Device-pushed full queue state; the highest `revision` wins, older ones are ignored. Returns whether it was applied. */
  async setQueue(deviceId: string, q: SessionQueueState): Promise<boolean> {
    if (q.items.length > QUEUE_LIMIT) throw new ProtocolError('E_VALIDATION', 'queue exceeds limit', { limit: QUEUE_LIMIT })
    const applied = await this.lanes.run(q.sessionId, () => this.db.tx(async (c) => {
      const cur = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [q.sessionId])).rows[0]
      if (!cur || cur.device_id !== deviceId) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      if (q.revision <= cur.queue_revision) return null
      const ds: DerivedState = { turnActive: cur.turn_active, turnCount: cur.turn_count, pending: cur.pending_requests }
      const state = deriveState(cur.state, ds, q.items.length)
      await c.query(`UPDATE sessions SET queue=$2, queue_revision=$3, queued_count=$4, state=$5 WHERE id=$1`, [q.sessionId, JSON.stringify(q.items), q.revision, q.items.length, state])
      return rowToMeta({ ...cur, queued_count: q.items.length, state })
    }))
    if (!applied) return false
    this.emit('onQueue', q)
    this.emit('onMeta', applied)
    return true
  }

  queueOf(r: SessionRow): SessionQueueState { return { sessionId: r.id, revision: r.queue_revision, items: r.queue as SessionQueueState['items'] } }

  // ── reads ─────────────────────────────────────────────────────────────────────────────────────────────────────
  private readTx<T>(fn: (c: Tx) => Promise<T>): Promise<T> { return this.db.tx(fn, { isolation: 'REPEATABLE READ', readOnly: true }) }

  private async fetchAfter(c: Tx, sessionId: string, after: number, limit: number): Promise<EventRow[]> {
    return (await c.query<EventRow>(`SELECT seq, agent_path, payload, source, received_at FROM session_events WHERE session_id=$1 AND seq > $2 ORDER BY seq ASC LIMIT $3`, [sessionId, after, limit])).rows
  }

  /** `events.after(seq:N)`: catch-up. snapshotRequired only when recovery is impossible (cursor ahead / before reset / too many events). */
  async eventsAfter(sessionId: string, after: number, limit: number = LIMITS.defaultPageEvents): Promise<EventsAfterResponse> {
    const lim = Math.min(Math.max(1, limit), LIMITS.maxPageEvents)
    return this.readTx(async (c) => {
      const s = await this.getRow(sessionId, c)
      if (!s) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      const base = { sessionId, asOfSeq: s.last_seq, serverTime: this.now(), queue: this.queueOf(s) }
      const need = (reason: SnapshotRequiredReason): EventsAfterResponse => ({ ...base, events: [], nextCursor: formatCursor(after), hasMore: false, snapshotRequired: true, snapshotRequiredReason: reason })
      if (after > s.last_seq) return need('after_beyond_current')
      if (after < s.reset_seq) return need('before_reset')
      if (s.last_seq - after > this.cfg.catchupMaxEvents) return need('too_many_events')
      const rows = await this.fetchAfter(c, sessionId, after, lim + 1)
      const page = rows.slice(0, lim)
      const last = page[page.length - 1]?.seq ?? after
      return { ...base, events: page.map((r) => rowToEvent(sessionId, r)), nextCursor: formatCursor(last), hasMore: rows.length > lim, snapshotRequired: false }
    })
  }

  /** Latest window + watermark, all from one DB snapshot: every event with seq <= asOfSeq is reflected, none above it. */
  async snapshot(sessionId: string, limit: number = LIMITS.defaultPageEvents): Promise<SnapshotResponse> {
    const lim = Math.min(Math.max(1, limit), LIMITS.maxPageEvents)
    return this.readTx(async (c) => {
      const s = await this.getRow(sessionId, c)
      if (!s) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      const rows = (await c.query<EventRow>(
        `SELECT seq, agent_path, payload, source, received_at FROM session_events WHERE session_id=$1 AND seq <= $2 ORDER BY seq DESC LIMIT $3`, [sessionId, s.last_seq, lim + 1])).rows
      const hasMoreBefore = rows.length > lim
      const win = rows.slice(0, lim).reverse()

      // Build PendingRequestSummary for the still-open request ids so a client joining late
      // can render and answer them. We scan ALL events in the window (not just the page) for
      // app_request bodies; pending ids not covered by the window still appear in the id list.
      const pendingIds: string[] = s.pending_requests
      const detailMap = new Map<string, PendingRequestSummary>()
      for (const r of win) {
        const p = r.payload as Record<string, unknown>
        const kind = p['kind']
        const rid = p['requestId']
        if (kind === 'app_request' && typeof rid === 'string' && pendingIds.includes(rid)) {
          const rkind = typeof p['requestKind'] === 'string' ? p['requestKind'] : (typeof p['type'] === 'string' ? p['type'] : 'unknown')
          const summary: PendingRequestSummary = { id: rid, kind: rkind }
          if (Array.isArray(p['options'])) summary.options = (p['options'] as Array<Record<string, unknown>>).map((o) => ({ id: String(o['id'] ?? ''), kind: String(o['kind'] ?? ''), name: String(o['name'] ?? '') }))
          if (Array.isArray(p['questions'])) summary.questions = (p['questions'] as Array<Record<string, unknown>>).map((q) => ({ id: String(q['id'] ?? ''), text: String(q['text'] ?? '') }))
          detailMap.set(rid, summary)
        }
      }
      const pendingRequestDetails: PendingRequestSummary[] = pendingIds.map((id) => detailMap.get(id) ?? { id, kind: 'unknown' })

      return {
        session: rowToMeta(s), asOfSeq: s.last_seq, cursor: formatCursor(s.last_seq), events: win.map((r) => rowToEvent(sessionId, r)),
        hasMoreBefore, oldestOrderSeq: win[0]?.seq ?? null, queue: this.queueOf(s), pendingRequests: s.pending_requests,
        pendingRequestDetails, serverTime: this.now(),
      }
    })
  }

  /** History page strictly before `beforeOrderSeq`; never touches the live cursor (response says `cursorAdvance: 'none'`). */
  async history(sessionId: string, before: number, limit: number = LIMITS.defaultPageEvents): Promise<{ sessionId: string; events: SessionEvent[]; hasMore: boolean; nextBeforeOrderSeq: number | null; cursorAdvance: 'none' }> {
    const lim = Math.min(Math.max(1, limit), LIMITS.maxPageEvents)
    return this.readTx(async (c) => {
      const s = await this.getRow(sessionId, c)
      if (!s) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      const rows = (await c.query<EventRow>(
        `SELECT seq, agent_path, payload, source, received_at FROM session_events WHERE session_id=$1 AND seq < $2 ORDER BY seq DESC LIMIT $3`, [sessionId, before, lim + 1])).rows
      const hasMore = rows.length > lim
      const win = rows.slice(0, lim).reverse()
      return { sessionId, events: win.map((r) => rowToEvent(sessionId, r)), hasMore, nextBeforeOrderSeq: hasMore ? (win[0]?.seq ?? null) : null, cursorAdvance: 'none' }
    })
  }

  // ── maintenance ───────────────────────────────────────────────────────────────────────────────────────────────
  /** Drop the stored events of a session (e.g. runtime reset). Cursors below the new `reset_seq` get `snapshotRequired: before_reset`. */
  async resetSession(sessionId: string): Promise<number> {
    const resetSeq = await this.lanes.run(sessionId, () => this.db.tx(async (c) => {
      const s = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
      if (!s) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      await c.query(`DELETE FROM session_events WHERE session_id=$1`, [sessionId])
      await c.query(`UPDATE sessions SET reset_seq=last_seq, turn_active=false, turn_count=0, pending_requests='[]', last_source=NULL WHERE id=$1`, [sessionId])
      return s.last_seq
    }))
    this.emit('onReset', sessionId, resetSeq)
    return resetSeq
  }

  async pruneRaw(maxAgeMs = 30 * 24 * 3600_000): Promise<number> {
    const r = await this.db.query(`DELETE FROM event_raw WHERE received_at < $1`, [this.now() - maxAgeMs])
    return r.rowCount ?? 0
  }

  async backlogStats(): Promise<{ sessions: number; events: number }> {
    const r = await this.db.query<{ s: number; e: number }>(`SELECT (SELECT count(*) FROM sessions)::bigint AS s, (SELECT count(*) FROM session_events)::bigint AS e`)
    return { sessions: r.rows[0]?.s ?? 0, events: r.rows[0]?.e ?? 0 }
  }

  newId = newId
}
