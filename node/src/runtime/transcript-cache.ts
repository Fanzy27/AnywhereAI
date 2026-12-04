/**
 * Stat-validated LRU transcript read cache.
 * Adapted from Orca's `src/main/native-chat/transcript-read-cache.ts` (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 * Prevents repeated 60s CLI session discovery scans from re-reading unchanged multi-megabyte JSONL files.
 */
import { statSync } from 'node:fs'

interface CacheEntry<T> {
  mtimeMs: number
  size: number
  ino: number
  value: T
}

export class TranscriptReadCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>()
  private readonly maxEntries: number

  constructor(maxEntries = 512) {
    this.maxEntries = maxEntries
  }

  /** Return cached parsed value when `(mtimeMs, size, ino)` matches; otherwise call `parse()` and update LRU. */
  getOrParse(filePath: string, parse: () => T): T | undefined {
    let st: { mtimeMs: number; size: number; ino: number }
    try {
      const s = statSync(filePath)
      st = { mtimeMs: s.mtimeMs, size: s.size, ino: s.ino }
    } catch {
      this.entries.delete(filePath)
      return undefined
    }
    const cached = this.entries.get(filePath)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.ino === st.ino) {
      // Touch LRU order
      this.entries.delete(filePath)
      this.entries.set(filePath, cached)
      return cached.value
    }
    const value = parse()
    this.entries.delete(filePath)
    this.entries.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, value })
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    return value
  }

  invalidate(filePath: string): void {
    this.entries.delete(filePath)
  }

  clear(): void {
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }
}
