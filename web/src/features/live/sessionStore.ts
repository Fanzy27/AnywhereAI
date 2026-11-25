/**
 * Module-level cache of live sessions — the client half of the single-mux design.
 *
 * Switching a session must be a LOCAL operation: the cache paints the last known events/meta/queue/pending
 * synchronously (no skeleton, no "connecting"), while the one mux in lib/api/clientStream.ts keeps every cached
 * session current. A session that was never seen pays exactly ONE snapshot RTT; history is fetched afterwards and
 * prepended, so the tail is on screen first.
 *
 * Mirrors the DSH client design (deepseek-harness, MIT): one subscription folds committed events into finished
 * per-session values that views read synchronously (`docs/subsystems/session-projection.zh.md`), plus an LRU of the
 * recently opened sessions. Differences: this app keeps the raw `SessionEvent[]` too (re-projection after a rewind)
 * and re-validates frames with the protocol schema.
 */
import { getHub, hubClient, stableHubKey } from '../../lib/api'
import { cacheLoad, cacheSave } from '../../lib/sessionCache'
import { ApiError, isApiError } from '../../lib/api/client'
import { loadProtocol, type Protocol, type SessionEvent, type SessionMeta, type SessionQueueState, type SnapshotResponse, type StreamMsg } from '../../lib/api/protocol'
import { Timeline, projectAll } from '../../lib/api/timeline'
import type { PendingRequestSummary } from '../../../../packages/protocol/src/recovery.ts'
import type { AgentEvent } from '../../lib/agentEvents'

export interface SessionEntry {
  hub: string
  id: string
  /** Durable events, ascending seq, unique — everything the client knows about this session. */
  events: SessionEvent[]
  /** Folded display nodes (sync paint). Kept in step with `events` incrementally through `tl`. */
  web: AgentEvent[]
  tl: Timeline | null
  meta: SessionMeta | null
  queue: SessionQueueState | null
  pending: PendingRequestSummary[]
  lastSeq: number
  /** When the last snapshot succeeded (0 = never: views show a skeleton and fetch it). */
  fetchedAt: number
  lastError: ApiError | null
  /** Older events exist on the hub beyond the merged window (the chat view loads them on demand, one chunk at a time). */
  hasMoreBefore: boolean
  /** Oldest seq we hold; the cursor for paging further back. */
  beforeSeq: number | null
  /** One prefetched older chunk, held OUT of the rendered window so scrolling up reveals it instantly. */
  chunk: SessionEvent[] | null
  /** Older events that came with the chunk fetch but belong to later blocks (kept so they are never re-fetched). */
  chunkRest: SessionEvent[]
  chunkHasMore: boolean
  chunkCursor: number | null
  /** Older events already fetched from the hub/snapshot but not shown yet (consumed by the next block). */
  carry: SessionEvent[]
  /** The hub has more events before `carry[0]` / `beforeSeq`. */
  carryHasMore: boolean
  /** A chunk fetch is in flight (the view shows a spinner at the top instead of freezing). */
  loadingOlder: boolean
  /** A reveal is already running: two triggers from the same scroll/click pair must not reveal two blocks. */
  revealing: boolean
  /** Events were restored from the local IndexedDB cache (the hub only contributes a tail delta after that). */
  hydrated: boolean
  /** Stable on-disk cache namespace (hub origin, token-free; survives reloads). */
  space: string
}

/** Recently opened sessions kept in memory (LRU). Each entry is a few hundred events at most. */
export const STORE_LRU = 24
/** Prefetch a session's snapshot when older than this (opening it then paints instantly). */
export const PREFETCH_TTL_MS = 60_000

const entries = new Map<string, SessionEntry>()
const keyOf = (hub: string, sid: string): string => `${hub}\u0000${sid}`
/** Sessions some view currently has open: they are pinned against LRU eviction and realigned after a reconnect. */
const open = new Map<string, Set<string>>()
const listeners = new Map<string, Set<(sid: string) => void>>()
const notifyQueue = new Map<string, { hub: string; sid: string }>()
let notifyFrame: number | null = null
let proto: Protocol | null = null
let protoPromise: Promise<Protocol> | null = null

const raf = (fn: () => void): number => (
  typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame(fn)
    : (setTimeout(fn, 0) as unknown as number)
)

async function protocol(): Promise<Protocol> {
  if (proto) return proto
  protoPromise ??= loadProtocol()
  proto = await protoPromise
  return proto
}

