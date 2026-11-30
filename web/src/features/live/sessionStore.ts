/**
 * Module-level cache of live sessions — the client half of the single-mux design.
 *
 * Switching a session is a 0ms LOCAL operation: the cache holds the incrementally folded, reference-stable
 * `Transcript` (`TranscriptFolder`) + `Timeline` + meta/queue/pending synchronously (no skeleton, no full-list
 * re-fold on every 33ms delta), while the single mux in lib/api/clientStream.ts pushes live tail deltas in O(1).
 *
 * History loading is strictly non-disruptive:
 *  - Cold open paints the newest `TURNS_PER_BLOCK` (5) completed turns; if the first snapshot has fewer (e.g., a
 *    single long Chief task turn), `fillWindowToBlock` pulls up to 4 pages so the opening prompt is visible.
 *  - ONE older block is prefetched silently into `entry.chunk` OUTSIDE the rendered window so scrolling up reveals
 *    it instantly with zero network wait and zero unexpected background viewport jumps.
 *  - Every revealed/live window is persisted to the device local cache (Desktop JSONL / Web IndexedDB).
 */
import { getHub, hubClient, stableHubKey } from '../../lib/api'
import { cacheDrop, cacheLoad, cacheSave } from '../../lib/sessionCache'
import { ApiError, isApiError } from '../../lib/api/client'
import { loadProtocol, type Protocol, type SessionEvent, type SessionMeta, type SessionQueueState, type SnapshotResponse, type StreamMsg } from '../../lib/api/protocol'
import { Timeline, projectAll } from '../../lib/api/timeline'
import type { PendingRequestSummary } from '../../../../packages/protocol/src/recovery.ts'
import { EMPTY_TRANSCRIPT, TranscriptFolder, type AgentEvent, type Transcript } from '../../lib/agentEvents'

export interface SessionEntry {
  hub: string
  id: string
  /** Durable events, ascending seq, unique — everything currently in the rendered window. */
  events: SessionEvent[]
  /** Projected web AgentEvents (kept in step incrementally through `tl`). */
  web: AgentEvent[]
  tl: Timeline | null
  /** Incrementally folded, reference-stable display transcript (O(1) tail updates). */
  folder: TranscriptFolder | null
  transcript: Transcript
  meta: SessionMeta | null
  /** Partial command/mode patches received before the first full `SessionMeta` arrives (never fabricates `state: 'idle'`). */
  pendingMeta: Partial<SessionMeta> | null
  queue: SessionQueueState | null
  pending: PendingRequestSummary[]
  lastSeq: number
  /** When the last snapshot succeeded (0 = never: views show a skeleton and fetch it). */
  fetchedAt: number
  /** When the last live mux frame arrived for this session (0 = none yet). */
  lastFrameAt: number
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
  /** Events were restored from the local cache (the hub only contributes a tail delta after that). */
  hydrated: boolean
  /** Marked stale on SSE reconnect / global reset so next switch revalidates in background without flashing a skeleton. */
  stale?: boolean
  /** Stable on-disk cache namespace (hub origin, token-free; survives reloads). */
  space: string
}

/** Recently opened sessions kept in memory (LRU). */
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

/* ---------------- pure merge (O(1) tail fast path, unit-tested) ---------------- */

/**
 * Merge `incoming` into `cached` for ONE session: dedupe by durable `seq`, ignore events of another session,
 * keep ascending order. Returns `cached` itself when nothing changed.
 * Fast path: when `incoming` strictly extends `cached`'s tail (99.9% of live frames), skips Map + sort completely.
 */
export function mergeSessionEvents(cached: readonly SessionEvent[], incoming: readonly SessionEvent[]): SessionEvent[] {
  if (!incoming.length) return cached as SessionEvent[]
  const sid = cached[0]?.sessionId ?? incoming[0]?.sessionId
  if (!sid) return cached as SessionEvent[]

  // O(1) tail-append fast path for live streaming deltas
  if (cached.length > 0) {
    let lastSeq = cached[cached.length - 1]!.seq
    let allStrictTail = true
    let anyMatch = false
    for (let i = 0; i < incoming.length; i++) {
      const e = incoming[i]!
      if (e.sessionId !== sid) { allStrictTail = false; break }
      anyMatch = true
      if (e.seq <= lastSeq) { allStrictTail = false; break }
      lastSeq = e.seq
    }
    if (allStrictTail && anyMatch) return [...cached, ...incoming]
    // Single-item duplicate / foreign-session fast no-op
    if (incoming.length === 1) {
      const e = incoming[0]!
      if (e.sessionId !== sid) return cached as SessionEvent[]
      if (e.seq === cached[cached.length - 1]!.seq || e.seq === cached[0]!.seq) return cached as SessionEvent[]
    }
  } else {
    // Empty cache fast path when incoming is already strictly ascending for one session
    let prev = -1
    let strictAsc = true
    for (let i = 0; i < incoming.length; i++) {
      const e = incoming[i]!
      if (e.sessionId !== sid || e.seq <= prev) { strictAsc = false; break }
      prev = e.seq
    }
    if (strictAsc) return incoming.slice()
  }

  const bySeq = new Map<number, SessionEvent>()
  for (let i = 0; i < cached.length; i++) { const e = cached[i]!; bySeq.set(e.seq, e) }
  let added = 0
  for (let i = 0; i < incoming.length; i++) {
    const e = incoming[i]!
    if (e.sessionId !== sid) continue
    if (!bySeq.has(e.seq)) { bySeq.set(e.seq, e); added++ }
  }
  if (!added) return cached as SessionEvent[]
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

export interface SeqGap {
  fromExclusive: number
  toExclusive: number
}

/** Detect any internal `seq` holes in an ascending event list (e.g. cached 4pm + fresh 7pm with 5pm missing). */
export function findSeqGaps(events: readonly SessionEvent[]): SeqGap[] {
  const gaps: SeqGap[] = []
  for (let i = 1; i < events.length; i++) {
    const prev = events[i - 1]!.seq
    const cur = events[i]!.seq
    if (cur > prev + 1) gaps.push({ fromExclusive: prev, toExclusive: cur })
  }
  return gaps
}

const ROOT_TURN_OPENER_KINDS = new Set(['user_message', 'turn_started', 'turn_active'])
const ROOT_MID_TURN_KINDS = new Set([
  'text_delta', 'text_end', 'reasoning', 'tool_call_started', 'tool_call_input_delta',
  'tool_call_input', 'tool_call_progress', 'tool_call_ended', 'turn_ended',
])

/** True when a window begins in the middle of a root turn (before its `turn_started` / `user_message`). */
export function startsMidTurn(events: readonly SessionEvent[]): boolean {
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    if ((e.agentPath?.length ?? 0) > 0) continue
    if (ROOT_TURN_OPENER_KINDS.has(e.kind)) return false
    if (ROOT_MID_TURN_KINDS.has(e.kind)) return true
  }
  return false
}

