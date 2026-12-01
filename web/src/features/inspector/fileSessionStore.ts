/**
 * Module-level per-session cache for Inspector open files & active preview tab.
 *
 * Switching conversations in Chat unmounts/remounts `<Conversation key={selected.id}>`, so keeping
 * open files in React component state alone wipes them on every switch. This LRU store preserves each
 * session's open files, selected tab (`activePath`), and `blob:` object URLs across switches while
 * strictly isolating sessions and hubs from one another.
 */
import type { OpenFile } from './useInspector'

export const MAX_INSPECTOR_FILE_SESSIONS = 48

export interface SessionFilesSnapshot {
  files: OpenFile[]
  activePath: string | null
}

interface CacheEntry {
  files: OpenFile[]
  activePath: string | null
  ownedBlobs: Map<string, string>
}

const entries = new Map<string, CacheEntry>()
const pinnedCounts = new Map<string, number>()

function revokeBlobUrl(url: string | undefined): void {
  if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try { URL.revokeObjectURL(url) } catch { /* ignore */ }
  }
}

function revokeEntryBlobs(entry: CacheEntry): void {
  for (const url of entry.ownedBlobs.values()) revokeBlobUrl(url)
  entry.ownedBlobs.clear()
}

function touch(key: string, entry: CacheEntry): void {
  entries.delete(key)
  entries.set(key, entry)
}

function trim(): void {
  if (entries.size <= MAX_INSPECTOR_FILE_SESSIONS) return
  for (const [key, entry] of entries) {
    if (entries.size <= MAX_INSPECTOR_FILE_SESSIONS) break
    if ((pinnedCounts.get(key) ?? 0) > 0) continue
    revokeEntryBlobs(entry)
    entries.delete(key)
  }
}

export function fileSessionKey(hubScope: string, sessionId: string | undefined): string | null {
  if (!sessionId) return null
  return `${hubScope}\u0000${sessionId}`
}

export function pinSessionFiles(key: string | null): () => void {
  if (!key) return () => {}
  pinnedCounts.set(key, (pinnedCounts.get(key) ?? 0) + 1)
  return () => {
    const next = (pinnedCounts.get(key) ?? 1) - 1
    if (next <= 0) pinnedCounts.delete(key)
    else pinnedCounts.set(key, next)
    trim()
  }
}

export function readSessionFiles(key: string | null): SessionFilesSnapshot {
  if (!key) return { files: [], activePath: null }
  const entry = entries.get(key)
  if (!entry) return { files: [], activePath: null }
  touch(key, entry)
  const validActive = entry.activePath !== null && entry.files.some((f) => (f.id ?? f.path) === entry.activePath)
    ? entry.activePath
    : null
  return { files: entry.files, activePath: validActive }
}

export function writeSessionFiles(key: string | null, files: OpenFile[], activePath: string | null): void {
  if (!key) return
  const validActive = activePath !== null && files.some((f) => (f.id ?? f.path) === activePath) ? activePath : null
  const existing = entries.get(key)
  if (files.length === 0 && validActive === null) {
    if (existing) {
      revokeEntryBlobs(existing)
      entries.delete(key)
    }
    return
  }
  const entry: CacheEntry = existing ?? { files: [], activePath: null, ownedBlobs: new Map() }
  entry.files = files
  entry.activePath = validActive
  touch(key, entry)
  trim()
}

export function setSessionFileBlob(key: string | null, path: string, nextUrl: string | undefined): void {
  if (!key) {
    if (nextUrl) revokeBlobUrl(nextUrl)
    return
  }
  let entry = entries.get(key)
  if (!entry) {
    if (!nextUrl) return
    entry = { files: [], activePath: null, ownedBlobs: new Map() }
    entries.set(key, entry)
  }
  const prevUrl = entry.ownedBlobs.get(path)
  if (prevUrl && prevUrl !== nextUrl) revokeBlobUrl(prevUrl)
  if (nextUrl) entry.ownedBlobs.set(path, nextUrl)
  else entry.ownedBlobs.delete(path)
}

/**
 * Called when an Inspector unmounts or switches away after aborting in-flight file fetches.
 * Clears transient `loading: true` flags without revoking cached blob URLs so returning to this
 * session restores completed previews instantly and cleanly re-fetches interrupted ones.
 */
export function markSessionFilesIdle(key: string | null): void {
  if (!key) return
  const entry = entries.get(key)
  if (!entry) return
  let changed = false
  const nextFiles = entry.files.map((file) => {
    if (!file.loading) return file
    changed = true
    return { ...file, loading: false }
  })
  if (changed) entry.files = nextFiles
}

/** @internal Clear all cached sessions and revoke owned blob URLs (for deterministic tests). */
export function clearAllSessionFiles(): void {
  for (const entry of entries.values()) revokeEntryBlobs(entry)
  entries.clear()
  pinnedCounts.clear()
}