/* ---------------- pure merge (unit-tested) ---------------- */

/**
 * Merge `incoming` into `cached` for ONE session: dedupe by durable `seq`, ignore events of another session
 * (a mux frame addressed to a different session must never leak in), keep ascending order. Returns `cached`
 * itself when nothing changed (views then skip the render). Older/out-of-order batches (history pages) work too.
 */
export function mergeSessionEvents(cached: readonly SessionEvent[], incoming: readonly SessionEvent[]): SessionEvent[] {
  if (!incoming.length) return cached as SessionEvent[]
  const sid = cached[0]?.sessionId ?? incoming[0]?.sessionId
  if (!sid) return cached as SessionEvent[]
  const bySeq = new Map<number, SessionEvent>()
  for (const e of cached) bySeq.set(e.seq, e)
  let added = 0
  for (const e of incoming) {
    if (e.sessionId !== sid) continue
    if (!bySeq.has(e.seq)) { bySeq.set(e.seq, e); added++ }
  }
  if (!added) return cached as SessionEvent[]
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

/** Pending requests minus those a later event settled (approval answered / question answered / request cancelled). */
export function settledPending(pending: readonly PendingRequestSummary[], events: readonly SessionEvent[]): PendingRequestSummary[] {
  if (!pending.length) return pending as PendingRequestSummary[]
  const settled = new Set<string>()
  for (const e of events) {
    if (e.kind === 'app_resolved' || e.kind === 'app_answered' || e.kind === 'app_request_cancelled') settled.add(e.requestId)
  }
  return settled.size ? pending.filter((p) => !settled.has(p.id)) : (pending as PendingRequestSummary[])
}

/* ---------------- notifications: one paint per frame ---------------- */

function notify(hub: string, sid: string): void {
  notifyQueue.set(keyOf(hub, sid), { hub, sid })
  if (notifyFrame !== null) return
  notifyFrame = raf(() => {
    notifyFrame = null
    const batch = [...notifyQueue.values()]
    notifyQueue.clear()
    for (const { hub, sid } of batch) {
      const set = listeners.get(hub)
      if (!set) continue
      for (const fn of set) { try { fn(sid) } catch { /* a bad listener must not break the cache */ } }
    }
  })
}

/**
 * Subscribe to changes of one session. `fn(sid)` is called at most once per animation frame for a burst of frames.
 * Calling this marks the session "open": pinned against LRU eviction and realigned after a mux reconnect.
 */
export function subscribeSession(hub: string, sid: string, fn: (sid: string) => void): () => void {
  let set = listeners.get(hub)
  if (!set) { set = new Set(); listeners.set(hub, set) }
  set.add(fn)
  let ids = open.get(hub)
  if (!ids) { ids = new Set(); open.set(hub, ids) }
  ids.add(sid)
  return () => {
    set?.delete(fn)
    if (set && set.size === 0) listeners.delete(hub)
    ids?.delete(sid)
    if (ids && ids.size === 0) open.delete(hub)
  }
}

export function openSessions(hub: string): string[] { return [...(open.get(hub) ?? [])] }

/* ---------------- projection ---------------- */

function project(entry: SessionEntry): void {
  if (!proto) { void protocol().then(() => { project(entry); notify(entry.hub, entry.id) }); return }
  entry.tl = projectAll(proto, entry.events)
  entry.web = entry.tl.events
}

/** Apply events to an entry (incrementally when they extend the tail, by re-projecting when older pages arrive). */
function applyEvents(entry: SessionEntry, incoming: readonly SessionEvent[]): boolean {
  const before = entry.events
  const merged = mergeSessionEvents(before, incoming)
  if (merged === before) return false
  const prepended = merged.length > before.length && before.length > 0 && merged[0]!.seq < before[0]!.seq
  entry.events = merged
  entry.lastSeq = merged.length ? merged[merged.length - 1]!.seq : entry.lastSeq
  entry.beforeSeq = merged.length ? merged[0]!.seq : entry.beforeSeq
  entry.pending = settledPending(entry.pending, incoming)
  if (!proto) { project(entry); schedulePersist(entry); return true }
  if (prepended || !entry.tl) project(entry)
  else {
    // Tail extension: fold only the new events (Timeline dedupes by seq and keeps the projection incremental).
    for (const e of merged) if (e.seq > entry.tl.lastSeq) entry.tl.push(e)
    entry.web = entry.tl.events
  }
  schedulePersist(entry)
  return true
}

/* ---------------- durable local cache (IndexedDB) ---------------- */

const persistTimers = new Map<string, ReturnType<typeof setTimeout>>()
/** Write every pending entry now (app hide/close must not lose the blocks the reader just revealed). */
function flushPersist(): void {
  for (const [key, entry] of entries) {
    if (!persistTimers.has(key)) continue
    clearTimeout(persistTimers.get(key)!)
    persistTimers.delete(key)
    void cacheSave({ hub: entry.space, id: entry.id, events: entry.events, lastSeq: entry.lastSeq, beforeSeq: entry.beforeSeq, hasMoreBefore: entry.hasMoreBefore, updatedAt: Date.now() })
  }
}
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushPersist)
  window.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushPersist() })
}
/** Write the loaded window to the device cache, coalesced: live deltas arrive every frame but disk writes should not. */
function schedulePersist(entry: SessionEntry): void {
  const key = keyOf(entry.hub, entry.id)
  const prev = persistTimers.get(key)
  if (prev !== undefined) clearTimeout(prev)
  persistTimers.set(key, setTimeout(() => {
    persistTimers.delete(key)
    void cacheSave({ hub: entry.space, id: entry.id, events: entry.events, lastSeq: entry.lastSeq, beforeSeq: entry.beforeSeq, hasMoreBefore: entry.hasMoreBefore, updatedAt: Date.now() })
  }, 800))
}