/** Pending requests minus those a later event settled (approval answered / question answered / request cancelled). */
export function settledPending(pending: readonly PendingRequestSummary[], events: readonly SessionEvent[]): PendingRequestSummary[] {
  if (!pending.length) return pending as PendingRequestSummary[]
  const settled = new Set<string>()
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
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

/* ---------------- projection + incremental fold ---------------- */

function project(entry: SessionEntry): void {
  if (!proto) { void protocol().then(() => { project(entry); notify(entry.hub, entry.id) }); return }
  entry.tl = projectAll(proto, entry.events)
  entry.web = entry.tl.events
  const folder = new TranscriptFolder()
  folder.pushAll(entry.web)
  entry.folder = folder
  entry.transcript = folder.snapshot()
}

/**
 * Apply events to an entry:
 *  - Tail extension (live streaming / gap tail): O(1) pushDelta into `tl` AND O(1) incremental push into `folder`!
 *    Untouched `TNode`s retain strict `===` references so `React.memo` skips re-rendering prior messages.
 *  - History prepend / rewind: single O(N) rebuild (no O(N²) array copying).
 */
function applyEvents(entry: SessionEntry, incoming: readonly SessionEvent[]): boolean {
  const before = entry.events
  const merged = mergeSessionEvents(before, incoming)
  if (merged === before) return false
  const prevLen = before.length
  const tailOnly = prevLen > 0 && merged.length > prevLen && merged[prevLen - 1] === before[prevLen - 1]
  entry.events = merged
  entry.lastSeq = merged.length ? merged[merged.length - 1]!.seq : entry.lastSeq
  entry.beforeSeq = merged.length ? merged[0]!.seq : entry.beforeSeq
  entry.pending = settledPending(entry.pending, incoming)
  if (!proto) { project(entry); schedulePersist(entry); return true }
  if (!tailOnly || !entry.tl || !entry.folder) {
    project(entry)
  } else {
    // Pure O(1) tail extension: project & fold ONLY the appended suffix
    for (let i = prevLen; i < merged.length; i++) {
      const deltas = entry.tl.pushDelta(merged[i]!)
      for (let j = 0; j < deltas.length; j++) entry.folder.push(deltas[j]!)
    }
    entry.web = entry.tl.events
    entry.transcript = entry.folder.snapshot()
  }
  schedulePersist(entry)
  return true
}

/* ---------------- durable local cache (Desktop JSONL / IndexedDB) ---------------- */

const persistTimers = new Map<string, ReturnType<typeof setTimeout>>()
function flushPersist(): void {
  for (const [key, entry] of entries) {
    if (!persistTimers.has(key)) continue
    clearTimeout(persistTimers.get(key)!)
    persistTimers.delete(key)
    if (findSeqGaps(entry.events).length > 0) continue
    void cacheSave({ hub: entry.space, id: entry.id, events: entry.events, lastSeq: entry.lastSeq, beforeSeq: entry.beforeSeq, hasMoreBefore: entry.hasMoreBefore, updatedAt: Date.now() })
  }
}
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushPersist)
  window.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushPersist() })
}

function schedulePersist(entry: SessionEntry): void {
  // Never bake an internal seq hole into durable local storage: wait until `healInternalGaps` closes or trims it.
  if (findSeqGaps(entry.events).length > 0) return
  const key = keyOf(entry.hub, entry.id)
  const prev = persistTimers.get(key)
  if (prev !== undefined) clearTimeout(prev)
  persistTimers.set(key, setTimeout(() => {
    persistTimers.delete(key)
    if (findSeqGaps(entry.events).length > 0) return
    void cacheSave({ hub: entry.space, id: entry.id, events: entry.events, lastSeq: entry.lastSeq, beforeSeq: entry.beforeSeq, hasMoreBefore: entry.hasMoreBefore, updatedAt: Date.now() })
  }, 800))
}

