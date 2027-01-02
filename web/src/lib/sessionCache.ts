/**
 * Local, durable session cache (IndexedDB) — the device's copy of what it has already seen.
 *
 * The hub stays the source of truth, but a chat view must not re-download a session's history every time it opens: the
 * loaded window is persisted here and painted synchronously-ish on the next open, then only the small tail delta is
 * fetched. Bounded by `MAX_CACHED_EVENTS` per session (oldest events dropped first).
 *
 * No dependency: raw IndexedDB with an in-memory fallback when it is unavailable (tests, private-mode quirks).
 */
import type { SessionEvent } from './api/protocol'

const DB_NAME = 'anywhereai-local'
const DB_VERSION = 1
const STORE = 'sessions'
/** Keep at most this many events per session in local cache (high enough for dozens of streaming turns). */
export const MAX_CACHED_EVENTS = 50_000

export interface CachedSession {
  hub: string
  id: string
  events: SessionEvent[]
  /** Durable seq of the last event we hold. */
  lastSeq: number
  /** Monotonic timeline revision bumped on destructive rewind/reset (0 = initial generation). */
  timelineRev?: number
  /** Oldest seq we hold on disk; the cursor for paging further back. */
  beforeSeq: number | null
  /** Oldest seq of the revealed DOM window (events older than this restore straight into `carry` for 0ms scroll-up). */
  windowStartSeq?: number | null
  hasMoreBefore: boolean
  updatedAt: number
}

/** Fallback in-memory LRU cap (only used when neither Desktop JSONL nor IndexedDB is available). */
const MEMORY_FALLBACK_LRU = 32
/** Max desktop session seq-dedupe tables retained in memory (aligned with sessionStore STORE_LRU). */
const PERSISTED_SEQS_LRU = 48

const memory = new Map<string, CachedSession>()
/** Seqs already present in the device JSONL, per space+session (`seq -> isCoalesced`): append-only, so only new seqs or raw upgrades over coalesced seqs are written. */
const persistedSeqs = new Map<string, Map<number, boolean>>()

function setMemoryFallback(key: string, value: CachedSession): void {
  memory.delete(key)
  memory.set(key, value)
  while (memory.size > MEMORY_FALLBACK_LRU) {
    const oldest = memory.keys().next().value
    if (oldest === undefined) break
    memory.delete(oldest)
  }
}

function setPersistedSeqs(key: string, seen: Map<number, boolean>): void {
  persistedSeqs.delete(key)
  persistedSeqs.set(key, seen)
  while (persistedSeqs.size > PERSISTED_SEQS_LRU) {
    const oldest = persistedSeqs.keys().next().value
    if (oldest === undefined) break
    persistedSeqs.delete(oldest)
  }
}

/** Diagnostic/test hook exposing in-memory fallback map sizes. */
export function __sessionCacheDebugStats(): { memoryEntries: number; persistedSeqSessions: number } {
  return { memoryEntries: memory.size, persistedSeqSessions: persistedSeqs.size }
}

const isCoalescedEvent = (e: SessionEvent): boolean => {
  const from = (e as { coalescedFromSeq?: unknown }).coalescedFromSeq
  return typeof from === 'number' && Number.isInteger(from) && from >= 0 && from < e.seq
}

/**
 * Desktop shell bridge: an append-only JSONL file per session in the device data dir (main process). When present it is
 * the primary cache (survives restarts, append-only, no IndexedDB quota surprises); the IndexedDB path stays for
 * Web/PWA/mobile where no file system is available.
 */
