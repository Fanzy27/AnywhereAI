// Data cache for pages: instant revisit (stale-while-revalidate) + a small persistent snapshot store.
//
// Why: every page in this app gets its data from the store (mock data today, the backend later). Pages that fetch
// asynchronously currently show a skeleton on every visit, so switching back to a page you just looked at "flashes".
// Two tools here:
//
//   useCached(key, fetcher, { ttl })  — returns the last value immediately (no skeleton), refreshes in the background.
//   snapshot(key) / persist(key, v)   — tiny JSON in localStorage so the last value survives a reload.
//
// Nothing here is page-specific; pages opt in by wrapping their async load. The keep-alive host in App.tsx already
// preserves component state for visited pages, so this layer only matters for (a) the first render of a page,
// (b) pages evicted from the keep-alive LRU, and (c) a reload / relaunch.
import { useCallback, useEffect, useRef, useState } from 'react'

/* ---------------- memory + persisted snapshot ---------------- */

interface Entry { value: unknown; at: number }
const mem = new Map<string, Entry>()
const inFlight = new Map<string, Promise<unknown>>()
const keyListeners = new Map<string, Set<() => void>>()
const LS_PREFIX = 'aa.cache.'
const LS_MAX_BYTES = 200_000   // one snapshot larger than this is not worth the main-thread JSON cost
let lsBudget = 512_000         // total across all snapshots; trimmed oldest-first when exceeded

function subscribeKey(key: string, fn: () => void): () => void {
  let set = keyListeners.get(key)
  if (!set) { set = new Set(); keyListeners.set(key, set) }
  set.add(fn)
  return () => {
    set!.delete(fn)
    if (set!.size === 0) keyListeners.delete(key)
  }
}
function notifyKey(key: string): void {
  const set = keyListeners.get(key)
  if (!set) return
  for (const fn of set) { try { fn() } catch { /* isolate subscriber */ } }
}

const readLS = (key: string): Entry | null => {
  try {
    const raw = localStorage.getItem(LS_PREFIX + key)
    if (!raw) return null
    const e = JSON.parse(raw) as Entry
    return typeof e?.at === 'number' ? e : null
  } catch { return null }
}

function trimLS() {
  try {
    const keys = Object.keys(localStorage).filter((k) => k.startsWith(LS_PREFIX))
    const rows = keys.map((k) => ({ k, size: (localStorage.getItem(k) || '').length, at: Number(readLS(k.slice(LS_PREFIX.length))?.at) || 0 }))
    let total = rows.reduce((n, r) => n + r.size, 0)
    if (total <= lsBudget) return
    rows.sort((a, b) => a.at - b.at)
    for (const r of rows) { if (total <= lsBudget) break; localStorage.removeItem(r.k); total -= r.size }
  } catch { /* private mode / quota: snapshots are optional */ }
}

/** Last value for `key`, from memory or the persisted snapshot. Cheap enough to call during render. */
export function snapshot<T>(key: string): { value: T; at: number } | null {
  const e = mem.get(key) ?? readLS(key)
  if (!e) return null
  mem.set(key, e)
  return { value: e.value as T, at: e.at }
}

/** Store `value` for `key`. `persist: true` also writes it to localStorage (best effort, trimmed by size/age). */
export function put<T>(key: string, value: T, persist = false) {
  const at = Date.now()
  mem.set(key, { value, at })
  notifyKey(key)
  if (!persist) return
  try {
    const raw = JSON.stringify({ value, at })
    if (raw.length > LS_MAX_BYTES) return
    localStorage.setItem(LS_PREFIX + key, raw)
    trimLS()
  } catch { /* quota / private mode */ }
}

/** Drop a cached value (after a destructive change that makes the snapshot wrong). */
export function invalidate(key: string) {
  mem.delete(key)
  try { localStorage.removeItem(LS_PREFIX + key) } catch { /* ignore */ }
}

/** Test/QA hook: pretend the browser is short on space. */
export function __setSnapshotBudget(bytes: number) { lsBudget = bytes; trimLS() }

/* ---------------- stale-while-revalidate ---------------- */

export interface Cached<T> {
  /** Last known value — undefined only on a genuinely cold first visit. */
  data: T | undefined
  /** True while a background refresh is in flight (page can show a thin progress line instead of a skeleton). */
  refreshing: boolean
  /** True when `data` is older than `ttl`. */
  stale: boolean
  /** Rejections from the fetcher (kept; the page decides what to show). */
  error: unknown
  /** Force a refresh now (pull-to-refresh, retry button). Optional `coalesceMs` skips redundant refreshes if updated recently. */
  refresh: (opts?: { coalesceMs?: number }) => Promise<void>
}