function flushEntry(hub: string, sid: string): void {
  const entry = entries.get(keyOf(hub, sid))
  if (!entry || findSeqGaps(entry.events).length > 0) return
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
    entry = {
      hub, id: sid, events: [], web: [], tl: null, folder: null, transcript: EMPTY_TRANSCRIPT,
      meta: null, pendingMeta: null, queue: null, pending: [], lastSeq: 0, fetchedAt: 0, lastFrameAt: 0, lastError: null,
      hasMoreBefore: false, beforeSeq: null, chunk: null, chunkRest: [], chunkHasMore: false, chunkCursor: null,
      carry: [], carryHasMore: false, loadingOlder: false, revealing: false, hydrated: false, stale: false,
      space: stableHubKey(getHub()),
    }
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
  /** Pre-folded, reference-stable Transcript (0ms switch, zero O(N) re-fold per streaming delta). */
  transcript: Transcript
  meta: SessionMeta | null
  /** Partial command/mode patches received before the first full `SessionMeta` arrives (never fabricates `state: 'idle'`). */
  pendingMeta: Partial<SessionMeta> | null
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
  return {
    events: entry.web,
    transcript: entry.transcript,
    meta: entry.meta,
    pendingMeta: entry.pendingMeta,
    queue: entry.queue,
    pending: entry.pending,
    lastSeq: entry.lastSeq,
    fetchedAt: entry.fetchedAt,
    ready: entry.fetchedAt > 0,
    error: entry.lastError,
    hasMoreBefore: entry.hasMoreBefore,
    loadingOlder: entry.loadingOlder,
    chunkReady: (entry.chunk?.length ?? 0) > 0,
  }
}

function applyMetaPatch(
  entry: SessionEntry,
  patch: Partial<SessionMeta>,
  opts: { clearPlanModeId?: boolean } = {},
): void {
  const target: Partial<SessionMeta> = entry.meta ?? entry.pendingMeta ?? {}
  const next: Partial<SessionMeta> = { ...target, ...patch }
  if (opts.clearPlanModeId && patch.planMode === false && !('modeId' in patch) && target.modeId === 'plan') {
    delete next.modeId
  }
  if ('modeId' in patch && patch.modeId === undefined) {
    delete next.modeId
  }
  if (entry.meta) {
    entry.meta = next as SessionMeta
  } else {
    entry.pendingMeta = next
  }
}

function mergePendingMeta(base: SessionMeta, pending: Partial<SessionMeta>): SessionMeta {
  const merged: SessionMeta = { ...base, ...pending }
  if (pending.planMode === false && !('modeId' in pending) && merged.modeId === 'plan') {
    delete merged.modeId
  }
  return merged
}

export function resolveEffectiveModeId(
  effectiveMeta: Partial<SessionMeta> | null | undefined,
  sessionCmdsModeId: string | undefined,
  sessionModeId: string | undefined,
): string | undefined {
  const rawModeId = effectiveMeta?.modeId ?? sessionCmdsModeId ?? sessionModeId
  if (effectiveMeta?.planMode === false && effectiveMeta.modeId === undefined && rawModeId === 'plan') {
    return undefined
  }
  return rawModeId
}

export function storeSetMeta(hub: string, sid: string, meta: SessionMeta): void {
  const entry = storeEnsure(hub, sid)
  const pending = entry.meta === null ? entry.pendingMeta : null
  entry.meta = pending ? mergePendingMeta(meta, pending) : meta
  entry.pendingMeta = null
  notify(hub, sid)
}

export function storePatchMeta(hub: string, sid: string, patch: Partial<SessionMeta>): void {
  const entry = storeEnsure(hub, sid)
  applyMetaPatch(entry, patch, { clearPlanModeId: true })
  notify(hub, sid)
}