interface NativeSessionLog {
  read(space: string, id: string): Promise<{ ok: boolean; value?: unknown; error?: string }>
  append(space: string, id: string, events: unknown[]): Promise<{ ok: boolean; value?: { appended: number; lastSeq: number }; error?: string }>
  meta(space: string, id: string): Promise<{ ok: boolean; value?: { lastSeq?: number; timelineRev?: number; beforeSeq?: number | null; windowStartSeq?: number | null; hasMoreBefore?: boolean; updatedAt?: number }; error?: string }>
  setMeta(space: string, id: string, meta: unknown): Promise<{ ok: boolean; error?: string }>
  drop(space: string, id: string): Promise<{ ok: boolean; error?: string }>
}
const nativeLog = (): NativeSessionLog | undefined => (typeof window === 'undefined' ? undefined : (window as unknown as { aaSessionLog?: NativeSessionLog }).aaSessionLog)
const keyOf = (hub: string, id: string): string => `${hub}\u0000${id}`
const cacheQueues = new Map<string, Promise<unknown>>()
function enqueueCacheOp<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = cacheQueues.get(key) ?? Promise.resolve()
  const run = prev.catch(() => undefined).then(task)
  const cleanup = run.finally(() => {
    if (cacheQueues.get(key) === cleanup) cacheQueues.delete(key)
  })
  cacheQueues.set(key, cleanup)
  return run
}
let dbPromise: Promise<IDBDatabase | null> | null = null

function open(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  dbPromise ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => { const db = req.result; if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE) }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    } catch { resolve(null) }
  })
  return dbPromise
}

function txDone(tx: IDBTransaction): Promise<boolean> {
  return new Promise((resolve) => {
    tx.oncomplete = () => resolve(true)
    tx.onerror = () => resolve(false)
    tx.onabort = () => resolve(false)
  })
}

export function cacheLoad(hub: string, id: string): Promise<CachedSession | undefined> {
  return enqueueCacheOp(keyOf(hub, id), () => cacheLoadImpl(hub, id))
}

async function cacheLoadImpl(hub: string, id: string): Promise<CachedSession | undefined> {
  const native = nativeLog()
  if (native !== undefined) {
    try {
      const [events, meta] = await Promise.all([native.read(hub, id), native.meta(hub, id)])
      const list = Array.isArray(events.value) ? (events.value as SessionEvent[]) : []
      if (list.length > 0) {
        const seen = new Map<number, boolean>()
        for (const e of list) seen.set(e.seq, isCoalescedEvent(e))
        setPersistedSeqs(keyOf(hub, id), seen)
        const m = (meta.value ?? {}) as { lastSeq?: number; timelineRev?: number; beforeSeq?: number | null; windowStartSeq?: number | null; hasMoreBefore?: boolean; updatedAt?: number }
        const clipped = list.length > MAX_CACHED_EVENTS
        const sliced = clipped ? list.slice(list.length - MAX_CACHED_EVENTS) : list
        const oldestSeq = sliced[0]?.seq ?? m.beforeSeq ?? null
        const windowStartSeq = typeof m.windowStartSeq === 'number' && oldestSeq !== null && m.windowStartSeq >= oldestSeq
          ? m.windowStartSeq
          : null
        return {
          hub,
          id,
          events: sliced,
          lastSeq: Math.max(m.lastSeq ?? 0, sliced[sliced.length - 1]?.seq ?? 0),
          ...(typeof m.timelineRev === 'number' && m.timelineRev >= 0 ? { timelineRev: Math.trunc(m.timelineRev) } : {}),
          beforeSeq: oldestSeq,
          windowStartSeq,
          hasMoreBefore: m.hasMoreBefore === true || clipped,
          updatedAt: m.updatedAt ?? Date.now(),
        }
      }
    } catch { /* fall through to IndexedDB */ }
  }
  const key = keyOf(hub, id)
  const mem = memory.get(key)
  if (mem) {
    setMemoryFallback(key, mem)
    return mem
  }
  const db = await open()
  if (!db) return undefined
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readonly')
      const req = tx.objectStore(STORE).get(key)
      req.onsuccess = () => resolve(req.result as CachedSession | undefined)
      req.onerror = () => resolve(undefined)
    } catch { resolve(undefined) }
  })
}