/** Persist one entry immediately (reveal) instead of waiting for the debounce, which a reload would cancel. */
function flushEntry(hub: string, sid: string): void {
  const entry = entries.get(keyOf(hub, sid))
  if (!entry) return
  const key = keyOf(hub, sid)
  const t = persistTimers.get(key)
  if (t !== undefined) { clearTimeout(t); persistTimers.delete(key) }
  void cacheSave({ hub: entry.space, id: entry.id, events: entry.events, lastSeq: entry.lastSeq, beforeSeq: entry.beforeSeq, hasMoreBefore: entry.hasMoreBefore, updatedAt: Date.now() })
}

const hydration = new Map<string, Promise<void>>()
/** Restore the device copy of this session's loaded window (paint from cache, then only fetch the tail delta). */
export async function hydrateFromCache(hub: string, sid: string): Promise<void> {
  const entry = storeEnsure(hub, sid)
  if (entry.hydrated) return
  const key = keyOf(hub, sid)
  let p = hydration.get(key)
  if (p === undefined) {
    p = (async () => {
      try {
        const rec = await cacheLoad(entry.space, sid)
        if (rec !== undefined && rec.events.length > 0) {
          // The mux may already have delivered a live tail by the time the cache opens: merge, never replace.
          const merged = mergeSessionEvents(rec.events, entry.events)
          entry.events = merged
          entry.lastSeq = merged.length ? merged[merged.length - 1]!.seq : rec.lastSeq
          entry.beforeSeq = merged.length ? merged[0]!.seq : rec.beforeSeq
          entry.hasMoreBefore = rec.hasMoreBefore
          entry.fetchedAt = entry.fetchedAt > 0 ? Math.max(entry.fetchedAt, rec.updatedAt) : rec.updatedAt
          project(entry)
          notify(hub, sid)
        }
      } catch { /* cache is best-effort */ }
      entry.hydrated = true
    })()
    hydration.set(key, p)
  }
  return p
}

/* ---------------- LRU ---------------- */

function trim(): void {
  if (entries.size <= STORE_LRU) return
  for (const [key, entry] of entries) {
    if (entries.size <= STORE_LRU) break
    if (open.get(entry.hub)?.has(entry.id)) continue      // pinned: a mounted view must not be evicted
    entries.delete(key)
  }
}

function touch(key: string, entry: SessionEntry): void {
  entries.delete(key)
  entries.set(key, entry)
}

/** Get-or-create the cache entry (views call this when they open a session). */
export function storeEnsure(hub: string, sid: string): SessionEntry {
  const key = keyOf(hub, sid)
  let entry = entries.get(key)
  if (!entry) {
    entry = { hub, id: sid, events: [], web: [], tl: null, meta: null, queue: null, pending: [], lastSeq: 0, fetchedAt: 0, lastError: null, hasMoreBefore: false, beforeSeq: null, chunk: null, chunkRest: [], chunkHasMore: false, chunkCursor: null, carry: [], carryHasMore: false, loadingOlder: false, revealing: false, hydrated: false, space: stableHubKey(getHub()) }
    entries.set(key, entry)
    trim()
  } else touch(key, entry)
  return entry
}

