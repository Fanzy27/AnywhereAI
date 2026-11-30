/**
 * Persistent first-install watermark for external session auto-sync.
 *
 * Product rule:
 *  - On first install (no baseline file yet), record all pre-existing unowned external sessions
 *    as ignored so they are NOT auto-imported into the sidebar (they remain manually importable
 *    via `node.session.discover`).
 *  - After the baseline is established:
 *      1. Any brand-new external session created after install (`lastAt > installedAt`) is auto-synced.
 *      2. Any pre-existing ignored session that receives a new turn (`lastAt > baseline.lastAt`) is
 *         promoted and auto-synced so the Hub full-imports its entire conversation.
 *      3. Any already-synced session that receives newer turns (`lastAt > synced.lastAt`) is re-synced
 *         so the Hub pulls incremental updates.
 *      4. Any newly encountered old session (`lastAt <= installedAt`, e.g. from a later-installed agent
 *         or beyond an earlier scan cap) is silently recorded in `ignored` until it gets a new turn.
 */
import { z } from 'zod'
import { readJsonFile, writeFileAtomic } from '../fsutil.ts'

const EntrySchema = z.object({ lastAt: z.number().finite().min(0) })
const BaselineStateSchema = z.object({
  version: z.literal(1),
  installedAt: z.number().finite().min(0),
  ignored: z.record(z.string(), EntrySchema).default({}),
  synced: z.record(z.string(), EntrySchema).default({}),
})

export type DiscoveryBaselineState = z.infer<typeof BaselineStateSchema>

export interface BaselineCandidate {
  agentId: string
  engineRef: string
  lastAt?: number | undefined
  createdAt?: number | undefined
}

export interface BaselineEvaluation<T extends BaselineCandidate> {
  /** True only on the very first run when the initial baseline snapshot was created. */
  initialized: boolean
  /** Candidates that should be pushed via `core.sessions.sync` now. */
  toSync: T[]
}

export function baselineKey(agentId: string, engineRef: string): string {
  return `${agentId}\u0000${engineRef}`
}

export class DiscoveryBaselineStore {
  private readonly file: string
  private state: DiscoveryBaselineState | undefined

  constructor(file: string) {
    this.file = file
    const parsed = BaselineStateSchema.safeParse(readJsonFile(file))
    if (parsed.success) this.state = parsed.data
  }

  isInitialized(): boolean {
    return this.state !== undefined
  }

  installedAt(): number | undefined {
    return this.state?.installedAt
  }

  syncedLastAt(agentId: string, engineRef: string): number | undefined {
    return this.state?.synced[baselineKey(agentId, engineRef)]?.lastAt
  }

  /**
   * Evaluate discovered external sessions against the first-install baseline.
   * Does NOT mark `toSync` items as synced yet — call `commitSynced(items)` once the Hub ACKs `core.sessions.sync`
   * so transient network failures automatically retry on the next scan.
   */
  evaluate<T extends BaselineCandidate>(
    items: readonly T[],
    ownedRefs: ReadonlySet<string>,
    now = Date.now(),
  ): BaselineEvaluation<T> {
    if (this.state === undefined) {
      let watermark = now
      const ignored: Record<string, { lastAt: number }> = {}
      const synced: Record<string, { lastAt: number }> = {}
      for (const item of items) {
        const ts = Math.max(0, Math.round(item.lastAt ?? item.createdAt ?? 0))
        if (ts > watermark) watermark = ts
        const key = baselineKey(item.agentId, item.engineRef)
        if (ownedRefs.has(item.engineRef)) {
          synced[key] = { lastAt: ts }
        } else {
          ignored[key] = { lastAt: ts }
        }
      }
      this.state = { version: 1, installedAt: watermark, ignored, synced }
      this.save()
      return { initialized: true, toSync: [] }
    }

    const toSync: T[] = []
    let dirty = false
    for (const item of items) {
      const key = baselineKey(item.agentId, item.engineRef)
      const ts = Math.max(0, Math.round(item.lastAt ?? item.createdAt ?? 0))

      if (ownedRefs.has(item.engineRef)) {
        if (key in this.state.ignored) {
          delete this.state.ignored[key]
          dirty = true
        }
        const prev = this.state.synced[key]
        if (prev === undefined) {
          this.state.synced[key] = { lastAt: ts }
          dirty = true
        }
        continue
      }

      const ign = this.state.ignored[key]
      if (ign !== undefined) {
        // Pre-existing session from first install: promote ONLY when it receives a newer turn.
        if (ts > ign.lastAt) {
          toSync.push(item)
        }
        continue
      }

      const syn = this.state.synced[key]
      if (syn !== undefined) {
        // Already auto-synced earlier: re-sync when newer turns arrive.
        if (ts > syn.lastAt) {
          toSync.push(item)
        }
        continue
      }

      // Never-seen session: auto-import if created/updated after install; otherwise record as pre-existing ignored.
      if (ts > this.state.installedAt) {
        toSync.push(item)
      } else {
        this.state.ignored[key] = { lastAt: ts }
        dirty = true
      }
    }

    if (dirty) this.save()
    return { initialized: false, toSync }
  }

  /** Record items whose `core.sessions.sync` RPC succeeded (removes any old `ignored` entry and updates `synced`). */
  commitSynced(items: readonly BaselineCandidate[], now = Date.now()): void {
    if (this.state === undefined) {
      this.state = { version: 1, installedAt: now, ignored: {}, synced: {} }
    }
    let dirty = false
    for (const item of items) {
      const key = baselineKey(item.agentId, item.engineRef)
      const ts = Math.max(0, Math.round(item.lastAt ?? item.createdAt ?? now))
      if (key in this.state.ignored) {
        delete this.state.ignored[key]
        dirty = true
      }
      const prev = this.state.synced[key]
      if (prev === undefined || ts > prev.lastAt) {
        this.state.synced[key] = { lastAt: ts }
        dirty = true
      }
    }
    if (dirty) this.save()
  }

  /** Record a manually imported or opened external session so it is no longer treated as pre-existing ignored. */
  markImported(agentId: string, engineRef: string, lastAt?: number): void {
    if (!agentId || !engineRef) return
    if (this.state === undefined) {
      // Do not prematurely initialize the full baseline before the first discovery scan; just wait for init.
      return
    }
    const key = baselineKey(agentId, engineRef)
    let dirty = false
    if (key in this.state.ignored) {
      delete this.state.ignored[key]
      dirty = true
    }
    const ts = Math.max(0, Math.round(lastAt ?? Date.now()))
    const prev = this.state.synced[key]
    if (prev === undefined || ts > prev.lastAt) {
      this.state.synced[key] = { lastAt: ts }
      dirty = true
    }
    if (dirty) this.save()
  }

  private save(): void {
    if (this.state === undefined) return
    writeFileAtomic(this.file, JSON.stringify(this.state))
  }
}