export function storeSetQueue(hub: string, sid: string, queue: SessionQueueState): void {
  const entry = storeEnsure(hub, sid)
  if (entry.queue && queue.revision < entry.queue.revision) return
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
  entry.lastFrameAt = Date.now()
  switch (msg.type) {
    case 'event': {
      const prevTailSeq = entry.events.length ? entry.events[entry.events.length - 1]!.seq : 0
      const changed = applyEvents(entry, [msg.event])
      // If a live SSE frame jumped ahead of our cached tail (e.g. after sleep/disconnect), immediately heal the
      // missing middle range instead of letting the gap sit permanently between old cache and live frames.
      if (changed && prevTailSeq > 0 && msg.event.seq > prevTailSeq + 1) {
        void healInternalGaps(hub, sid).catch(() => undefined)
      }
      let metaChanged = false
      if ((msg.event.agentPath?.length ?? 0) === 0) {
        const curMeta = entry.meta ?? entry.pendingMeta
        if (msg.event.kind === 'commands_updated') {
          applyMetaPatch(entry, {
            commands: msg.event.commands,
            ...(msg.event.modes !== undefined ? { availableModes: msg.event.modes } : {}),
          })
          metaChanged = true
        } else if (msg.event.kind === 'mode_changed') {
          const nextPlan = msg.event.planMode !== undefined
            ? msg.event.planMode
            : (msg.event.modeId !== undefined ? msg.event.modeId === 'plan' : curMeta?.planMode)
          applyMetaPatch(
            entry,
            {
              ...(nextPlan !== undefined ? { planMode: nextPlan } : {}),
              ...(msg.event.modeId !== undefined ? { modeId: msg.event.modeId } : {}),
              ...(msg.event.permissionMode !== undefined ? { permissionMode: msg.event.permissionMode } : {}),
            },
            { clearPlanModeId: true },
          )
          metaChanged = true
        } else if (msg.event.kind === 'command_result') {
          if (msg.event.planMode !== undefined || msg.event.modeId !== undefined) {
            const nextPlan = msg.event.planMode !== undefined
              ? msg.event.planMode
              : (msg.event.modeId !== undefined ? msg.event.modeId === 'plan' : curMeta?.planMode)
            applyMetaPatch(
              entry,
              {
                ...(nextPlan !== undefined ? { planMode: nextPlan } : {}),
                ...(msg.event.modeId !== undefined ? { modeId: msg.event.modeId } : {}),
              },
              { clearPlanModeId: true },
            )
            metaChanged = true
          }
        }
      }
      if (changed || metaChanged) notify(hub, sid)
      return changed || metaChanged
    }
    case 'meta': storeSetMeta(hub, sid, msg.session); return true
    case 'queue': storeSetQueue(hub, sid, msg.queue); return true
    case 'reset': {
      entry.events = []
      entry.web = []
      entry.tl = null
      entry.folder = null
      entry.transcript = EMPTY_TRANSCRIPT
      entry.lastSeq = 0
      entry.beforeSeq = null
      entry.hasMoreBefore = false
      entry.pending = []
      entry.chunk = null
      entry.chunkRest = []
      entry.chunkHasMore = false
      entry.chunkCursor = null
      entry.carry = []
      entry.carryHasMore = false
      entry.hydrated = false
      entry.stale = true
      hydration.delete(keyOf(hub, sid))
      prefetching.delete(keyOf(hub, sid))
      schedulePersist(entry)
      notify(hub, sid)
      void ensureSnapshot(hub, sid, { history: false, authoritative: true }).catch(() => undefined)
      return true
    }
    default: return false
  }
}

/* ---------------- snapshot / chunked non-disruptive history ---------------- */

const inflight = new Map<string, Promise<void>>()
const gapHealing = new Map<string, Promise<void>>()
const prefetching = new Map<string, Promise<void>>()
function asErr(e: unknown): ApiError { return isApiError(e) ? e : new ApiError('E_NETWORK', 'hub unreachable') }

/** One history page. Events come back ascending, all older than `before`. */
const BLOCK_PAGE = 500
/** Snapshot tail size: fetch up to a full page so active/recent turns are not sliced mid-sentence. */
const SNAPSHOT_LIMIT = 500
/** One revealed history block = 5 completed root turns (matches UX pacing + history-chunk-qa). */
export const TURNS_PER_BLOCK = 5
const MAX_BLOCK_PAGES = 6
/** Max backward history pages fetched to close an internal seq gap (24 * 500 = 12,000 events). */
const MAX_GAP_PAGES = 24

const isRootEvent = (e: SessionEvent): boolean => (e.agentPath?.length ?? 0) === 0
const isRootTurnStart = (e: SessionEvent): boolean =>
  isRootEvent(e) && (e.kind === 'turn_started' || e.kind === 'turn_active')
const isRootTurnEnd = (e: SessionEvent): boolean => e.kind === 'turn_ended' && isRootEvent(e)

/** How many completed root turns an event list ends with (used to cut blocks at clean root turn boundaries). */
export function blockStartIndex(events: readonly SessionEvent[], turns: number): number {
  let ends = 0
  for (let i = events.length - 1; i >= 0; i--) {
    if (isRootTurnEnd(events[i]!)) {
      ends++
      if (ends === turns) {
        let j = i
        while (j > 0 && !isRootTurnStart(events[j]!)) {
          // Never cross into an earlier completed root turn if this turn had an orphaned `turn_ended`.
          if (j < i && isRootTurnEnd(events[j]!)) { j++; break }
          j--
        }
        // Include the root `user_message` immediately preceding that root turn start (skipping bookkeeping / meta /
        // subagent events, stopping as soon as we hit an earlier root turn boundary or mid-turn content event).
        let k = j - 1
        let hops = 0
        while (k >= 0 && hops < 24) {
          const prev = events[k]!
          if (isRootEvent(prev)) {
            if (prev.kind === 'user_message') { j = k; break }
            if (prev.kind === 'turn_ended' || prev.kind === 'turn_started' || prev.kind === 'turn_active' || ROOT_MID_TURN_KINDS.has(prev.kind)) {
              break
            }
          }
          k--
          hops++
        }
        return j
      }
    }
  }
  return 0
}

/** Keep the initial cold window at one clean block (`TURNS_PER_BLOCK` completed turns); put earlier snapshot turns into `carry`. */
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
const rootTurnEnds = (events: readonly SessionEvent[]): number => {
  let n = 0
  for (let i = 0; i < events.length; i++) if (isRootTurnEnd(events[i]!)) n++
  return n
}

