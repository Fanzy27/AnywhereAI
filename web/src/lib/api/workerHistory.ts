/**
 * Complete trace loader for read-only worker session drawers (`ReportWorkerDrawer` and `MonitorSessionDrawer`).
 *
 * Why a dedicated loader (instead of a bare `/snapshot?limit=200` call):
 *  - Each streaming `thought_delta` / `text_delta` token is stored as a separate raw `SessionEvent`. A single
 *    multi-step worker turn easily produces 500–2,000+ raw events, so a tail-only 200-event snapshot slices right
 *    into the middle of the last turn (truncating thinking mid-word and hiding earlier tool calls and turns).
 *  - `SnapshotResponseSchema` exposes `hasMoreBefore` (NOT `hasMore`, which is on `HistoryResponseSchema`).
 *  - Worker sessions (daily/weekly/monthly report workers and source-monitor windows) are short-lived multi-turn
 *    traces whose drawer explicitly displays the full work trajectory, so we fetch `/snapshot?limit=500` and
 *    backfill `/history?limit=500` in 4-page parallel batches until the entire trace is loaded (or a generous
 *    safety cap is hit, keeping `hasMore: true` so the user can still scroll up to page further).
 */
import type { HubClient } from './client'
import type { Protocol, SessionEvent, SessionMeta } from './protocol'

/** Matches `LIMITS.maxPageEvents` and `sessionStore.ts` (`SNAPSHOT_LIMIT` / `BLOCK_PAGE`). */
export const WORKER_PAGE_LIMIT = 500
/** Parallel speculative `/history` pages per RTT when sequence numbers are dense. */
const PARALLEL_BATCH_PAGES = 4
/** Generous initial backfill cap (40 × 500 = 20,000 raw events — covers dozens of dense turns). */
export const WORKER_MAX_INITIAL_PAGES = 40
/** Extended cap if we are still inside an incomplete root turn (80 × 500 = 40,000 raw events). */
export const WORKER_MAX_MID_TURN_PAGES = 80
/** Pages fetched per manual scroll-up `loadOlderWorkerHistory` call when the initial cap was reached. */
export const WORKER_OLDER_BATCH_PAGES = 4

export interface WorkerTraceResult {
  session: SessionMeta
  events: SessionEvent[]
  hasMore: boolean
  oldestSeq: number | null
}

export interface WorkerOlderResult {
  events: SessionEvent[]
  hasMore: boolean
  oldestSeq: number | null
}

export interface WorkerLoadOptions {
  /** Override page size (primarily for tests). Defaults to `WORKER_PAGE_LIMIT` (500). */
  pageLimit?: number
  /** Override max backward pages during initial load (primarily for tests). */
  maxPages?: number
  /** Override extended mid-turn cap (primarily for tests). */
  maxMidTurnPages?: number
  /** Abort check called between network batches; when true, stops immediately without throwing. */
  isStale?: () => boolean
}

type WorkerClient = Pick<HubClient, 'get'>
type WorkerProto = Pick<Protocol, 'SnapshotResponseSchema' | 'HistoryResponseSchema'>

/** Merge two event lists for one session: dedupe by durable `seq`, keep ascending `seq` order. */
export function mergeEventsBySeq(
  older: readonly SessionEvent[],
  current: readonly SessionEvent[],
): SessionEvent[] {
  if (older.length === 0) return [...current]
  if (current.length === 0) return [...older]
  const bySeq = new Map<number, SessionEvent>()
  for (const ev of older) bySeq.set(ev.seq, ev)
  for (const ev of current) bySeq.set(ev.seq, ev)
  const merged = [...bySeq.values()]
  merged.sort((a, b) => a.seq - b.seq)
  return merged
}

const isRootEvent = (e: SessionEvent): boolean => (e.agentPath?.length ?? 0) === 0

const ROOT_MID_TURN_KINDS = new Set([
  'text_delta',
  'text_end',
  'reasoning',
  'tool_call_started',
  'tool_call_input_delta',
  'tool_call_input',
  'tool_call_progress',
  'tool_call_ended',
  'turn_yielded',
  'turn_ended',
])