export function storeGet(hub: string, sid: string): SessionEntry | undefined {
  const entry = entries.get(keyOf(hub, sid))
  if (entry) touch(keyOf(hub, sid), entry)
  return entry
}

/** What a view renders. `ready=false` means "no snapshot yet": only then may a view show a skeleton. */
export interface SessionView {
  events: AgentEvent[]
  meta: SessionMeta | null
  queue: SessionQueueState | null
  pending: PendingRequestSummary[]
  lastSeq: number
  fetchedAt: number
  ready: boolean
  error: ApiError | null
  /** More (older) history can be revealed — a cached chunk is ready or the hub still has pages. */
  hasMoreBefore: boolean
  /** An older chunk is being fetched right now (top-of-scroll spinner). */
  loadingOlder: boolean
  /** An older chunk is prefetched and can be revealed without a network wait. */
  chunkReady: boolean
}

export function storeView(hub: string, sid: string): SessionView | undefined {
  const entry = storeGet(hub, sid)
  if (!entry) return undefined
  return { events: entry.web, meta: entry.meta, queue: entry.queue, pending: entry.pending, lastSeq: entry.lastSeq, fetchedAt: entry.fetchedAt, ready: entry.fetchedAt > 0, error: entry.lastError, hasMoreBefore: entry.hasMoreBefore, loadingOlder: entry.loadingOlder, chunkReady: (entry.chunk?.length ?? 0) > 0 }
}

export function storeSetMeta(hub: string, sid: string, meta: SessionMeta): void {
  const entry = storeEnsure(hub, sid)
  entry.meta = meta
  notify(hub, sid)
}

export function storeSetQueue(hub: string, sid: string, queue: SessionQueueState): void {
  const entry = storeEnsure(hub, sid)
  entry.queue = queue
  notify(hub, sid)
}

export function storeSetPending(hub: string, sid: string, pending: PendingRequestSummary[]): void {
  const entry = storeEnsure(hub, sid)
  entry.pending = pending
  notify(hub, sid)
}

export function storeMarkFetched(hub: string, sid: string, at = Date.now()): void {
  const entry = storeEnsure(hub, sid)
  entry.fetchedAt = at
  entry.lastError = null
  notify(hub, sid)
}

export function storeError(hub: string, sid: string, error: ApiError | null): void {
  const entry = storeEnsure(hub, sid)
  entry.lastError = error
  notify(hub, sid)
}

/* ---------------- mux frames ---------------- */

/** Apply one frame from the whole-shell mux to the cache (sessions we have never seen are ignored: the snapshot covers them). */
export function storeApplyFrame(hub: string, sid: string, msg: StreamMsg): boolean {
  const entry = storeGet(hub, sid)
  if (!entry) return false
  switch (msg.type) {
    case 'event': {
      const changed = applyEvents(entry, [msg.event])
      if (changed) notify(hub, sid)
      return changed
    }
    case 'meta': storeSetMeta(hub, sid, msg.session); return true
    case 'queue': storeSetQueue(hub, sid, msg.queue); return true
    default: return false
  }
}

/* ---------------- snapshot / history ---------------- */

const inflight = new Map<string, Promise<void>>()

function asErr(e: unknown): ApiError { return isApiError(e) ? e : new ApiError('E_NETWORK', 'hub unreachable') }