/** Max events per desktop IPC `native.append` batch (must stay <= desktop MAX_EVENTS_PER_CALL=5000). */
const NATIVE_APPEND_BATCH = 2000

/** Persist the loaded window. Never throws: a cache miss must not break the chat. */
export function cacheSave(rec: CachedSession): Promise<void> {
  return enqueueCacheOp(keyOf(rec.hub, rec.id), () => cacheSaveImpl(rec))
}

async function cacheSaveImpl(rec: CachedSession): Promise<void> {
  const native = nativeLog()
  if (native !== undefined) {
    try {
      const key = keyOf(rec.hub, rec.id)
      const seen = persistedSeqs.get(key) ?? new Map<number, boolean>()
      const fresh = rec.events.filter((e) => {
        const prev = seen.get(e.seq)
        if (prev === undefined) return true
        // Re-append when an authoritative raw DB event supersedes a previously persisted coalesced frame.
        return prev === true && !isCoalescedEvent(e)
      })
      let ok = true
      for (let i = 0; i < fresh.length; i += NATIVE_APPEND_BATCH) {
        const batch = fresh.slice(i, i + NATIVE_APPEND_BATCH)
        const appended = await native.append(rec.hub, rec.id, batch)
        if (!appended.ok) { ok = false; break }
        for (const e of batch) seen.set(e.seq, isCoalescedEvent(e))
      }
      if (ok) {
        setPersistedSeqs(key, seen)
        await native.setMeta(rec.hub, rec.id, {
          lastSeq: rec.lastSeq,
          ...(typeof rec.timelineRev === 'number' && rec.timelineRev >= 0 ? { timelineRev: Math.trunc(rec.timelineRev) } : {}),
          beforeSeq: rec.beforeSeq,
          windowStartSeq: rec.windowStartSeq ?? null,
          hasMoreBefore: rec.hasMoreBefore,
          updatedAt: rec.updatedAt,
        })
        memory.delete(key)
        return
      }
    } catch { /* fall back to IndexedDB */ }
  }
  const clipped = rec.events.length > MAX_CACHED_EVENTS
  const events = clipped ? rec.events.slice(rec.events.length - MAX_CACHED_EVENTS) : rec.events
  const oldestSeq = events[0]?.seq ?? rec.beforeSeq
  const windowStartSeq = typeof rec.windowStartSeq === 'number' && oldestSeq !== null && rec.windowStartSeq >= oldestSeq
    ? rec.windowStartSeq
    : null
  const value: CachedSession = {
    ...rec,
    events,
    beforeSeq: oldestSeq,
    windowStartSeq,
    hasMoreBefore: rec.hasMoreBefore || clipped,
  }
  const key = keyOf(rec.hub, rec.id)
  const db = await open()
  if (!db) {
    setMemoryFallback(key, value)
    return
  }
  try {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).put(value, key)
    const ok = await txDone(tx)
    if (ok) {
      // Durable IndexedDB succeeded: never duplicate the full 50k-event snapshot in RAM (which would defeat sessionStore's LRU eviction).
      memory.delete(key)
    } else {
      // Async transaction abort/error (e.g. QuotaExceededError): keep bounded in-memory fallback so reload/switch doesn't lose data.
      setMemoryFallback(key, value)
    }
  } catch {
    setMemoryFallback(key, value)
  }
}

export function cacheDrop(hub: string, id: string): Promise<void> {
  return enqueueCacheOp(keyOf(hub, id), () => cacheDropImpl(hub, id))
}

async function cacheDropImpl(hub: string, id: string): Promise<void> {
  const key = keyOf(hub, id)
  persistedSeqs.delete(key)
  const native = nativeLog()
  if (native !== undefined) { try { await native.drop(hub, id) } catch { /* best-effort */ } }
  memory.delete(key)
  const db = await open()
  if (!db) return
  try { const tx = db.transaction(STORE, 'readwrite'); tx.objectStore(STORE).delete(key); await txDone(tx) } catch { /* best-effort */ }
}
