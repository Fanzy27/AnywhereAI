/**
 * Offline outbox: events survive hub downtime. Append-only JSONL segment rewritten atomically on ack (temp + rename),
 * size-capped (oldest dropped first and counted, never silently: `dropped()` is reported in a notice event). Own work.
 * Entries are protocol event drafts WITH `source`; the hub de-duplicates by (streamId, source.seq, source.index), so
 * re-sending after an uncertain disconnect is always safe.
 */
import { existsSync, readFileSync, appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { SessionEventDraftSchema, utf8ByteLength, type SessionEventDraft } from '@anywhereai/protocol'
import { writeFileAtomic } from '../fsutil.ts'

export interface OutboxEntry { sessionId: string; draft: SessionEventDraft }
export interface OutboxOptions { file?: string | undefined; maxBytes?: number; maxEntries?: number }

const keyOf = (d: SessionEventDraft): string => `${d.sessionId}|${d.source?.streamId ?? ''}|${String(d.source?.seq)}|${String(d.source?.index ?? 0)}`

export class Outbox {
  private entries: OutboxEntry[] = []
  private keys = new Set<string>()
  private bytes = 0
  private droppedCount = 0
  private readonly file: string | undefined
  private readonly maxBytes: number
  private readonly maxEntries: number

  constructor(opts: OutboxOptions = {}) {
    this.file = opts.file
    this.maxBytes = opts.maxBytes ?? 50 * 1024 * 1024
    this.maxEntries = opts.maxEntries ?? 100_000
    if (this.file !== undefined && existsSync(this.file)) this.load(this.file)
  }

  private load(file: string): void {
    let text = ''
    try { text = readFileSync(file, 'utf8') } catch { return }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        const rec = JSON.parse(line) as unknown
        const p = SessionEventDraftSchema.safeParse(rec)
        if (p.success && p.data.source !== undefined) this.push(p.data, false)
      } catch { /* a torn last line after a crash is dropped */ }
    }
  }

  private push(draft: SessionEventDraft, persist: boolean): boolean {
    const k = keyOf(draft)
    if (this.keys.has(k)) return false
    const line = JSON.stringify(draft)
    this.entries.push({ sessionId: draft.sessionId, draft })
    this.keys.add(k)
    this.bytes += line.length + 1
    if (persist && this.file !== undefined) {
      mkdirSync(dirname(this.file), { recursive: true })
      appendFileSync(this.file, `${line}\n`, { mode: 0o600 })
    }
    return true
  }

  /** Add a draft (must carry `source`). Returns false for a duplicate. Enforces the cap by dropping the oldest. */
  add(draft: SessionEventDraft): boolean {
    if (draft.source === undefined) throw new TypeError('outbox events need a source')
    const added = this.push(draft, true)
    if (added) this.enforceCap()
    return added
  }

  private enforceCap(): void {
    let dropped = 0
    while (this.entries.length > this.maxEntries || this.bytes > this.maxBytes) {
      const e = this.entries.shift()
      if (e === undefined) break
      this.keys.delete(keyOf(e.draft))
      this.bytes -= JSON.stringify(e.draft).length + 1
      dropped++
    }
    if (dropped > 0) { this.droppedCount += dropped; this.rewrite() }
  }

  /** Next batch (same session, in order) up to `max` entries and optional UTF-8 JSON byte budget without removing it. */
  nextBatch(max: number, maxBytes?: number): { sessionId: string; drafts: SessionEventDraft[] } | undefined {
    const first = this.entries[0]
    if (first === undefined || max <= 0) return undefined
    const drafts: SessionEventDraft[] = []
    let bytes = 2 // JSON array brackets `[]`
    for (const e of this.entries) {
      if (e.sessionId !== first.sessionId) break
      const itemBytes = maxBytes !== undefined ? utf8ByteLength(JSON.stringify(e.draft)) : 0
      const nextBytes = bytes + itemBytes + (drafts.length > 0 ? 1 : 0)
      if (maxBytes !== undefined && drafts.length > 0 && nextBytes > maxBytes) break
      drafts.push(e.draft)
      bytes = nextBytes
      if (drafts.length >= max) break
    }
    return { sessionId: first.sessionId, drafts }
  }

  /** Remove acknowledged drafts (by identity of source). */
  ack(drafts: readonly SessionEventDraft[]): void {
    const gone = new Set(drafts.map(keyOf))
    this.entries = this.entries.filter((e) => !gone.has(keyOf(e.draft)))
    for (const g of gone) this.keys.delete(g)
    this.bytes = this.entries.reduce((n, e) => n + JSON.stringify(e.draft).length + 1, 0)
    this.rewrite()
  }

  /** Drop everything the hub already has for a session, per `core.hello` cursors (same stream, source <= lastSource). */
  pruneToCursor(sessionId: string, last: { streamId?: string | undefined; seq: number; index?: number | undefined }): number {
    const before = this.entries.length
    const keep = this.entries.filter((e) => {
      if (e.sessionId !== sessionId || e.draft.source === undefined) return true
      const s = e.draft.source
      if (last.streamId !== undefined && s.streamId !== last.streamId) return true
      return s.seq > last.seq || (s.seq === last.seq && (s.index ?? 0) > (last.index ?? 0))
    })
    if (keep.length !== before) { this.entries = keep; this.keys = new Set(keep.map((e) => keyOf(e.draft))); this.rewrite() }
    return before - keep.length
  }

  size(): number { return this.entries.length }
  dropped(): number { return this.droppedCount }
  approxBytes(): number { return this.bytes }

  private rewrite(): void {
    if (this.file === undefined) return
    writeFileAtomic(this.file, this.entries.map((e) => JSON.stringify(e.draft)).join('\n') + (this.entries.length ? '\n' : ''))
  }
}