function applySnapshot(entry: SessionEntry, snap: SnapshotResponse): void {
  // A window restored from the device cache keeps every block the reader already revealed; only a cold open is cut to
  // the newest block.
  const hadWindow = entry.events.length > 0
  // When the device cache restored blocks, a snapshot must not grow the window upwards past what the reader revealed:
  // the older snapshot events are kept as `carry` (already fetched, shown by the next block only).
  const windowStart = hadWindow ? entry.beforeSeq : null
  entry.meta = snap.session
  entry.queue = snap.queue ?? null
  entry.pending = snap.pendingRequestDetails ?? (snap.pendingRequests ?? []).map((rid) => ({ id: rid, kind: 'unknown' }))
  entry.pending = settledPending(entry.pending, entry.events)
  applyEvents(entry, snap.events)
  // A snapshot is authoritative as of asOfSeq: get rid of anything we somehow hold beyond it (a rewind / resync).
  if (entry.events.length && entry.events[entry.events.length - 1]!.seq > snap.asOfSeq) {
    entry.events = entry.events.filter((e) => e.seq <= snap.asOfSeq)
    project(entry)
  }
  entry.fetchedAt = Date.now()
  entry.lastError = null
  entry.hasMoreBefore = snap.hasMoreBefore
  entry.beforeSeq = snap.oldestOrderSeq
  entry.chunk = null
  entry.chunkRest = []
  entry.chunkHasMore = false
  entry.chunkCursor = null
  entry.loadingOlder = false
  if (hadWindow && windowStart !== null) {
    const older = entry.events.filter((e) => e.seq < windowStart)
    if (older.length > 0) {
      entry.events = entry.events.filter((e) => e.seq >= windowStart)
      entry.carry = mergeSessionEvents(older, entry.carry)
      entry.hasMoreBefore = true
      project(entry)
    }
  } else {
    entry.carry = []
  }
  entry.carryHasMore = snap.hasMoreBefore
  // No block trimming: the whole retained history is synced into the device log below and painted progressively.
  schedulePersist(entry)
}

/** How many completed root turns an event list ends with (used to cut blocks at turn boundaries). */
function blockStartIndex(events: readonly SessionEvent[], turns: number): number {
  let ends = 0
  for (let i = events.length - 1; i >= 0; i--) {
    if (isRootTurnEnd(events[i]!)) { ends++; if (ends === turns) { let j = i; while (j > 0 && events[j]!.kind !== 'turn_started') j--; return j } }
  }
  return 0
}

/** Keep the initial window at the same "block" size as paged history: the newest `TURNS_PER_BLOCK` completed turns. */
function seedWindow(entry: SessionEntry): void {
  const events = entry.events
  if (events.length === 0) return
  const cut = blockStartIndex(events, TURNS_PER_BLOCK)
  if (cut <= 0) return
  entry.carry = events.slice(0, cut)
  entry.events = events.slice(cut)
  entry.beforeSeq = entry.events[0]?.seq ?? entry.beforeSeq
  entry.hasMoreBefore = true
  project(entry)
}

/** Completed root turns in an event list (the unit of a rendered block). */
const rootTurnEnds = (events: readonly SessionEvent[]): number =>
  events.reduce((n, e) => n + (e.kind === 'turn_ended' && (e.agentPath?.length ?? 0) === 0 ? 1 : 0), 0)

/**
 * A first window that holds fewer than `TURNS_PER_BLOCK` completed turns is incomplete: keep paging older events until it
 * does (bounded), so a session whose opening message sits beyond one server page (a single long turn, a Chief-assigned
 * task, a very long first answer) still shows that opening message immediately. Later blocks stay lazy as before.
 */
async function fillWindowToBlock(hub: string, sid: string): Promise<void> {
  const entry = storeEnsure(hub, sid)
  if (entry.loadingOlder || !entry.hasMoreBefore || entry.beforeSeq === null) return
  if (rootTurnEnds(entry.events) >= TURNS_PER_BLOCK) return
  entry.loadingOlder = true
  notify(hub, sid)
  try {
    for (let page = 0; page < 4 && entry.hasMoreBefore && entry.beforeSeq !== null; page++) {
      if (rootTurnEnds(entry.events) >= TURNS_PER_BLOCK) break
      const older = await fetchPage(sid, entry.beforeSeq)
      if (older.events.length === 0) { entry.hasMoreBefore = false; break }
      const oldest = entry.events[0]?.seq ?? Number.POSITIVE_INFINITY
      const add = older.events.filter((e) => e.seq < oldest)
      if (add.length > 0) entry.events = [...add, ...entry.events]
      entry.beforeSeq = add[0]?.seq ?? entry.beforeSeq
      entry.hasMoreBefore = older.hasMore
      project(entry)
      notify(hub, sid)
      schedulePersist(entry)
    }
  } catch { /* the tail stays usable; the next open retries */ } finally {
    entry.loadingOlder = false
    notify(hub, sid)
  }
}

/** One background sync is enough per session (resumes where the durable log left off). */
const syncing = new Set<string>()

/**
 * Sync the WHOLE retained history into the device's append-only JSONL log, one page at a time (durable after every page).
 * This mirrors DSH's local session log: after the first sync, opening the session paints from the device and only the tail
 * delta is fetched — there is no "load earlier" step. Paging is bounded per call so a huge session cannot block the UI.
 */