export function applySnapshot(entry: SessionEntry, snap: SnapshotResponse, opts: { authoritative?: boolean } = {}): void {
  const hadSnapshot = entry.fetchedAt > 0
  const hadWindow = entry.events.length > 0
  const windowStart = hadSnapshot && hadWindow ? entry.beforeSeq : null
  const prevLastSeq = entry.events.length ? entry.events[entry.events.length - 1]!.seq : entry.lastSeq
  const snapIsBehind = !opts.authoritative && prevLastSeq > snap.asOfSeq

  if (!snapIsBehind || entry.meta === null) {
    entry.meta = entry.pendingMeta ? mergePendingMeta(snap.session, entry.pendingMeta) : snap.session
    entry.pendingMeta = null
  }
  if (!snapIsBehind || entry.queue === null) entry.queue = snap.queue ?? null
  const snapPending = snap.pendingRequestDetails ?? (snap.pendingRequests ?? []).map((rid) => ({ id: rid, kind: 'unknown' as const }))
  applyEvents(entry, snap.events)
  // Authoritative asOfSeq watermark ONLY on explicit reset/rewind; never truncate live SSE events that arrived
  // while a routine snapshot/watchdog HTTP round-trip was in flight.
  if (opts.authoritative && entry.events.length && entry.events[entry.events.length - 1]!.seq > snap.asOfSeq) {
    entry.events = entry.events.filter((e) => e.seq <= snap.asOfSeq)
    entry.lastSeq = entry.events.length ? entry.events[entry.events.length - 1]!.seq : snap.asOfSeq
    project(entry)
  }
  entry.pending = settledPending(snapPending, entry.events)
  entry.lastSeq = Math.max(entry.lastSeq, snap.asOfSeq, entry.events[entry.events.length - 1]?.seq ?? 0)
  entry.fetchedAt = Date.now()
  entry.lastError = null
  entry.loadingOlder = false
  entry.stale = false
  if (windowStart !== null) {
    const older = entry.events.filter((e) => e.seq < windowStart)
    if (older.length > 0) {
      entry.events = entry.events.filter((e) => e.seq >= windowStart)
      entry.carry = mergeSessionEvents(older, entry.carry)
      entry.hasMoreBefore = true
      entry.beforeSeq = entry.events[0]?.seq ?? windowStart
      entry.chunk = null
      entry.chunkRest = []
      entry.chunkHasMore = false
      entry.chunkCursor = null
      project(entry)
    } else {
      entry.hasMoreBefore = entry.hasMoreBefore || snap.hasMoreBefore || entry.carry.length > 0
      entry.beforeSeq = entry.events[0]?.seq ?? windowStart
    }
  } else {
    entry.hasMoreBefore = snap.hasMoreBefore
    entry.beforeSeq = entry.events[0]?.seq ?? snap.oldestOrderSeq
    entry.chunk = null
    entry.chunkRest = []
    entry.chunkHasMore = false
    entry.chunkCursor = null
    entry.carry = []
    seedWindow(entry)
  }
  entry.carryHasMore = snap.hasMoreBefore
  schedulePersist(entry)
}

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
 * If a cold first window holds fewer than `TURNS_PER_BLOCK` completed turns (e.g., a single long Chief-assigned
 * task turn whose opening kickoff sits beyond one 100-event snapshot), pull up to 4 older pages so the opening
 * message appears on first paint. Never runs when we already hold a full block.
 */
async function fillWindowToBlock(hub: string, sid: string): Promise<void> {
  const entry = storeEnsure(hub, sid)
  if (entry.loadingOlder || !entry.hasMoreBefore || entry.beforeSeq === null) return
  if (rootTurnEnds(entry.events) >= TURNS_PER_BLOCK && !startsMidTurn(entry.events)) return
  entry.loadingOlder = true
  notify(hub, sid)
  try {
    for (let page = 0; page < 4 && entry.hasMoreBefore && entry.beforeSeq !== null; page++) {
      if (rootTurnEnds(entry.events) >= TURNS_PER_BLOCK && !startsMidTurn(entry.events)) break
      const older = await fetchPage(sid, entry.beforeSeq)
      if (older.events.length === 0) { entry.hasMoreBefore = false; break }
      const oldest = entry.events[0]?.seq ?? Number.POSITIVE_INFINITY
      const add = older.events.filter((e) => e.seq < oldest)
      if (add.length > 0) entry.events = [...add, ...entry.events]
      entry.beforeSeq = add[0]?.seq ?? entry.beforeSeq
      entry.hasMoreBefore = older.hasMore
      entry.carryHasMore = older.hasMore
      project(entry)
      notify(hub, sid)
      schedulePersist(entry)
    }
  } catch { /* tail stays usable; next open retries */ } finally {
    entry.loadingOlder = false
    notify(hub, sid)
  }
}

/**
 * Guarantee an opened session has at least one block (e.g. a Chief kickoff sitting beyond one snapshot,
 * or a session whose opening visible event sits mid-turn). No-op when we already hold a clean block.
 */
export async function ensureOpeningBlock(hub: string, sid: string): Promise<void> {
  const entry = storeGet(hub, sid)
  if (!entry) return
  if (findSeqGaps(entry.events).length > 0) {
    await healInternalGaps(hub, sid)
  }
  if ((rootTurnEnds(entry.events) < TURNS_PER_BLOCK || startsMidTurn(entry.events)) && entry.hasMoreBefore && entry.carry.length === 0) {
    await fillWindowToBlock(hub, sid)
  }
}

const externalSyncTriedAt = new Map<string, number>()

