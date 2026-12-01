/**
 * Persistent first-install & per-agent watermark for external session auto-sync.
 *
 * Product rules:
 *  - On first install (no baseline file yet) OR the first time a specific agent is enabled on a device,
 *    record all pre-existing unowned external sessions for that agent as ignored so they are NOT
 *    auto-imported into projects/sidebar (the user can selectively import them via `node.session.discover`).
 *  - After an agent's baseline (`agents[agentId].addedAt`) is established:
 *      1. Any brand-new external session created after agent import (`lastAt > agentAddedAt`) is auto-synced.
 *      2. Any pre-existing ignored session that receives a new turn (`lastAt > baseline.lastAt`) is
 *         promoted and auto-synced so the Hub full-imports its entire conversation.
 *      3. Any already-synced session that receives newer turns (`lastAt > synced.lastAt`) is re-synced
 *         so the Hub pulls incremental updates.
 *      4. Any newly encountered old session (`lastAt <= agentAddedAt`, e.g. beyond an earlier scan cap)
 *         is silently recorded in `ignored` until it gets a new turn or is explicitly imported.
 */
import { z } from 'zod'
import { readJsonFile, writeFileAtomic } from '../fsutil.ts'

const EntrySchema = z.object({ lastAt: z.number().finite().min(0) })
const AgentBaselineSchema = z.object({ addedAt: z.number().finite().min(0) })
const BaselineStateSchema = z.object({
  version: z.literal(1),
  installedAt: z.number().finite().min(0),
  agents: z.record(z.string(), AgentBaselineSchema).optional(),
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
  /** Agents whose per-agent baseline was newly initialized on this pass (their pre-existing sessions were recorded as ignored). */
  initializedAgents: string[]
  /** Candidates that should be pushed via `core.sessions.sync` now. */
  toSync: T[]
}

export function baselineKey(agentId: string, engineRef: string): string {
  return `${agentId}\u0000${engineRef}`
}

function agentIdFromKey(key: string): string | undefined {
  const idx = key.indexOf('\u0000')
  return idx > 0 ? key.slice(0, idx) : undefined
}

export class DiscoveryBaselineStore {
  private readonly file: string
  private state: DiscoveryBaselineState | undefined

  constructor(file: string) {
    this.file = file
    const parsed = BaselineStateSchema.safeParse(readJsonFile(file))
    if (parsed.success) this.state = parsed.data
  }

  private ensureAgentsMap(): { map: Record<string, { addedAt: number }>; migrated: boolean } {
    if (!this.state) return { map: {}, migrated: false }
    if (this.state.agents !== undefined) return { map: this.state.agents, migrated: false }
    const agents: Record<string, { addedAt: number }> = {}
    for (const key of [...Object.keys(this.state.ignored), ...Object.keys(this.state.synced)]) {
      const aid = agentIdFromKey(key)
      if (aid && !(aid in agents)) {
        agents[aid] = { addedAt: this.state.installedAt }
      }
    }
    this.state.agents = agents
    return { map: agents, migrated: true }
  }

  isInitialized(): boolean {
    return this.state !== undefined
  }

  isAgentInitialized(agentId: string): boolean {
    if (!this.state) return false
    const { map } = this.ensureAgentsMap()
    return agentId in map
  }

  hasUninitializedAgents(agentIds: readonly string[]): boolean {
    if (!this.state) return true
    const { map } = this.ensureAgentsMap()
    return agentIds.some((id) => Boolean(id) && !(id in map))
  }

  installedAt(): number | undefined {
    return this.state?.installedAt
  }

  agentAddedAt(agentId: string): number | undefined {
    if (!this.state) return undefined
    const { map } = this.ensureAgentsMap()
    return map[agentId]?.addedAt
  }

  syncedLastAt(agentId: string, engineRef: string): number | undefined {
    return this.state?.synced[baselineKey(agentId, engineRef)]?.lastAt
  }

  /**
   * Evaluate discovered external sessions against the first-install and per-agent baselines.
   * Does NOT mark `toSync` items as synced yet — call `commitSynced(items)` once the Hub ACKs `core.sessions.sync`
   * so transient network failures automatically retry on the next scan.
   */
  evaluate<T extends BaselineCandidate>(
    items: readonly T[],
    ownedRefs: ReadonlySet<string>,
    now = Date.now(),
    activeAgentIds?: readonly string[],
  ): BaselineEvaluation<T> {
    if (this.state === undefined) {
      let watermark = now
      const ignored: Record<string, { lastAt: number }> = {}
      const synced: Record<string, { lastAt: number }> = {}
      const agents: Record<string, { addedAt: number }> = {}
      for (const id of activeAgentIds ?? []) {
        if (id) agents[id] = { addedAt: now }
      }
      for (const item of items) {
        const ts = Math.max(0, Math.round(item.lastAt ?? item.createdAt ?? 0))
        if (ts > watermark) watermark = ts
        const prevAgentTs = agents[item.agentId]?.addedAt ?? now
        agents[item.agentId] = { addedAt: Math.max(prevAgentTs, ts) }
        const key = baselineKey(item.agentId, item.engineRef)
        if (ownedRefs.has(item.engineRef)) {
          synced[key] = { lastAt: ts }
        } else {
          ignored[key] = { lastAt: ts }
        }
      }
      this.state = { version: 1, installedAt: watermark, agents, ignored, synced }
      this.save()
      return { initialized: true, initializedAgents: Object.keys(agents), toSync: [] }
    }

    const { map: agents, migrated } = this.ensureAgentsMap()
    let dirty = migrated

    // Detect agents being seen for the VERY FIRST TIME on this device: snapshot all their pre-existing
    // historical sessions into `ignored` instead of flooding them into projects.
    const newAgents = new Set<string>()
    for (const id of activeAgentIds ?? []) {
      if (id && !(id in agents)) newAgents.add(id)
    }
    for (const item of items) {
      if (item.agentId && !(item.agentId in agents)) newAgents.add(item.agentId)
    }
    const initializedAgents: string[] = []
    if (newAgents.size > 0) {
      for (const aid of newAgents) {
        agents[aid] = { addedAt: now }
        initializedAgents.push(aid)
      }
      dirty = true
    }

    const toSync: T[] = []
    for (const item of items) {
      const key = baselineKey(item.agentId, item.engineRef)
      const ts = Math.max(0, Math.round(item.lastAt ?? item.createdAt ?? 0))

      if (newAgents.has(item.agentId)) {
        const curAgent = agents[item.agentId]!
        if (ts > curAgent.addedAt) curAgent.addedAt = ts
        if (ownedRefs.has(item.engineRef)) {
          this.state.synced[key] = { lastAt: ts }
        } else if (!(key in this.state.synced)) {
          this.state.ignored[key] = { lastAt: ts }
        }
        dirty = true
        continue
      }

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
        // Pre-existing session from first install / first agent import: promote ONLY when it receives a newer turn.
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

      // Never-seen session for an already-initialized agent: auto-import only if created/updated after that agent was added.
      const agentWatermark = agents[item.agentId]?.addedAt ?? this.state.installedAt
      if (ts > agentWatermark) {
        toSync.push(item)
      } else {
        this.state.ignored[key] = { lastAt: ts }
        dirty = true
      }
    }

    if (dirty) this.save()
    return { initialized: false, initializedAgents, toSync }
  }

  /** Record items whose `core.sessions.sync` RPC succeeded (removes any old `ignored` entry and updates `synced`). */
  commitSynced(items: readonly BaselineCandidate[], now = Date.now()): void {
    if (this.state === undefined) {
      this.state = { version: 1, installedAt: now, agents: {}, ignored: {}, synced: {} }
    }
    const { map: agents, migrated } = this.ensureAgentsMap()
    let dirty = migrated
    for (const item of items) {
      const key = baselineKey(item.agentId, item.engineRef)
      const ts = Math.max(0, Math.round(item.lastAt ?? item.createdAt ?? now))
      if (!(item.agentId in agents)) {
        agents[item.agentId] = { addedAt: Math.max(now, ts) }
        dirty = true
      }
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
    const { map: agents, migrated } = this.ensureAgentsMap()
    const key = baselineKey(agentId, engineRef)
    let dirty = migrated
    if (key in this.state.ignored) {
      delete this.state.ignored[key]
      dirty = true
    }
    const ts = Math.max(0, Math.round(lastAt ?? Date.now()))
    if (!(agentId in agents)) {
      agents[agentId] = { addedAt: Math.max(Date.now(), ts) }
      dirty = true
    }
    const prev = this.state.synced[key]
    if (prev === undefined || ts > prev.lastAt) {
      this.state.synced[key] = { lastAt: ts }
      dirty = true
    }
    if (dirty) this.save()
  }

  /** Record an archived external session back into `ignored` so subsequent scans do not re-push it unless it receives a brand-new turn. */
  markArchived(agentId: string, engineRef: string, lastAt?: number, now = Date.now()): void {
    if (!agentId || !engineRef || this.state === undefined) return
    const key = baselineKey(agentId, engineRef)
    const prevSynced = this.state.synced[key]?.lastAt ?? 0
    const prevIgnored = this.state.ignored[key]?.lastAt ?? 0
    const ts = Math.max(prevSynced, prevIgnored, Math.round(lastAt ?? now))
    let dirty = false
    if (key in this.state.synced) {
      delete this.state.synced[key]
      dirty = true
    }
    if (this.state.ignored[key]?.lastAt !== ts) {
      this.state.ignored[key] = { lastAt: ts }
      dirty = true
    }
    if (dirty) this.save()
  }

  private save(): void {
    if (this.state === undefined) return
    writeFileAtomic(this.file, JSON.stringify(this.state))
  }
}