/**
 * True when the oldest currently-loaded root event sits in the middle of a turn (e.g. a `reasoning` or
 * `tool_call_started` before any leading `user_message` / `turn_started` / `turn_active`), or holds only subagent events.
 */
function startsMidRootTurn(events: readonly SessionEvent[]): boolean {
  let sawSubagent = false
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    if (!isRootEvent(e)) {
      sawSubagent = true
      continue
    }
    if (e.kind === 'user_message' || e.kind === 'turn_started' || e.kind === 'turn_active') return false
    if (ROOT_MID_TURN_KINDS.has(e.kind)) return true
  }
  return sawSubagent
}

async function fetchHistoryPage(
  client: WorkerClient,
  proto: WorkerProto,
  sessionId: string,
  beforeOrderSeq: number,
  limit: number,
): Promise<{ events: SessionEvent[]; hasMore: boolean; nextBefore: number | null }> {
  const raw = await client.get<unknown>(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/history`,
    { query: { beforeOrderSeq, limit } },
  )
  const parsed = proto.HistoryResponseSchema.parse(raw)
  const events = parsed.events.filter((e) => e.sessionId === sessionId && e.seq < beforeOrderSeq)
  const nextBefore = parsed.nextBeforeOrderSeq ?? (events.length > 0 ? events[0]!.seq : null)
  const cursorAdvanced = nextBefore !== null && nextBefore < beforeOrderSeq
  const hasMore = parsed.hasMore === true && events.length > 0 && cursorAdvanced
  return { events, hasMore, nextBefore }
}

async function pageBackward(
  client: WorkerClient,
  proto: WorkerProto,
  sessionId: string,
  initialEvents: SessionEvent[],
  initialCursor: number | null,
  initialHasMore: boolean,
  opts: {
    pageLimit: number
    maxPages: number
    maxMidTurnPages: number
    isStale?: () => boolean
  },
): Promise<{ events: SessionEvent[]; hasMore: boolean; oldestSeq: number | null }> {
  let events = initialEvents
  let cursor = initialCursor
  let hasMore = initialHasMore
  let pagesFetched = 0
  let useSequential = false

  while (hasMore && cursor !== null && cursor > 0) {
    if (opts.isStale?.()) break
    const limitPages = startsMidRootTurn(events) ? opts.maxMidTurnPages : opts.maxPages
    if (pagesFetched >= limitPages) break

    const remaining = limitPages - pagesFetched
    const batchSize = (useSequential || cursor <= opts.pageLimit + 1)
      ? 1
      : Math.min(PARALLEL_BATCH_PAGES, remaining)

    const cursors: number[] = []
    for (let b = 0; b < batchSize; b++) {
      const c = cursor - b * opts.pageLimit
      if (c > 0) cursors.push(c)
    }
    if (cursors.length === 0) {
      hasMore = false
      break
    }

    if (cursors.length === 1) {
      let page: Awaited<ReturnType<typeof fetchHistoryPage>>
      try {
        page = await fetchHistoryPage(client, proto, sessionId, cursors[0]!, opts.pageLimit)
      } catch {
        // Non-fatal: preserve already-loaded events and keep `hasMore: true` so scrolling up can retry.
        break
      }
      pagesFetched++
      if (opts.isStale?.()) break
      if (page.events.length === 0) {
        hasMore = false
        break
      }
      events = mergeEventsBySeq(page.events, events)
      cursor = page.nextBefore ?? events[0]?.seq ?? null
      hasMore = page.hasMore
      continue
    }

    let pages: Awaited<ReturnType<typeof fetchHistoryPage>>[]
    try {
      pages = await Promise.all(
        cursors.map((c) => fetchHistoryPage(client, proto, sessionId, c, opts.pageLimit)),
      )
      pagesFetched += cursors.length
    } catch {
      // Fall back to sequential single-page reads on partial batch error.
      useSequential = true
      continue
    }
    if (opts.isStale?.()) break

    // `pages[0]` was requested at the exact current `cursor`, so it is always valid.
    const first = pages[0]!
    if (first.events.length === 0) {
      hasMore = false
      break
    }
    events = mergeEventsBySeq(first.events, events)
    cursor = first.nextBefore ?? first.events[0]!.seq
    hasMore = first.hasMore

    // Attach subsequent speculative pages only while each connects contiguously to the previous oldest seq.
    for (let pi = 1; pi < pages.length && hasMore; pi++) {
      const next = pages[pi]!
      if (next.events.length === 0) {
        hasMore = false
        break
      }
      const newestInNext = next.events[next.events.length - 1]!.seq
      if (cursor !== null && newestInNext === cursor - 1) {
        events = mergeEventsBySeq(next.events, events)
        cursor = next.nextBefore ?? next.events[0]!.seq
        hasMore = next.hasMore
      } else {
        // Sparse / non-contiguous seqs detected: finish sequentially from the exact cursor.
        useSequential = true
        break
      }
    }
  }

  const oldestSeq = events.length > 0 ? events[0]!.seq : cursor
  return { events, hasMore, oldestSeq }
}

/**
 * Load a worker session's snapshot and automatically backfill earlier `/history` pages so the drawer opens
 * with the full multi-turn work trajectory instead of a mid-turn tail slice.
 */
export async function loadWorkerSessionTrace(
  client: WorkerClient,
  proto: WorkerProto,
  sessionId: string,
  opts: WorkerLoadOptions = {},
): Promise<WorkerTraceResult> {
  const pageLimit = opts.pageLimit ?? WORKER_PAGE_LIMIT
  const maxPages = opts.maxPages ?? WORKER_MAX_INITIAL_PAGES
  const maxMidTurnPages = opts.maxMidTurnPages ?? Math.max(maxPages, WORKER_MAX_MID_TURN_PAGES)

  const raw = await client.get<unknown>(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot`,
    { query: { limit: pageLimit } },
  )
  const parsed = proto.SnapshotResponseSchema.parse(raw)
  const initialEvents = parsed.events.slice().sort((a, b) => a.seq - b.seq)
  const initialOldest = parsed.oldestOrderSeq ?? (initialEvents.length > 0 ? initialEvents[0]!.seq : null)
  const initialHasMore = parsed.hasMoreBefore === true && initialOldest !== null && initialOldest > 0

  if (!initialHasMore || opts.isStale?.() || maxPages <= 0) {
    return {
      session: parsed.session,
      events: initialEvents,
      hasMore: initialHasMore,
      oldestSeq: initialOldest,
    }
  }

  const filled = await pageBackward(client, proto, sessionId, initialEvents, initialOldest, initialHasMore, {
    pageLimit,
    maxPages,
    maxMidTurnPages,
    isStale: opts.isStale,
  })
  return {
    session: parsed.session,
    events: filled.events,
    hasMore: filled.hasMore,
    oldestSeq: filled.oldestSeq,
  }
}

/**
 * Fetch an additional chunk of older history when an unusually large worker session exceeded the initial cap.
 */
export async function loadOlderWorkerHistory(
  client: WorkerClient,
  proto: WorkerProto,
  sessionId: string,
  currentEvents: readonly SessionEvent[],
  beforeOrderSeq: number,
  opts: { pageLimit?: number; maxPages?: number; isStale?: () => boolean } = {},
): Promise<WorkerOlderResult> {
  const pageLimit = opts.pageLimit ?? WORKER_PAGE_LIMIT
  const maxPages = opts.maxPages ?? WORKER_OLDER_BATCH_PAGES
  return pageBackward(client, proto, sessionId, [...currentEvents], beforeOrderSeq, true, {
    pageLimit,
    maxPages,
    maxMidTurnPages: maxPages,
    isStale: opts.isStale,
  })
}
