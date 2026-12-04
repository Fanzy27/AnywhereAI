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
import { sanitizeSessionEventDraft } from './sanitize.ts'

export interface OutboxEntry { sessionId: string; draft: SessionEventDraft }
export interface OutboxOptions { file?: string | undefined; maxBytes?: number; maxEntries?: number }

export const outboxEventKey = (d: SessionEventDraft): string => `${d.sessionId}|${d.source?.streamId ?? ''}|${String(d.source?.seq)}|${String(d.source?.index ?? 0)}`
const keyOf = outboxEventKey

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
    let cleanedOnLoad = false
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        const rec = JSON.parse(line) as unknown
        const p = SessionEventDraftSchema.safeParse(rec)
        if (p.success && p.data.source !== undefined) {
          const clean = sanitizeSessionEventDraft(p.data)
          if (clean !== p.data) cleanedOnLoad = true
          this.push(clean, false)
        }
      } catch { /* a torn last line after a crash is dropped */ }
    }
    if (cleanedOnLoad) this.rewrite()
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
  nextBatch(
    max: number,
    maxBytes?: number,
    skipSessions?: ReadonlySet<string>,
  ): { sessionId: string; drafts: SessionEventDraft[] } | undefined {
    if (max <= 0) return undefined
    const startIdx = skipSessions && skipSessions.size > 0
      ? this.entries.findIndex((e) => !skipSessions.has(e.sessionId))
      : 0
    if (startIdx < 0) return undefined
    const first = this.entries[startIdx]
    if (first === undefined) return undefined
    const drafts: SessionEventDraft[] = []
    let bytes = 2 // JSON array brackets `[]`
    for (let i = startIdx; i < this.entries.length; i++) {
      const e = this.entries[i]!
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
    if (keep.length !== before) {
      this.entries = keep
      this.keys = new Set(keep.map((e) => keyOf(e.draft)))
      this.bytes = this.entries.reduce((n, e) => n + JSON.stringify(e.draft).length + 1, 0)
      this.rewrite()
    }
    return before - keep.length
  }

  size(): number { return this.entries.length }
  dropped(): number { return this.droppedCount }
  approxBytes(): number { return this.bytes }

  /** Number of undelivered events currently queued for `sessionId`. */
  countForSession(sessionId: string): number {
    let n = 0
    for (const e of this.entries) if (e.sessionId === sessionId) n++
    return n
  }

  hasSession(sessionId: string): boolean {
    return this.entries.some((e) => e.sessionId === sessionId)
  }

  /** Distinct session ids that currently have undelivered events in this outbox (bounded). */
  sessionIds(max = 500): string[] {
    const out: string[] = []
    const seen = new Set<string>()
    for (const e of this.entries) {
      if (seen.has(e.sessionId)) continue
      seen.add(e.sessionId)
      out.push(e.sessionId)
      if (out.length >= max) break
    }
    return out
  }

  /** Remove all undelivered events for one permanently rejected session so other sessions are never head-of-line blocked. */
  dropSession(sessionId: string): number {
    const before = this.entries.length
    const keep = this.entries.filter((e) => e.sessionId !== sessionId)
    const removed = before - keep.length
    if (removed > 0) {
      this.entries = keep
      this.keys = new Set(keep.map((e) => keyOf(e.draft)))
      this.bytes = keep.reduce((n, e) => n + JSON.stringify(e.draft).length + 1, 0)
      this.droppedCount += removed
      this.rewrite()
    }
    return removed
  }

  /** Quarantine poison event(s) to a sibling `.dead.jsonl` file and remove them from the live queue so subsequent events can drain. */
  quarantine(
    drafts: readonly SessionEventDraft[],
    meta: { reason: string; code?: string | undefined; message?: string | undefined },
  ): number {
    if (drafts.length === 0) return 0
    if (this.file !== undefined) {
      try {
        const deadFile = this.file.endsWith('.jsonl')
          ? `${this.file.slice(0, -6)}.dead.jsonl`
          : `${this.file}.dead.jsonl`
        mkdirSync(dirname(deadFile), { recursive: true })
        const at = Date.now()
        const payload = drafts
          .map((draft) => JSON.stringify({
            quarantinedAt: at,
            reason: meta.reason,
            ...(meta.code !== undefined ? { code: meta.code } : {}),
            ...(meta.message !== undefined ? { message: meta.message } : {}),
            draft,
          }))
          .join('\n') + '\n'
        appendFileSync(deadFile, payload, { mode: 0o600 })
      } catch { /* dead-letter I/O errors must never block unblocking the live outbox */ }
    }
    const gone = new Set(drafts.map(keyOf))
    const before = this.entries.length
    this.entries = this.entries.filter((e) => !gone.has(keyOf(e.draft)))
    const removed = before - this.entries.length
    if (removed > 0) {
      for (const g of gone) this.keys.delete(g)
      this.bytes = this.entries.reduce((n, e) => n + JSON.stringify(e.draft).length + 1, 0)
      this.droppedCount += removed
      this.rewrite()
    }
    return removed
  }

  private rewrite(): void {
    if (this.file === undefined) return
    writeFileAtomic(this.file, this.entries.map((e) => JSON.stringify(e.draft)).join('\n') + (this.entries.length ? '\n' : ''))
  }
}
