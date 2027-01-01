/**
 * Per-session persistence & isolation for the right Inspector sidebar UI state
 * (`hidden`, `tab`, `manual`, `expanded`).
 *
 * Each session (`${hubScope}\u0000${sessionId}`) owns its own sidebar visibility, active tab,
 * manual-close latch, and fullscreen/expanded state. Opening or expanding the sidebar in one
 * session never leaks into another session, while switching back to (or reloading) the same
 * session restores its own state cleanly.
 */
import type { InspectorTab } from './useInspector'

export const INSPECTOR_PANEL_STORAGE_VERSION = 3
export const MAX_PERSISTED_INSPECTOR_SESSIONS = 100

export interface SessionInspectorState {
  hidden: boolean
  tab: InspectorTab
  manual: boolean
  expanded: boolean
}

export interface SessionInspectorDefaults {
  hidden: boolean
  tab: InspectorTab
  allowedTabs?: readonly InspectorTab[]
}

interface PersistedSessionEntry extends SessionInspectorState {
  updatedAt: number
}

interface StoredInspectorMap {
  version: typeof INSPECTOR_PANEL_STORAGE_VERSION
  sessions: Record<string, PersistedSessionEntry>
}

const VALID_TABS: readonly InspectorTab[] = ['files', 'changes', 'subagents', 'terminal', 'browser', 'acceptance', 'info']

export function normalizeInspectorTab(value: unknown, allowed?: readonly InspectorTab[]): InspectorTab {
  const isPluginTab = typeof value === 'string' && value.startsWith('plugin:') && value.length > 7
  const valid: InspectorTab =
    typeof value === 'string' && ((VALID_TABS as readonly string[]).includes(value) || isPluginTab)
      ? (value as InspectorTab)
      : 'files'
  if (allowed && allowed.length > 0 && !isPluginTab && !allowed.includes(valid)) return allowed[0]!
  return valid
}

const memoryBuckets = new Map<string, Map<string, PersistedSessionEntry>>()
const hydratedKeys = new Set<string>()
let monotonicClock = 0

function nextTimestamp(): number {
  const now = Date.now()
  monotonicClock = now > monotonicClock ? now : monotonicClock + 1
  return monotonicClock
}

function getStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function parseEntry(raw: unknown): PersistedSessionEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.hidden !== 'boolean') return null
  return {
    hidden: r.hidden,
    tab: normalizeInspectorTab(r.tab),
    manual: r.manual === true,
    expanded: r.expanded === true,
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0,
  }
}

function bucketFor(storageKey: string): Map<string, PersistedSessionEntry> {
  let bucket = memoryBuckets.get(storageKey)
  if (!bucket) {
    bucket = new Map()
    memoryBuckets.set(storageKey, bucket)
  }
  if (!hydratedKeys.has(storageKey)) {
    hydratedKeys.add(storageKey)
    const storage = getStorage()
    if (storage) {
      try {
        const raw = storage.getItem(storageKey)
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<StoredInspectorMap> | null
          // Strictly accept version 3 per-session maps; ignore legacy v1/v2 global flat objects
          // so old shared sidebar state never leaks across sessions.
          if (
            parsed
            && typeof parsed === 'object'
            && parsed.version === INSPECTOR_PANEL_STORAGE_VERSION
            && parsed.sessions
            && typeof parsed.sessions === 'object'
          ) {
            for (const [k, v] of Object.entries(parsed.sessions)) {
              if (!k) continue
              const entry = parseEntry(v)
              if (entry) bucket.set(k, entry)
            }
          }
        }
      } catch {
        /* malformed or blocked storage: start fresh */
      }
    }
  }
  return bucket
}

function trimBucket(bucket: Map<string, PersistedSessionEntry>): void {
  if (bucket.size <= MAX_PERSISTED_INSPECTOR_SESSIONS) return
  const ordered = [...bucket.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)
  const excess = bucket.size - MAX_PERSISTED_INSPECTOR_SESSIONS
  for (let i = 0; i < excess; i++) {
    bucket.delete(ordered[i]![0])
  }
}

function persistBucket(storageKey: string, bucket: Map<string, PersistedSessionEntry>): void {
  const storage = getStorage()
  if (!storage) return
  try {
    const sessions: Record<string, PersistedSessionEntry> = {}
    for (const [k, v] of bucket.entries()) sessions[k] = v
    const payload: StoredInspectorMap = {
      version: INSPECTOR_PANEL_STORAGE_VERSION,
      sessions,
    }
    storage.setItem(storageKey, JSON.stringify(payload))
  } catch {
    /* storage full or blocked: in-memory per-session state still works for this tab */
  }
}

export function readSessionInspectorState(
  storageKey: string,
  sessionKey: string | null,
  defaults: SessionInspectorDefaults,
): SessionInspectorState {
  const fallback: SessionInspectorState = {
    hidden: defaults.hidden,
    tab: normalizeInspectorTab(defaults.tab, defaults.allowedTabs),
    manual: false,
    expanded: false,
  }
  if (!sessionKey) return fallback
  const bucket = bucketFor(storageKey)
  const found = bucket.get(sessionKey)
  if (!found) return fallback
  return {
    hidden: found.hidden,
    tab: normalizeInspectorTab(found.tab, defaults.allowedTabs),
    manual: found.manual,
    expanded: found.expanded,
  }
}

export function writeSessionInspectorState(
  storageKey: string,
  sessionKey: string | null,
  state: SessionInspectorState,
): void {
  if (!sessionKey) return
  const bucket = bucketFor(storageKey)
  bucket.set(sessionKey, {
    hidden: state.hidden,
    tab: normalizeInspectorTab(state.tab),
    manual: state.manual,
    expanded: state.expanded,
    updatedAt: nextTimestamp(),
  })
  trimBucket(bucket)
  persistBucket(storageKey, bucket)
}

/** @internal Clear in-memory cache (and optionally localStorage) for deterministic tests. */
export function clearAllSessionInspectorStates(storageKey?: string): void {
  if (storageKey) {
    memoryBuckets.delete(storageKey)
    hydratedKeys.delete(storageKey)
    try { getStorage()?.removeItem(storageKey) } catch { /* ignore */ }
    return
  }
  memoryBuckets.clear()
  hydratedKeys.clear()
}
