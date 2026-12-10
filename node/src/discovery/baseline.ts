/**
 * Persistent registry for manual-import-only external session synchronization.
 *
 * Product rules:
 *  - Brand-new and pre-existing external sessions created in desktop apps / CLIs (Antigravity Desktop,
 *    Claude Desktop/CLI, Codex Desktop/CLI, Cursor, OpenCode, CodeBuddy, remote SSH hosts, etc.) are
 *    NEVER auto-imported into AnywhereAI. Users explicitly choose sessions to import via
 *    `node.session.discover` / `POST /api/v1/sessions/import`.
 *  - Once a session has been manually imported (`markImported`), subsequent scans compare the observed
 *    transcript timestamp against the confirmed imported watermark (`synced[key].lastAt`, via `isBehind`)
 *    so unconfirmed/failed/truncated syncs retry instead of permanently advancing the watermark.
 *  - `commitSynced` is retained for direct baseline callers; `DeviceNode` only advances the confirmed
 *    watermark in `importSessionHistory` once an idle EOF batch succeeds (`!hasMore && !inProgress`).
 *  - Archiving an imported session (`markArchived`) removes it from `synced` and records it in `ignored`
 *    so subsequent scans never resurrect it.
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
   * True when the observed external transcript timestamp (`observedLastAt`) is strictly ahead of the
   * confirmed imported watermark (`synced[key].lastAt + toleranceMs`), or when this session has never
   * had a confirmed EOF import recorded yet (`syncedLastAt === undefined`).
   */
  isBehind(agentId: string, engineRef: string, observedLastAt: number, toleranceMs = 1_000): boolean {
    if (!agentId || !engineRef || !Number.isFinite(observedLastAt)) return false
    const confirmed = this.syncedLastAt(agentId, engineRef)
    if (confirmed === undefined) return observedLastAt > toleranceMs
    return observedLastAt > confirmed + toleranceMs
  }

  hasSyncedSessions(): boolean {
    return this.state !== undefined && Object.keys(this.state.synced).length > 0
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
        if (!ownedRefs.has(item.engineRef)) {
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
        if (!ownedRefs.has(item.engineRef) && !(key in this.state.synced)) {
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
        continue
      }

      const ign = this.state.ignored[key]
      if (ign !== undefined) {
        // Pre-existing unselected session (or user-archived session): never auto-import even if updated later.
        continue
      }

      const syn = this.state.synced[key]
      if (syn !== undefined) {
        // Already manually imported earlier: re-sync when newer turns arrive.
        if (ts > syn.lastAt) {
          toSync.push(item)
        }
        continue
      }

      // Manual-import-only policy: never auto-import unseen external sessions (neither pre-existing nor newly created).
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

  /** Record a manually imported or opened external session so incremental sync tracks it. */
  markImported(agentId: string, engineRef: string, lastAt?: number): void {
    if (!agentId || !engineRef) return
    const key = baselineKey(agentId, engineRef)
    const ts = Math.max(0, Math.round(lastAt ?? Date.now()))
    if (this.state === undefined) {
      // Create minimal state without marking any agent initialized in `agents`, so manual imports
      // performed before the first discovery pass (or while autoSync is off) are never lost.
      this.state = { version: 1, installedAt: Date.now(), agents: {}, ignored: {}, synced: { [key]: { lastAt: ts } } }
      this.save()
      return
    }
    const { migrated } = this.ensureAgentsMap()
    let dirty = migrated
    if (key in this.state.ignored) {
      delete this.state.ignored[key]
      dirty = true
    }
    // Do NOT prematurely mark `agentId` initialized in `agents` here: if the user manually imports one
    // session right after connecting a new agent (before its first `evaluate()` pass completes), the first
    // discovery scan still records the agent's baseline while preserving this `synced[key]` entry.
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