export interface CachedOptions {
  /** Milliseconds before data counts as stale. Default 30s. */
  ttl?: number
  /** Also persist to localStorage so a reload shows the last data instantly. Default false. */
  persist?: boolean
  /** Skip the fetch entirely (e.g. no id yet). */
  enabled?: boolean
}

/**
 * Stale-while-revalidate over any async read.
 *
 *   const { data, refreshing, stale, refresh } = useCached(`inbox:${lang}`, () => api.inbox(), { ttl: 30_000 })
 *   if (!data) return <Skeleton/>          // cold only
 *   return <List dim={stale} items={data}/>
 *
 * The returned value never goes back to undefined while `key` stays the same, so a revisit renders content on the
 * very first frame — which is what removes the skeleton flash.
 */
export function useCached<T>(key: string, fetcher: () => Promise<T> | T, opts: CachedOptions = {}): Cached<T> {
  const { ttl = 30_000, persist = false, enabled = true } = opts
  const [state, setState] = useState<{ key: string; data: T | undefined; at: number; error: unknown; refreshing: boolean }>(() => {
    const hit = snapshot<T>(key)
    return { key, data: hit?.value, at: hit?.at ?? 0, error: null, refreshing: false }
  })
  const fetchRef = useRef(fetcher); fetchRef.current = fetcher
  const seq = useRef(0)
  const activeKey = useRef(key)
  if (activeKey.current !== key) { activeKey.current = key; seq.current++ }
  const hit = state.key === key ? null : snapshot<T>(key)
  const current = state.key === key ? state : { key, data: hit?.value, at: hit?.at ?? 0, error: null, refreshing: false }

  const run = useCallback(async (force = false, coalesceMs = 0) => {
    if (activeKey.current !== key) return
    const hit = snapshot<T>(key)
    const now = Date.now()
    const fresh = hit && !force && now - hit.at < ttl
    const coalesced = hit && force && coalesceMs > 0 && now - hit.at < coalesceMs
    // Adopt anything newer that another component already fetched for this key.
    setState((s) => s.key !== key ? { key, data: hit?.value, at: hit?.at ?? 0, error: null, refreshing: false } : (hit && hit.at > s.at ? { ...s, data: hit.value, at: hit.at, error: null } : s))
    if (fresh || coalesced) return
    const mine = ++seq.current
    setState((s) => ({ ...s, refreshing: true }))
    try {
      let pending = inFlight.get(key) as Promise<T> | undefined
      if (!pending) {
        pending = Promise.resolve(fetchRef.current()).then((value) => {
          put(key, value, persist)
          return value
        })
        inFlight.set(key, pending)
        void pending.finally(() => { if (inFlight.get(key) === pending) inFlight.delete(key) }).catch(() => {})
      }
      const value = await pending
      if (mine !== seq.current) return
      const updated = snapshot<T>(key)
      setState({ key, data: value, at: updated?.at ?? Date.now(), error: null, refreshing: false })
    } catch (error) {
      if (mine !== seq.current) return
      setState((s) => ({ ...s, error, refreshing: false }))
    }
  }, [key, ttl, persist])

  useEffect(() => {
    if (!enabled) return
    const off = subscribeKey(key, () => {
      const hit = snapshot<T>(key)
      if (!hit) return
      setState((s) => (s.key !== key || hit.at >= s.at ? { key, data: hit.value, at: hit.at, error: null, refreshing: false } : s))
    })
    void run()
    return () => { off(); seq.current++ }
  }, [enabled, key, run])

  const refresh = useCallback((opts?: { coalesceMs?: number }) => run(true, opts?.coalesceMs ?? 0), [run])
  const age = Date.now() - current.at
  return { data: current.data, refreshing: current.refreshing, stale: current.at === 0 || age > ttl, error: current.error, refresh }
}

/* ---------------- helpers ---------------- */

/** Run work when the browser is idle (chunk prefetch, warm-up). Falls back to a timeout in old WebViews. */
export function onIdle(fn: () => void, timeout = 1500): () => void {
  const ric = (window as any).requestIdleCallback as undefined | ((cb: () => void, o?: { timeout: number }) => number)
  if (ric) { const id = ric(fn, { timeout }); return () => (window as any).cancelIdleCallback?.(id) }
  const t = window.setTimeout(fn, Math.min(timeout, 300))
  return () => window.clearTimeout(t)
}