/** Load (or refresh) one session's snapshot. Concurrent calls for the same key share one request (upgrading prefetch -> full open). */
export async function ensureSnapshot(hub: string, sid: string, o: { history?: boolean; prefetch?: boolean; authoritative?: boolean } = {}): Promise<void> {
  const key = keyOf(hub, sid)
  const running = inflight.get(key)
  if (running) {
    await running
    if (o.prefetch) return
    const cur = entries.get(key)
    if (cur && cur.events.length > 0 && findSeqGaps(cur.events).length === 0) return
  }
  const p = (async () => {
    const entry = storeEnsure(hub, sid)
    try {
      const p2 = await protocol()
      await hydrateFromCache(hub, sid)
      let raw = await hubClient.get<unknown>(
        `/api/v1/sessions/${encodeURIComponent(sid)}/snapshot`,
        { query: o.prefetch ? { limit: SNAPSHOT_LIMIT, prefetch: '1' } : { limit: SNAPSHOT_LIMIT } },
      )
      let parsed = p2.SnapshotResponseSchema.safeParse(raw)
      if (!parsed.success) throw new ApiError('E_VALIDATION', 'snapshot failed validation')
      let snap = parsed.data as SnapshotResponse
      // Compatibility fallback for older remote Hubs without lazy `/snapshot` catch-up:
      // if an opened external session still has 0 events, trigger `POST /sync-external` once and re-read `/snapshot`.
      if (
        !o.prefetch
        && snap.events.length === 0
        && snap.session.startedBy === 'device'
        && Boolean(snap.session.engineRef)
        && Date.now() - (externalSyncTriedAt.get(key) ?? 0) > 15_000
      ) {
        externalSyncTriedAt.set(key, Date.now())
        await hubClient.post(`/api/v1/sessions/${encodeURIComponent(sid)}/sync-external`, {}).catch(() => undefined)
        raw = await hubClient.get<unknown>(`/api/v1/sessions/${encodeURIComponent(sid)}/snapshot`, { query: { limit: SNAPSHOT_LIMIT } })
        parsed = p2.SnapshotResponseSchema.safeParse(raw)
        if (parsed.success) snap = parsed.data as SnapshotResponse
      }
      applySnapshot(entry, snap, { authoritative: o.authoritative })
      notify(hub, sid)
      // Heal ANY internal seq hole (whether between old local cache and fresh snapshot, from live SSE frames
      // that raced hydrateFromCache, or from a previously-corrupted disk cache).
      if (findSeqGaps(entry.events).length > 0) {
        if (o.prefetch) {
          void healInternalGaps(hub, sid).catch(() => undefined)
        } else {
          await healInternalGaps(hub, sid)
        }
      }
      // Background sidebar prefetch ONLY warms the snapshot tail — never issue /history calls for unopened sessions!
      if (o.prefetch) return
      // Guarantee single-long-turn opening prompt (Chief kickoff) or mid-turn head is on screen
      if ((rootTurnEnds(entry.events) < TURNS_PER_BLOCK || startsMidTurn(entry.events)) && entry.hasMoreBefore && entry.carry.length === 0) {
        await fillWindowToBlock(hub, sid)
      }
      // Silently prefetch ONE older block into `entry.chunk` (outside rendered DOM) so top-scroll reveal is instant!
      // When `history: false`, only cut locally from `carry` if it already holds a full block (0 extra /history requests on cached reopen).
      if (o.history !== false || rootTurnEnds(entry.carry) >= TURNS_PER_BLOCK) {
        void prefetchOlder(hub, sid).catch(() => undefined)
      }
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

async function collectSequential(sid: string, entry: SessionEntry): Promise<{ events: SessionEvent[]; hasMore: boolean }> {
  let events = entry.carry.slice()
  let cursor: number | null = events[0]?.seq ?? entry.beforeSeq
  let hasMore = events.length > 0 ? entry.carryHasMore : entry.hasMoreBefore
  let pages = 0
  const ended = (): number => rootTurnEnds(events)
  while (hasMore && ended() < TURNS_PER_BLOCK && cursor !== null && pages < MAX_BLOCK_PAGES && events.length < 1600) {
    const page = await fetchPage(sid, cursor)
    pages++
    if (page.events.length === 0) { hasMore = false; break }
    events = [...page.events, ...events]
    cursor = page.events[0]?.seq ?? null
    hasMore = page.hasMore
  }
  return { events, hasMore }
}

async function collectBlock(sid: string, entry: SessionEntry): Promise<{ chunk: SessionEvent[]; rest: SessionEvent[]; hasMore: boolean }> {
  let events = entry.carry.slice()
  let cursor: number | null = events[0]?.seq ?? entry.beforeSeq
  let hasMore = events.length > 0 ? entry.carryHasMore : entry.hasMoreBefore
  let batchFailed = false
  const ended = (): number => rootTurnEnds(events)

  // Fast local path: if `carry` already holds >= TURNS_PER_BLOCK completed turns (or all remaining history), zero network!
  if (ended() >= TURNS_PER_BLOCK || !hasMore) {
    const cut = blockStartIndex(events, TURNS_PER_BLOCK)
    return { chunk: events.slice(cut), rest: events.slice(0, cut), hasMore: cut > 0 ? true : hasMore }
  }

  while (!batchFailed && hasMore && ended() < TURNS_PER_BLOCK && cursor !== null && events.length < 2400) {
    const cursors = [cursor, cursor - BLOCK_PAGE, cursor - 2 * BLOCK_PAGE].filter((c) => c > 0)
    if (cursors.length < 2) { batchFailed = true; break }
    let pages: Awaited<ReturnType<typeof fetchPage>>[]
    try { pages = await Promise.all(cursors.map((c) => fetchPage(sid, c))) } catch { batchFailed = true; break }
    const merged = [...events, ...pages.flatMap((p) => p.events)].sort((a, b) => a.seq - b.seq)
    const dedup = merged.filter((e, i) => i === 0 || e.seq !== merged[i - 1]!.seq)
    const contiguous = dedup.length > 0 && dedup[dedup.length - 1]!.seq - dedup[0]!.seq + 1 === dedup.length
    if (!contiguous) { batchFailed = true; break }
    events = dedup
    cursor = events[0]?.seq ?? null
    // `cursors` runs newest-to-oldest (`cursor`, `cursor - BLOCK_PAGE`, ...), so the last page determines whether
    // even older history remains beyond the batch.
    hasMore = pages[pages.length - 1]?.hasMore === true
  }
  if (batchFailed) {
    const sequential = await collectSequential(sid, entry)
    events = sequential.events
    hasMore = sequential.hasMore
  }
  const cut = blockStartIndex(events, TURNS_PER_BLOCK)
  return { chunk: events.slice(cut), rest: events.slice(0, cut), hasMore: cut > 0 ? true : hasMore }
}

/** Fetch one older block into `entry.chunk` WITHOUT merging it, so the rendered window stays untouched. */
export async function prefetchOlder(hub: string, sid: string): Promise<void> {
  const key = keyOf(hub, sid)
  const existing = prefetching.get(key)
  if (existing) return existing
  const entry = storeEnsure(hub, sid)
  if (entry.loadingOlder || entry.chunk !== null || !entry.hasMoreBefore || entry.beforeSeq === null) return
  const baseBeforeSeq = entry.beforeSeq
  const baseCarryLen = entry.carry.length
  let p!: Promise<void>
  p = (async () => {
    try {
      const block = await collectBlock(sid, entry)
      // Discard stale result if `revealOlder`, `reset`, or another load moved the cursor while we were in flight.
      if (entry.beforeSeq !== baseBeforeSeq || entry.carry.length !== baseCarryLen || entry.chunk !== null) return
      if (block.chunk.length === 0) { entry.hasMoreBefore = false; notify(hub, sid); return }
      entry.chunk = block.chunk
      entry.chunkRest = block.rest
      entry.chunkHasMore = block.hasMore
      entry.chunkCursor = block.chunk[0]?.seq ?? null
      notify(hub, sid)
    } catch { /* keep tail usable; next scroll retries */ } finally {
      if (prefetching.get(key) === p) prefetching.delete(key)
    }
  })()
  prefetching.set(key, p)
  return p
}

/**
 * Reveal the next block (0ms instant when prefetched/carried, otherwise fetches with top spinner), then silently
 * prefetches the next block. Called when the reader reaches the top of the transcript.
 */
export async function revealOlder(hub: string, sid: string): Promise<'revealed' | 'loading' | 'empty' | 'error'> {
  const key = keyOf(hub, sid)
  const entry = storeEnsure(hub, sid)
  if (entry.loadingOlder || entry.revealing) return 'loading'
  entry.revealing = true
  let spinnerOn = false
  const consumeChunk = (): 'revealed' => {
    const block = entry.chunk!
    entry.carry = entry.chunkRest
    entry.carryHasMore = entry.chunkHasMore
    entry.chunk = null
    entry.chunkRest = []
    entry.chunkHasMore = false
    entry.chunkCursor = null
    entry.hasMoreBefore = entry.carry.length > 0 || entry.carryHasMore
    applyEvents(entry, block)
    if (entry.events.length) entry.beforeSeq = entry.events[0]?.seq ?? entry.beforeSeq
    if (spinnerOn) { entry.loadingOlder = false; spinnerOn = false }
    notify(hub, sid)
    flushEntry(hub, sid)
    if (entry.carry.length > 0) void prefetchOlder(hub, sid).catch(() => undefined)
    return 'revealed'
  }
  try {
    if (entry.chunk !== null && entry.chunk.length > 0) {
      return consumeChunk()
    }
    // If a background `prefetchOlder` for this exact cursor is already in flight, await it instead of issuing a
    // duplicate `/history` batch that races with it.
    const inFlightPrefetch = prefetching.get(key)
    if (inFlightPrefetch) {
      entry.loadingOlder = true
      spinnerOn = true
      notify(hub, sid)
      try { await inFlightPrefetch } catch { /* fall through to direct fetch */ }
      if (entry.chunk !== null && entry.chunk.length > 0) {
        return consumeChunk()
      }
    }
    if (!entry.hasMoreBefore || entry.beforeSeq === null) return 'empty'
    if (!spinnerOn) {
      entry.loadingOlder = true
      spinnerOn = true
      notify(hub, sid)
    }
    try {
      const block = await collectBlock(sid, entry)
      if (block.chunk.length > 0) {
        entry.carry = block.rest
        entry.carryHasMore = block.hasMore
        entry.hasMoreBefore = entry.carry.length > 0 || entry.carryHasMore
        applyEvents(entry, block.chunk)
        if (entry.events.length) entry.beforeSeq = entry.events[0]?.seq ?? entry.beforeSeq
        flushEntry(hub, sid)
      } else {
        entry.hasMoreBefore = false
      }
      entry.loadingOlder = false
      spinnerOn = false
      notify(hub, sid)
      return block.chunk.length > 0 ? 'revealed' : 'empty'
    } catch (e) {
      entry.lastError = asErr(e)
      entry.loadingOlder = false
      spinnerOn = false
      notify(hub, sid)
      return 'error'
    } finally {
      if (spinnerOn) {
        entry.loadingOlder = false
        spinnerOn = false
        notify(hub, sid)
      }
      if (entry.hasMoreBefore && entry.chunk === null && entry.carry.length > 0) {
        void prefetchOlder(hub, sid).catch(() => undefined)
      }
    }
  } finally {
    if (spinnerOn) {
      entry.loadingOlder = false
      notify(hub, sid)
    }
    entry.revealing = false
  }
}

/**
 * Detect and heal every internal `seq` gap in `entry.events` by paging `/history` backwards from the right edge of
 * each gap (newest gap first, up to `MAX_GAP_PAGES * BLOCK_PAGE` = 12,000 events).
 *
 * Invariant: if a gap exceeds the heal budget or cannot be fetched (network/pruned), we NEVER leave two disconnected
 * time periods glued together in `entry.events` — we trim the stale pre-gap prefix, preserve the contiguous post-gap
 * tail, mark `hasMoreBefore = true`, and replace the local cache so scrolling up cleanly loads older history.
 */
export async function healInternalGaps(hub: string, sid: string): Promise<void> {
  const key = keyOf(hub, sid)
  const existing = gapHealing.get(key)
  if (existing) return existing
  const run = (async () => {
    const entry = storeGet(hub, sid)
    if (!entry) return
    const gaps = findSeqGaps(entry.events)
    if (gaps.length === 0) return

    let trimmedToSeq: number | null = null
    let pagesUsed = 0

    // Heal from the newest gap backwards so the most recent turns are always restored first.
    for (let gi = gaps.length - 1; gi >= 0; gi--) {
      const gap = gaps[gi]!
      let cursor = gap.toExclusive
      let closed = false
      let transientError = false
      try {
        while (cursor > gap.fromExclusive + 1 && pagesUsed < MAX_GAP_PAGES) {
          const page = await fetchPage(sid, cursor, BLOCK_PAGE)
          pagesUsed++
          if (page.events.length === 0) break
          const inGap = page.events.filter((e) => e.seq > gap.fromExclusive && e.seq < gap.toExclusive)
          if (inGap.length > 0) applyEvents(entry, inGap)
          const oldestSeq = page.events[0]!.seq
          if (oldestSeq >= cursor) break
          cursor = oldestSeq
          if (cursor <= gap.fromExclusive + 1) {
            closed = true
            break
          }
          if (!page.hasMore) break
        }
      } catch {
        transientError = true
      }
      if (!closed && !transientError && cursor > gap.fromExclusive + 1) {
        // Confirmed unbridgeable (gap > 12,000 events or pruned on Hub): trim the disconnected stale prefix
        // so we never keep or persist two disjoint time periods glued together.
        trimmedToSeq = cursor
        break
      }
    }

    if (trimmedToSeq !== null) {
      const contiguousTail = entry.events.filter((e) => e.seq >= trimmedToSeq)
      entry.events = contiguousTail
      entry.beforeSeq = contiguousTail[0]?.seq ?? trimmedToSeq
      entry.lastSeq = contiguousTail.length ? contiguousTail[contiguousTail.length - 1]!.seq : entry.lastSeq
      entry.hasMoreBefore = true
      entry.carry = []
      entry.carryHasMore = true
      entry.chunk = null
      entry.chunkRest = []
      entry.chunkHasMore = false
      entry.chunkCursor = null
      project(entry)
      notify(hub, sid)
      await cacheDrop(entry.space, sid)
      flushEntry(hub, sid)
      return
    }

    notify(hub, sid)
    if (findSeqGaps(entry.events).length === 0) {
      flushEntry(hub, sid)
    }
  })().finally(() => {
    if (gapHealing.get(key) === run) gapHealing.delete(key)
  })
  gapHealing.set(key, run)
  return run
}

/** Background warm-up: make opening this session a local 0ms paint. Safe to call repeatedly (TTL + in-flight dedupe). */
export function prefetchSession(hub: string, sid: string, maxAgeMs = PREFETCH_TTL_MS): void {
  if (!hub || !sid) return
  const entry = entries.get(keyOf(hub, sid))
  if (entry && entry.fetchedAt > 0 && Date.now() - entry.fetchedAt < maxAgeMs) return
  void ensureSnapshot(hub, sid, { history: false, prefetch: true }).catch(() => { /* prefetch failures stay silent; opening retries */ })
}

/** Mark all cached sessions for `hub` as stale without wiping `events`/`fetchedAt` (0ms warm paint, background revalidate). */
export function storeMarkAllStale(hub: string): void {
  for (const entry of entries.values()) {
    if (entry.hub === hub) entry.stale = true
  }
}

/** Re-align every open session after a mux reconnect or global reset. */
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
  entries.clear(); open.clear(); listeners.clear(); notifyQueue.clear(); inflight.clear(); gapHealing.clear(); prefetching.clear(); externalSyncTriedAt.clear()
  if (notifyFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(notifyFrame)
  notifyFrame = null
  proto = null; protoPromise = null
}
