/**
 * Session id lineage: a resume may mint a NEW engine session id (the fake CLI / real Claude do this). The table maps every
 * engine id ever seen for a platform session to the platform session id, so the old id keeps resolving and discovery does
 * not report the resumed copy as a brand-new device session. Persisted atomically. Own work.
 */
import { z } from 'zod'
import { readJsonFile, writeFileAtomic } from '../fsutil.ts'

const FileSchema = z.object({ version: z.literal(1), map: z.record(z.string(), z.string()), current: z.record(z.string(), z.string()) })

export class LineageTable {
  private map = new Map<string, string>()
  private current = new Map<string, string>()
  private readonly file: string | undefined
  constructor(file?: string) {
    this.file = file
    if (file !== undefined) {
      const p = FileSchema.safeParse(readJsonFile(file))
      if (p.success) { this.map = new Map(Object.entries(p.data.map)); this.current = new Map(Object.entries(p.data.current)) }
    }
  }
  /** Record that `sessionId` is currently backed by `engineRef` (call again with the new id after a resume). */
  record(sessionId: string, engineRef: string): void {
    this.map.set(engineRef, sessionId)
    this.current.set(sessionId, engineRef)
    this.save()
  }
  sessionFor(engineRef: string): string | undefined { return this.map.get(engineRef) }
  currentRef(sessionId: string): string | undefined { return this.current.get(sessionId) }
  lineage(sessionId: string): string[] { return [...this.map.entries()].filter(([, s]) => s === sessionId).map(([e]) => e) }
  /** True when discovery found an engine id that already belongs to a platform session (do not re-announce it as device-started). */
  isKnown(engineRef: string): boolean { return this.map.has(engineRef) }
  private save(): void {
    if (this.file === undefined) return
    writeFileAtomic(this.file, JSON.stringify({ version: 1, map: Object.fromEntries(this.map), current: Object.fromEntries(this.current) }))
  }
}