async function syncAllHistory(hub: string, sid: string): Promise<void> {
  const key = keyOf(hub, sid)
  if (syncing.has(key)) return
  const entry = storeEnsure(hub, sid)
  if (!entry.hasMoreBefore || entry.beforeSeq === null) return
  syncing.add(key)
  try {
    for (let page = 0; page < 60 && entry.hasMoreBefore && entry.beforeSeq !== null; page++) {
      const older = await fetchPage(sid, entry.beforeSeq, 500)
      if (older.events.length === 0) { entry.hasMoreBefore = false; break }
      const oldest = entry.events[0]?.seq ?? Number.POSITIVE_INFINITY
      const add = older.events.filter((e) => e.seq < oldest)
      if (add.length > 0) entry.events = [...add, ...entry.events]
      entry.beforeSeq = older.events[0]?.seq ?? entry.beforeSeq
      entry.hasMoreBefore = older.hasMore
      project(entry)
      notify(hub, sid)
      flushEntry(hub, sid)
    }
  } finally { syncing.delete(key) }
}

/** Load (or refresh) one session's snapshot. Concurrent calls for the same key share one request. */
export async function ensureSnapshot(hub: string, sid: string, o: { history?: boolean } = {}): Promise<void> {
  const key = keyOf(hub, sid)
  const running = inflight.get(key)
  if (running) return running
  const p = (async () => {
    const entry = storeEnsure(hub, sid)
    try {
      const p2 = await protocol()
      await hydrateFromCache(hub, sid)
      const cachedLast = entry.lastSeq
      const raw = await hubClient.get<unknown>(`/api/v1/sessions/${encodeURIComponent(sid)}/snapshot`)
      const parsed = p2.SnapshotResponseSchema.safeParse(raw)
      if (!parsed.success) throw new ApiError('E_VALIDATION', 'snapshot failed validation')
      const snap = parsed.data as SnapshotResponse
      applySnapshot(entry, snap)
      notify(hub, sid)
      // Local cache made the window, snapshot carries the newest events: fill anything the cached tail missed.
      if (cachedLast > 0 && snap.asOfSeq > cachedLast) {
        const firstNew = snap.events[0]?.seq ?? snap.asOfSeq + 1
        if (firstNew > cachedLast + 1) void fillGap(hub, sid, cachedLast, snap.asOfSeq)
      }
      // A first window shorter than one block keeps loading until it holds TURNS_PER_BLOCK completed turns, so the
      // session's opening message (e.g. the Chief's task assignment) is visible without scrolling. This is part of the
      // first paint, so it runs even when background callers pass `history:false`; the extra one-block prefetch stays lazy.
      void syncAllHistory(hub, sid).catch(() => { /* the tail is already usable; the next open resumes */ })
    } catch (e) {
      const err = asErr(e)
      entry.lastError = err
      notify(hub, sid)
      throw err
    } finally {
      inflight.delete(key)
    }
  })()
  inflight.set(key, p)
  return p
}

/** One history page. Events come back ascending, all older than `before`. */
const BLOCK_PAGE = 500   // server page max: one round trip now carries about five turns
/** A block is five completed turns; pages stay small so a block does not overshoot far past that. */
export const TURNS_PER_BLOCK = 5
const MAX_BLOCK_PAGES = 6

const isRootTurnEnd = (e: SessionEvent): boolean => e.kind === 'turn_ended' && (e.agentPath?.length ?? 0) === 0

async function fetchPage(sid: string, before: number, limit = BLOCK_PAGE): Promise<{ events: SessionEvent[]; hasMore: boolean; nextBefore: number | null }> {
  const p2 = await protocol()
  const raw = await hubClient.get<unknown>(`/api/v1/sessions/${encodeURIComponent(sid)}/history`, { query: { beforeOrderSeq: before, limit } })
  const parsed = p2.HistoryResponseSchema.safeParse(raw)
  if (!parsed.success) throw new ApiError('E_VALIDATION', 'history response is invalid')
  const page = parsed.data
  if (page.sessionId !== sid) throw new ApiError('E_VALIDATION', 'history response belongs to another session')
  return { events: page.events as SessionEvent[], hasMore: page.hasMore, nextBefore: page.nextBeforeOrderSeq }
}

/**
 * Collect ONE block: at least `TURNS_PER_BLOCK` completed turns older than `before` (or everything left at the start of
 * the session). A block boundary therefore falls on a turn boundary, and the number of turns per block is what the
 * reader perceives — not a raw event count.
 */
