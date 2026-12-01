/**
 * Persistent first-install & per-agent watermark for external session auto-sync.
 *
 * Product rules:
 *  - On first install (no baseline file yet) OR the first time a specific agent is enabled on a device
 *    (or re-enabled after disconnect), record all pre-existing unowned external sessions for that agent
 *    as `ignored` so they are NOT auto-imported into projects/sidebar (the user can selectively import
 *    them via `node.session.discover` / `POST /api/v1/sessions/import`).
 *  - After an agent's baseline (`agents[agentId].addedAt`) is established:
 *      1. Pre-existing `ignored` sessions (including user-archived sessions) NEVER auto-import, even if
 *         they later receive new turns externally; only explicit manual import (`markImported`) or
 *         device ownership (`ownedRefs`) brings them into sync.
 *      2. Any brand-new external session created after agent import (`createdAt > agentAddedAt`, or
 *         `lastAt > agentAddedAt` when `createdAt` is unavailable) is auto-synced.
 *      3. Any already-synced session (manually imported or post-import auto-synced) that receives newer
 *         turns (`lastAt > synced.lastAt`) is re-synced so the Hub pulls incremental updates.
 *      4. Any newly encountered historical session (`createdAt <= agentAddedAt`, or `lastAt <= agentAddedAt`
 *         when `createdAt` is unavailable — e.g. beyond an earlier scan cap) is silently recorded in
 *         `ignored` and never auto-imported.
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
        // Pre-existing unselected session (or user-archived session): never auto-import even if updated later.
        continue
      }

      const syn = this.state.synced[key]
      if (syn !== undefined) {
        // Already manually imported or auto-synced earlier: re-sync when newer turns arrive.
        if (ts > syn.lastAt) {
          toSync.push(item)
        }
        continue
      }

      // Never-seen session for an already-initialized agent: auto-import ONLY if created after that agent was added.
      const agentWatermark = agents[item.agentId]?.addedAt ?? this.state.installedAt
      const createdTs = item.createdAt !== undefined && Number.isFinite(item.createdAt) && item.createdAt > 0
        ? Math.round(item.createdAt)
        : undefined
      // Tolerate integer-second `createdAt` (e.g. SQLite unix seconds) falling in the exact same second as `agentWatermark`
      // when `lastAt` has already advanced past `agentWatermark`.
      const isSameSecTruncatedNew = createdTs !== undefined
        && createdTs % 1_000 === 0
        && createdTs === Math.floor(agentWatermark / 1_000) * 1_000
        && ts > agentWatermark
      const isNewAfterImport = createdTs !== undefined
        ? (createdTs > agentWatermark || isSameSecTruncatedNew)
        : ts > agentWatermark
      if (isNewAfterImport) {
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
    const { migrated } = this.ensureAgentsMap()
    const key = baselineKey(agentId, engineRef)
    let dirty = migrated
    if (key in this.state.ignored) {
      delete this.state.ignored[key]
      dirty = true
    }
    // Do NOT prematurely mark `agentId` initialized in `agents` here: if the user manually imports one
    // session right after connecting a new agent (before its first `evaluate()` pass completes), the first
    // discovery scan must still snapshot all other pre-existing sessions for `agentId` as `ignored` while
    // preserving this `synced[key]` entry.
    const ts = Math.max(0, Math.round(lastAt ?? Date.now()))
    const prev = this.state.synced[key]
    if (prev === undefined || ts > prev.lastAt) {
      this.state.synced[key] = { lastAt: ts }
      dirty = true
    }
    if (dirty) this.save()
  }

  /**
   * Forget one agent's per-agent baseline watermark (e.g. when the user disconnects that agent).
   * Preserves `synced` entries for sessions imported earlier so reconnecting keeps updating already-imported
   * sessions, while sessions created while disconnected are treated as pre-existing (`ignored`) on reconnect.
   */
  resetAgent(agentId: string): boolean {
    if (!agentId || this.state === undefined) return false
    const { map: agents, migrated } = this.ensureAgentsMap()
    if (!(agentId in agents)) {
      if (migrated) this.save()
      return false
    }
    delete agents[agentId]
    this.save()
    return true
  }

  /** Record an archived external session back into `ignored` so subsequent scans do not re-push it. */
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