async function collectSequential(sid: string, entry: SessionEntry): Promise<{ events: SessionEvent[]; hasMore: boolean }> {
  let events = entry.carry.slice()
  let cursor: number | null = events[0]?.seq ?? entry.beforeSeq
  let hasMore = events.length > 0 ? entry.carryHasMore : entry.hasMoreBefore
  let pages = 0
  const ended = (): number => events.reduce((n, e) => n + (isRootTurnEnd(e) ? 1 : 0), 0)
  while (hasMore && ended() < TURNS_PER_BLOCK && cursor !== null && pages < MAX_BLOCK_PAGES && events.length < 1200) {
    const page = await fetchPage(sid, cursor)
    pages++
    if (page.events.length === 0) { hasMore = false; break }
    events = [...page.events, ...events]
    cursor = page.events[0]?.seq ?? null
    hasMore = page.hasMore
  }
  return { events, hasMore }
}

/**
 * One block = five completed turns. Paging is still small (120 events) for turn precision, but up to four pages are
 * fetched **concurrently** because each round trip to a remote hub costs ~0.7–1s: three guesses (`before - k*120`) are
 * verified to be contiguous (durable seqs are dense) and only a non-contiguous answer falls back to the sequential path.
 */
async function collectBlock(sid: string, entry: SessionEntry): Promise<{ chunk: SessionEvent[]; rest: SessionEvent[]; hasMore: boolean }> {
  let events = entry.carry.slice()
  let cursor: number | null = events[0]?.seq ?? entry.beforeSeq
  let hasMore = events.length > 0 ? entry.carryHasMore : entry.hasMoreBefore
  let batchFailed = false
  const ended = (): number => events.reduce((n, e) => n + (isRootTurnEnd(e) ? 1 : 0), 0)

  while (!batchFailed && hasMore && ended() < TURNS_PER_BLOCK && cursor !== null && events.length < 2400) {
    const cursors = [cursor, cursor - BLOCK_PAGE, cursor - 2 * BLOCK_PAGE].filter((c) => c > 0)
    if (cursors.length < 2) break
    let pages: Awaited<ReturnType<typeof fetchPage>>[]
    try { pages = await Promise.all(cursors.map((c) => fetchPage(sid, c))) } catch { batchFailed = true; break }
    const merged = [...events, ...pages.flatMap((p) => p.events)].sort((a, b) => a.seq - b.seq)
    const dedup = merged.filter((e, i) => i === 0 || e.seq !== merged[i - 1]!.seq)
    const contiguous = dedup.length > 0 && dedup[dedup.length - 1]!.seq - dedup[0]!.seq + 1 === dedup.length
    if (!contiguous) { batchFailed = true; break }
    events = dedup
    cursor = events[0]?.seq ?? null
    hasMore = pages.some((p) => p.hasMore)
  }
  if (batchFailed) { const sequential = await collectSequential(sid, entry); events = sequential.events; hasMore = sequential.hasMore }
  const cut = blockStartIndex(events, TURNS_PER_BLOCK)
  return { chunk: events.slice(cut), rest: events.slice(0, cut), hasMore: cut > 0 ? true : hasMore }
}

/** Fetch one older block into the cache WITHOUT merging it, so the rendered window stays as it was. */
export async function prefetchOlder(hub: string, sid: string): Promise<void> {
  const entry = storeEnsure(hub, sid)
  if (entry.loadingOlder || entry.chunk !== null || !entry.hasMoreBefore || entry.beforeSeq === null) return
  try {
    const block = await collectBlock(sid, entry)
    if (block.chunk.length === 0) { entry.hasMoreBefore = false; notify(hub, sid); return }
    entry.chunk = block.chunk
    entry.chunkRest = block.rest
    entry.chunkHasMore = block.hasMore
    entry.chunkCursor = block.chunk[0]?.seq ?? null
    notify(hub, sid)
  } catch { /* keep the tail usable; the next scroll retries */ }
}

/**
 * Reveal the next block (instant when prefetched, otherwise fetch it and let the view show the spinner), then prefetch
 * the one after it. Called when the reader reaches the top of the transcript.
 */
export async function revealOlder(hub: string, sid: string): Promise<'revealed' | 'loading' | 'empty' | 'error'> {
  const entry = storeEnsure(hub, sid)
  if (entry.loadingOlder) return 'loading'
  if (entry.revealing) return 'loading'
  entry.revealing = true
  try {
  if (entry.chunk !== null && entry.chunk.length > 0) {
    const block = entry.chunk
    entry.carry = entry.chunkRest
    entry.carryHasMore = entry.chunkHasMore
    entry.chunk = null
    entry.chunkRest = []
    entry.chunkHasMore = false
    entry.chunkCursor = null
    entry.hasMoreBefore = entry.carry.length > 0 || entry.carryHasMore
    applyEvents(entry, block)
    if (entry.events.length) entry.beforeSeq = entry.events[0]?.seq ?? entry.beforeSeq
    notify(hub, sid)
    flushEntry(hub, sid)
    void prefetchOlder(hub, sid).catch(() => { /* next reveal fetches again */ })
    return 'revealed'
  }
  if (!entry.hasMoreBefore || entry.beforeSeq === null) return 'empty'
  entry.loadingOlder = true
  notify(hub, sid)
  try {
    const block = await collectBlock(sid, entry)
    if (block.chunk.length > 0) {
      entry.carry = block.rest
      entry.carryHasMore = block.hasMore
      entry.hasMoreBefore = entry.carry.length > 0 || entry.carryHasMore
      applyEvents(entry, block.chunk)
      if (entry.events.length) entry.beforeSeq = entry.events[0]?.seq ?? entry.beforeSeq
    } else entry.hasMoreBefore = false
    notify(hub, sid)
    return block.chunk.length > 0 ? 'revealed' : 'empty'
  } catch (e) {
    entry.lastError = asErr(e)
    notify(hub, sid)
    return 'error'
  } finally {
    entry.loadingOlder = false
    notify(hub, sid)
    if (entry.hasMoreBefore && entry.chunk === null) void prefetchOlder(hub, sid).catch(() => { /* next reveal retries */ })
  }
  } finally { entry.revealing = false }
}

/** Fill the gap between the cached tail and a fresh snapshot with the events in between (bounded). */
async function fillGap(hub: string, sid: string, fromExclusive: number, targetAsOf: number): Promise<void> {
  const entry = storeEnsure(hub, sid)
  const p2 = await protocol()
  let cursor = fromExclusive
  let pages = 0
  try {
    while (cursor < targetAsOf && pages++ < 12) {
      const raw = await hubClient.get<unknown>(`/api/v1/sessions/${encodeURIComponent(sid)}/events`, { query: { after: `seq:${cursor}`, limit: 500 } })
      const parsed = p2.EventsAfterResponseSchema.safeParse(raw)
      if (!parsed.success) return
      const page = parsed.data
      if (page.snapshotRequired === true) return
      const events = page.events as SessionEvent[]
      if (events.length > 0) { applyEvents(entry, events); cursor = events[events.length - 1]?.seq ?? cursor }
      if (!page.hasMore) break
    }
    notify(hub, sid)
  } catch { /* the snapshot tail is still usable */ }
}

/**
 * Background warm-up: make opening this session a local paint. Safe to call repeatedly (TTL + in-flight dedupe).
 */
export function prefetchSession(hub: string, sid: string, maxAgeMs = PREFETCH_TTL_MS): void {
  if (!hub || !sid) return
  const entry = entries.get(keyOf(hub, sid))
  if (entry && entry.fetchedAt > 0 && Date.now() - entry.fetchedAt < maxAgeMs) return
  void ensureSnapshot(hub, sid, { history: false }).catch(() => { /* prefetch failures stay silent; opening retries */ })
}

/** Re-align every open session after a mux reconnect (the mux has no replay and drops `reset` frames). */
export function refreshOpenSessions(hub: string): void {
  for (const sid of openSessions(hub)) void ensureSnapshot(hub, sid, { history: false }).catch(() => { /* shown via conn badge */ })
}

/* ---------------- housekeeping / tests ---------------- */

export function storeClear(hub?: string): void {
  if (hub === undefined) { entries.clear(); open.clear(); return }
  for (const [key, entry] of entries) if (entry.hub === hub) entries.delete(key)
  open.delete(hub)
}

export function storeSize(hub?: string): number {
  if (hub === undefined) return entries.size
  let n = 0
  for (const entry of entries.values()) if (entry.hub === hub) n++
  return n
}

/** Test seam: drop everything (including the lazily loaded protocol). */
export function __resetStore(): void {
  entries.clear(); open.clear(); listeners.clear(); notifyQueue.clear(); inflight.clear()
  if (notifyFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(notifyFrame)
  notifyFrame = null
  proto = null; protoPromise = null
}
