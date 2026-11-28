/**
 * DeviceNode: ties the hub link, agent adapters, discovery, leases and queues together. Own work.
 * It executes ONLY the hub_to_device methods registered below and the tools declared in its own node.hello; nothing the hub
 * sends is ever interpreted as a command line.
 */
import { randomUUID } from 'node:crypto'
import { join, isAbsolute, dirname, basename } from 'node:path'
import { existsSync, mkdirSync, readdirSync, statSync, type Dirent } from 'node:fs'
import { z } from 'zod'
import {
  ProtocolError, nativeQuestionReply, type NodeHello, type SessionEventDraft, type SessionMeta, type ToolDecl, type AgentDecl, type DeviceInfo,
  type ParamsOf, type ResultOf, type AgentCatalog, type Presence, type SessionQueueState, QUEUE_LIMIT, LIMITS, isKnownErrorCode,
} from '@anywhereai/protocol'
import { HubLink, type LinkState } from './link/client.ts'
import { Outbox } from './link/outbox.ts'
import type { TokenStore } from './link/token-store.ts'
import type { AgentAdapter, AdapterSession, CatalogInfo } from './adapters/types.ts'
import { DraftEmitter } from './adapters/emitter.ts'
import { LeaseStore } from './leases.ts'
import { SessionQueue } from './queue.ts'
import { AttachmentCache } from './attachments.ts'
import { LineageTable } from './discovery/lineage.ts'
import { DigestLedger } from './digest.ts'
import { scanClaudeSessions } from './discovery/claude.ts'
import { scanCodexSessions } from './discovery/codex.ts'
import {
  findClaudeTranscriptFile,
  findCodexRolloutFile,
  importClaudeTranscript,
  importCodexRollout,
  scanNativeAcpStores,
} from './discovery/transcript-import.ts'
import {
  listCodexStoreSessions,
  mirrorCodexThread,
  updateCodexStoreTitle,
} from './discovery/codex-desktop-sync.ts'
import type { DiscoveredSession } from './discovery/types.ts'
import type { ImportedHistoryBatch } from './adapters/types.ts'
import { deniedDirs } from './locations/validate.ts'
import { tildify, real, within } from './locations/paths.ts'
import type { ResolvedLocations } from './locations/resolve.ts'
import { readJsonFile, writeFileAtomic } from './fsutil.ts'
import { TerminalRegistry } from './terminal.ts'
import { ProviderOwnershipJournal } from './runtime/ownership-journal.ts'
import { LocalSourceManager } from './sources/manager.ts'

export interface DiscoveryRoots {
  claude?: string
  codex?: string
  /** Separate Codex Desktop home (e.g. `~/.codex`) when CLI uses a wrapper `CODEX_HOME` (e.g. `~/.codex-gw`). */
  codexDesktop?: string
  /** User home directory for scanning native ACP agent stores (OpenCode, CodeBuddy, Qwen Code, etc.). */
  homeDir?: string
  /** Auto-sync discovered external sessions to Hub on a timer. Defaults to `true` when discovery roots are provided unless explicitly `false`. */
  autoSync?: boolean
  /** Mirror AnywhereAI Codex sessions into `codexDesktop` (`~/.codex`) safely (rollouts + SQLite index only; never touches config.toml/auth.json). */
  mirrorCodexToDesktop?: boolean
}

export interface RemoteFsBridge {
  validateCwd(candidate: string): Promise<string>
  browse(path: string | undefined, showHidden: boolean): Promise<ResultOf<'node.workspace.browse'>>
  create(name: string, parent: string | undefined): Promise<{ cwd: string }>
}

export interface RemoteDiscoveryBridge {
  discover(params: ParamsOf<'node.session.discover'>): Promise<ResultOf<'node.session.discover'>['sessions']>
  importHistory(params: ParamsOf<'node.session.import_history'>): Promise<ImportedHistoryBatch>
}

export interface TerminalController {
  open(p: ParamsOf<'node.terminal.open'> & { cwd: string }): ResultOf<'node.terminal.open'> | Promise<ResultOf<'node.terminal.open'>>
  read(p: ParamsOf<'node.terminal.read'>): ResultOf<'node.terminal.read'>
  input(p: ParamsOf<'node.terminal.input'>): ResultOf<'node.terminal.input'>
  resize(p: ParamsOf<'node.terminal.resize'>): ResultOf<'node.terminal.resize'>
  close(p: ParamsOf<'node.terminal.close'>): ResultOf<'node.terminal.close'> | Promise<ResultOf<'node.terminal.close'>>
  closeSession(sessionId: string): Promise<void>
  closeAll(): Promise<void>
}

export interface AgentEntry { id: string; adapter: AgentAdapter; name?: string; kind?: string; model?: string; defaultPermission?: 'read' | 'write' | 'full'; /** Server runtimes can emit independently of user sends. Restore their observer on startup. */ eagerResume?: boolean }

export interface DeviceTool { decl: ToolDecl; run: (args: Record<string, unknown>) => Promise<unknown> }

/**
 * The device runtime behind `node.bot.create` (the DSH/DS-Bot host in production, a fake in tests). It creates the
 * runtime object and reports the declaration pieces; the NODE owns the agent registry entry, so a caller can never
 * advertise a Bot the node does not route requests to.
 */
export interface DeviceBotHost {
  create(input: { name: string; role?: string; instructions?: string; model?: string; effort?: string; color?: string }): Promise<{
    agent: { id: string; name: string; kind: string; model?: string; adapter: AgentAdapter }
  }>
  /** Remove one Bot from the runtime (its conversations are the hub's timeline, archived by the hub). */
  delete?(input: { agentId: string }): Promise<{ deleted: boolean }>
}

export interface DeviceNodeOptions {
  hubUrl: string
  /** Where node state lives (outbox, leases, lineage, sessions.json, device.json): `<home>/node`. */
  stateDir: string
  locations: ResolvedLocations
  homeDir: string
  store: TokenStore
  device: Omit<DeviceInfo, 'id'> & { id?: string }
  agents: AgentEntry[]
  /** Bot runtime; absent = this device cannot create Bots (`node.bot.create` answers E_UNSUPPORTED_METHOD). */
  botHost?: DeviceBotHost
  /** Explicit transcript roots for CLI-session discovery. Absent = no discovery (the real ~/.claude is never guessed). */
  discovery?: DiscoveryRoots
  discoveryIntervalMs?: number
  tools?: DeviceTool[]
  /** Optional capabilities advertised in node.hello `meta.capabilities`. */
  capabilities?: string[]
  /** Extra non-secret metadata merged into `node.hello.meta` (e.g. `{ transport: 'ssh-relay', relayedBy, sshHost }`). */
  nodeMeta?: Record<string, unknown>
  /** Optional remote filesystem bridge for relayed virtual devices (e.g. SSH stdio relay). */
  remoteFs?: RemoteFsBridge
  /** Optional remote terminal controller for relayed virtual devices. */
  remoteTerminals?: TerminalController
  /** Optional remote external-session discovery/import bridge for relayed virtual devices. */
  remoteDiscovery?: RemoteDiscoveryBridge
  leaseDisconnectMs?: number
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void
  backoff?: { baseMs?: number; capMs?: number }
  random?: () => number
  defaultPermission?: 'read' | 'write' | 'full'
}

interface Rec {
  meta: SessionMeta
  agent: AgentEntry
  session: AdapterSession | undefined
  queue: SessionQueue
  node: DraftEmitter
  capture: TurnCapture | undefined
  off: (() => void) | undefined
  title?: string
  /** How many engine-model title requests this session already spent (max 2; never loops). */
  titleAsked?: number
}

/** Trim a model-proposed title: no quotes/markdown, one line, reasonable length. Undefined = unusable. */
function cleanSessionTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  let text = raw.trim().split('\n').map((line) => line.trim()).filter(Boolean)[0] ?? ''
  text = text.replace(/^[#>*\-\s]+/, '').replace(/[`"'“”‘’]/g, '').replace(/\s+/g, ' ').trim()
  text = text.replace(/[.。!！?？:：;；,，]+$/, '').trim()
  if (text === '' || text.length > 120) return undefined
  return text.slice(0, 60)
}

/** Accumulates one turn for the digest ledger: the query, the FINAL reply (text after the last top-level tool call), timings. */
interface TurnCapture { query: string; origin: string | undefined; startedAt: number; reply: string; afterTool: boolean }

const persistedShape = (r: Rec) => ({ id: r.meta.id, agentId: r.meta.agentId, cwd: r.meta.cwd, noProject:r.meta.noProject, engineRef: r.meta.engineRef, title: r.meta.title, titleSource: r.meta.titleSource, model: r.meta.model, effort: r.meta.effort, writes: r.meta.writes, permissionMode: r.meta.permissionMode, state: r.meta.state, startedBy: r.meta.startedBy, lastAt: r.meta.lastAt, worker: r.meta.worker })
const WorkspaceState = z.object({ permissionMode: z.enum(['read', 'write', 'full']), recentProjects: z.array(z.string().min(1).max(4096)).max(20) })
/** One browse level never materializes more directories than the protocol's `WorkspaceBrowseResultSchema` allows. */
const WORKSPACE_BROWSE_LIMIT = 2_000
/** Breadcrumb chain bound of the same schema. */
const WORKSPACE_CRUMBS_LIMIT = 100

export class DeviceNode {
  readonly link: HubLink
  readonly leases: LeaseStore
  readonly lineage: LineageTable
  readonly digest: DigestLedger
  private readonly o: DeviceNodeOptions
  private readonly recs = new Map<string, Rec>()
  private revision = 1
  private leaseTimer: NodeJS.Timeout | undefined
  private scanTimer: NodeJS.Timeout | undefined
  private offlineSince: number | undefined
  private readonly localId: string
  /** Random per PROCESS: the hub uses it to tell a restarted device runtime from a network blip. */
  readonly bootId: string = randomUUID()
  private readonly tools: Map<string, DeviceTool>
  readonly terminals: TerminalController
  readonly ownership: ProviderOwnershipJournal
  readonly localSources: LocalSourceManager
  readonly attachments: AttachmentCache
  private readonly sessionsFile: string
  private readonly workspaceFile: string
  private workspace: z.infer<typeof WorkspaceState>
  /** `node.agent.catalog` results, cached 60 s (a CLI catalogue probe can start a process). */
  private readonly catalogCache = new Map<string, { at: number; catalog: AgentCatalog }>()
  /** Last model/effort an adapter actually applied per agent (the runtime fact shown as "current"). */
  private readonly applied = new Map<string, { model?: string; effort?: string }>()
  private lastPresenceActive: boolean | undefined
  private lastActivityAt: number | undefined

  constructor(o: DeviceNodeOptions) {
    this.o = o
    this.terminals = o.remoteTerminals ?? new TerminalRegistry({ homeDir: o.homeDir })
    this.ownership = new ProviderOwnershipJournal(o.stateDir, this.bootId)
    this.sessionsFile = join(o.stateDir, 'sessions.json')
    this.workspaceFile = join(o.stateDir, 'workspaces.json')
    const workspaces = WorkspaceState.safeParse(readJsonFile(this.workspaceFile))
    this.workspace = workspaces.success ? workspaces.data : { permissionMode: o.defaultPermission ?? 'write', recentProjects: [] }
    const devFile = join(o.stateDir, 'device.json')
    const saved = readJsonFile(devFile) as { id?: string } | undefined
    this.localId = o.device.id ?? saved?.id ?? `dev_${randomUUID()}`
    if (saved?.id !== this.localId) writeFileAtomic(devFile, JSON.stringify({ id: this.localId }))
    this.tools = new Map((o.tools ?? []).map((t) => [t.decl.name, t]))
    this.leases = new LeaseStore(this.localId, join(o.stateDir, 'leases.json'))
    this.lineage = new LineageTable(join(o.stateDir, 'lineage.json'))
    this.digest = new DigestLedger({ file: join(o.stateDir, 'digest.jsonl') })
    this.attachments = new AttachmentCache({
      rootDir: join(o.locations.home.path, 'attachments'),
      hubUrl: o.hubUrl,
      getToken: () => o.store.load()?.deviceToken,
    })
    this.link = new HubLink({
      url: o.hubUrl, store: o.store, device: this.deviceInfo(), hello: () => this.buildHello(),
      outbox: new Outbox({ file: join(o.stateDir, 'outbox.jsonl') }), log: o.log, backoff: o.backoff, random: o.random,
      onState: (s) => { this.onLinkState(s) },
      // A node's own revision restarts at 1 per process; adopt the hub's watermark so a later hello update (a new Bot,
      // a capability change) is not silently dropped as stale by the hub's monotonic `node_rev` gate.
      onHello: (res) => { if (typeof res.nodeRevision === 'number' && res.nodeRevision >= this.revision) this.revision = res.nodeRevision + 1 },
    })
    this.localSources = new LocalSourceManager({
      push: (params) => this.link.request('core.source.push', params),
      isOnline: () => this.link.state() === 'online',
      log: o.log,
    })
    this.registerHandlers()
    this.restoreSessions()
  }

  private deviceInfo(): DeviceInfo { return { ...this.o.device, id: this.o.store.load()?.deviceId ?? this.localId } as DeviceInfo }

  // ── hello ───────────────────────────────────────────────────────────────────────────────────────────────────────
  async declareAgents(): Promise<AgentDecl[]> {
    const out: AgentDecl[] = []
    for (const a of this.o.agents) {
      const d = await a.adapter.detect().catch(() => ({ found: false, signedIn: 'unknown' as const }))
      if (d.found) await a.adapter.probeCapabilities?.().catch(() => undefined) // fork/ask probe is best effort; capabilities() reports what it learned
      // The agent's default model is a real device fact (the catalogue's default), not a configured placeholder.
      const cat = d.found ? await this.agentCatalog(a.id).catch(() => undefined) : undefined
      const engineModel = cat?.model ?? cat?.models[0]?.id ?? a.model
      out.push({
        id: a.id, kind: a.kind ?? 'cli', name: a.name ?? a.id,
        engine: { runtime: a.adapter.kind, ...(engineModel ? { model: engineModel } : {}), ...('version' in d && d.version ? { version: d.version } : {}) },
        state: d.found ? (d.signedIn === 'no' ? 'needs_login' : 'ready') : 'unavailable',
        capabilities: { ...a.adapter.capabilities(), discover: a.adapter.capabilities().discover || this.o.discovery !== undefined || this.o.remoteDiscovery !== undefined },
        defaultPermission: a.defaultPermission ?? this.workspace.permissionMode,
      })
    }
    return out
  }

  /**
   * The per-agent catalogue behind `node.agent.catalog`, cached 60 s. Adapters without `catalog()` fall back to
   * `listModels()` marked `source:'static'`; a failure yields an EMPTY catalogue (the UI degrades, it never invents
   * options). The current model/effort is the last value an adapter actually applied (a runtime fact), else the
   * catalogue's own default.
   */
  async agentCatalog(agentId: string): Promise<AgentCatalog> {
    const cached = this.catalogCache.get(agentId)
    if (cached !== undefined && Date.now() - cached.at < 60_000) return cached.catalog
    const a = this.agent(agentId)
    // A catalogue probe may start a CLI; never let it delay hello or a request indefinitely (the UI degrades instead).
    let timer: NodeJS.Timeout | undefined
    const degraded: CatalogInfo = { models: [], canSwitch: false, source: 'static' }
    // Cold start may spawn the engine (codex app-server; a user wrapper may also bring up its gateway tunnel), so 15 s.
    const timeout = new Promise<CatalogInfo>((resolve) => { timer = setTimeout(() => { resolve(degraded) }, 15_000); timer.unref() })
    let info: CatalogInfo
    try {
      const probe = a.adapter.catalog !== undefined
        ? a.adapter.catalog()
        : a.adapter.listModels().then((models): CatalogInfo => ({ models, canSwitch: true, source: 'static' }))
      info = await Promise.race([probe, timeout])
    } catch {
      info = degraded
    } finally {
      clearTimeout(timer)
    }
    const applied = this.applied.get(agentId)
    const model = applied?.model ?? info.model
    const effort = applied?.effort ?? info.effort
    const catalog: AgentCatalog = {
      agentId,
      models: info.models.slice(0, 64).map((m) => {
        // Adapters may report effort levels as plain ids (CLI probes) or as `{id,name}` declarations (DSH/provider
        // catalogues): the protocol accepts both; normalise to the declaration shape here, keeping display names.
        const decls = (Array.isArray(m.efforts) ? m.efforts : []).slice(0, 24).map((e) => {
          const row = e as unknown as string | { id?: unknown; name?: unknown }
          if (typeof row === 'string') return { id: row }
          return { id: String(row.id ?? ''), ...(typeof row.name === 'string' && row.name ? { name: row.name } : {}) }
        }).filter((e) => e.id !== '')
        return {
          id: m.id, ...(m.name ? { name: m.name } : {}),
          ...(decls.length > 0 ? { efforts: decls } : {}),
          ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
        }
      }),
      ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      canSwitch: info.canSwitch, source: info.source,
    }
    this.catalogCache.set(agentId, { at: Date.now(), catalog })
    return catalog
  }
  private agentDecls: AgentDecl[] = []
  async refreshAgents(): Promise<void> { this.agentDecls = await this.declareAgents(); this.revision++ }

  private agentActiveUntil = 0
  hasActiveAgentWork(): boolean { return Date.now() < this.agentActiveUntil || [...this.recs.values()].some(r => r.meta.state === 'running' || r.meta.state === 'waiting_user' || r.session?.state() === 'running') }

  /**
   * Honest presence: `active` = this device currently has agent work running (not the owner's foreground app, which the
   * node cannot observe without a platform API). `lastActivityAt` is the last user-originated input the node saw.
   */
  private presence(): Presence {
    const active = this.agentWorkActive()
    // A hello is only sent over a live socket: `connecting` is online for presence purposes (the handshake is in flight).
    const state = this.link.state() === 'online' || this.link.state() === 'connecting' ? 'online' as const : 'intermittent' as const
    return { state, active, ...(this.lastActivityAt !== undefined ? { lastActivityAt: this.lastActivityAt } : {}) }
  }

  /** Presence `active` = agent work is happening right now (the vault-sync grace tail is not a presence fact). */
  private agentWorkActive(): boolean {
    return [...this.recs.values()].some((r) => r.meta.state === 'running' || r.meta.state === 'waiting_user' || r.session?.state() === 'running')
  }

  /** Send `core.presence.update` only when the active state actually changes (never per event). */
  private maybePresence(): void {
    const active = this.agentWorkActive()
    if (this.lastPresenceActive === active) return
    this.lastPresenceActive = active
    if (this.link.state() === 'online') this.link.notify('core.presence.update', { presence: this.presence() })
  }

  buildHello(): NodeHello {
    const l = this.o.locations
    return {
      device: this.deviceInfo(),
      presence: this.presence(),
      tools: [...this.tools.values()].map((t) => t.decl),
      agents: this.agentDecls,
      paths: {
        home: { ...l.home }, vault: { ...l.vault }, workspace: { ...l.workspace }, shellData: { ...l.shellData },
        denied: deniedDirs(this.o.homeDir).map((d) => tildify(d, this.o.homeDir)),
      },
      revision: this.revision,
      workspaceDefaults: this.workspaceDefaults(),
      meta: { ...(this.o.nodeMeta ?? {}), capabilities: [...new Set([...(this.o.capabilities ?? []), 'terminal'])], node: 'anywhereai-node/0.1.0', bootId: this.bootId },
    }
  }

  private workspaceDefaults(): { defaultCwd: string; cwd: string; permissionMode: 'read' | 'write' | 'full'; recentProjects: string[] } {
    const cwd = this.o.locations.workspace.path
    return { defaultCwd: cwd, cwd, permissionMode: this.workspace.permissionMode, recentProjects: this.workspace.recentProjects }
  }

  /** Validate working directory (delegates to remoteFs when running as a relayed virtual device). */
  private async validateCwd(candidate: string): Promise<string> {
    if (this.o.remoteFs) return this.o.remoteFs.validateCwd(candidate)
    return this.sessionCwd(candidate)
  }

  /** Sync title and/or Codex Desktop mirror back to native desktop/CLI stores (best-effort, never fails a turn). */
  private syncNativeSession(r: Rec, opts: { titleChanged?: boolean } = {}): void {
    const ref = r.meta.engineRef
    if (!ref) return
    const title = r.meta.title?.trim()
    if (opts.titleChanged && title && typeof r.agent.adapter.syncTitle === 'function') {
      void r.agent.adapter.syncTitle(ref, title, r.meta.cwd).catch(() => undefined)
    }
    const d = this.o.discovery
    if (r.agent.adapter.kind === 'codex' && d?.codex && d.codexDesktop && d.codex !== d.codexDesktop) {
      if (d.mirrorCodexToDesktop) {
        void mirrorCodexThread({
          sourceHome: d.codex,
          targetHome: d.codexDesktop,
          threadId: ref,
          ...(title ? { title } : {}),
          ...(r.meta.cwd ? { cwd: r.meta.cwd } : {}),
        }).catch(() => undefined)
      }
      if (opts.titleChanged && title) {
        void updateCodexStoreTitle(d.codex, ref, title).catch(() => undefined)
        if (d.mirrorCodexToDesktop) void updateCodexStoreTitle(d.codexDesktop, ref, title).catch(() => undefined)
      }
    }
  }

  /** Browse external sessions across all native stores + live adapter `listSessions` (on-demand for UI import modal). */
  async discoverExternalSessions(p: ParamsOf<'node.session.discover'>): Promise<ResultOf<'node.session.discover'>> {
    if (this.o.remoteDiscovery) {
      const items = await this.o.remoteDiscovery.discover(p)
      const annotated = items.map((item) => {
        const linked = this.lineage.sessionFor(item.engineRef) ?? [...this.recs.values()].find((r) => r.meta.engineRef === item.engineRef && r.meta.state !== 'archived')?.meta.id
        return { ...item, ...(linked ? { importedSessionId: linked } : {}) }
      })
      return { sessions: annotated.slice(0, p.limit) }
    }

    const d = this.o.discovery
    const byKey = new Map<string, ResultOf<'node.session.discover'>['sessions'][number]>()
    const addItem = (item: ResultOf<'node.session.discover'>['sessions'][number]): void => {
      if (p.agentId && item.agentId !== p.agentId) return
      if (p.cwd && item.cwd !== p.cwd) return
      const key = `${item.agentId}\u0000${item.engineRef}`
      const prev = byKey.get(key)
      if (!prev || (item.lastAt ?? 0) > (prev.lastAt ?? 0) || (item.canImportHistory && !prev.canImportHistory)) {
        const linked = this.lineage.sessionFor(item.engineRef) ?? [...this.recs.values()].find((r) => r.meta.engineRef === item.engineRef && r.meta.state !== 'archived')?.meta.id
        byKey.set(key, {
          ...prev,
          ...item,
          ...(linked ? { importedSessionId: linked } : {}),
        })
      }
    }

    const agentForEngine = (engine: string): string | undefined => {
      const exact = this.o.agents.find((a) => a.id === engine || a.adapter.kind === engine || a.adapter.kind === `acp:${engine}`)
      return exact?.id
    }

    // 1. Claude Code on-disk transcripts
    if (d?.claude) {
      const claudeAgentId = agentForEngine('claude')
      if (claudeAgentId && (!p.agentId || p.agentId === claudeAgentId)) {
        for (const s of scanClaudeSessions({ root: d.claude, maxFiles: 400 })) {
          if (s.parentEngineRef) continue
          addItem({
            agentId: claudeAgentId,
            engine: 'claude',
            engineRef: s.engineRef,
            title: s.title,
            ...(s.cwd ? { cwd: s.cwd } : {}),
            ...(s.createdAt !== undefined ? { createdAt: s.createdAt } : {}),
            ...(s.lastAt !== undefined ? { lastAt: s.lastAt } : {}),
            sourceStore: 'claude-code',
            sourceLabel: 'Claude Code',
            canImportHistory: true,
          })
        }
      }
    }

    // 2. Codex CLI + Codex Desktop stores (supports dual CODEX_HOME like ~/.codex-gw + ~/.codex!)
    const codexAgentId = agentForEngine('codex')
    if (codexAgentId && (!p.agentId || p.agentId === codexAgentId)) {
      const codexStores: Array<{ root: string; id: string; label: string }> = []
      if (d?.codexDesktop) {
        codexStores.push({ root: d.codexDesktop, id: 'codex-desktop', label: 'Codex Desktop (~/.codex)' })
      }
      if (d?.codex && d.codex !== d.codexDesktop) {
        codexStores.push({
          root: d.codex,
          id: 'codex-cli',
          label: d.codexDesktop ? `Codex CLI (${basename(d.codex)})` : 'Codex',
        })
      }
      for (const store of codexStores) {
        const list = await listCodexStoreSessions({ root: store.root, sourceStore: store.id, sourceLabel: store.label, limit: 200 }).catch(() => [])
        for (const s of list) {
          if (s.parentEngineRef) continue
          addItem({
            agentId: codexAgentId,
            engine: 'codex',
            engineRef: s.engineRef,
            title: s.title,
            ...(s.cwd ? { cwd: s.cwd } : {}),
            ...(s.model ? { model: s.model } : {}),
            ...(s.createdAt !== undefined ? { createdAt: s.createdAt } : {}),
            ...(s.lastAt !== undefined ? { lastAt: s.lastAt } : {}),
            sourceStore: s.sourceStore ?? store.id,
            sourceLabel: s.sourceLabel ?? store.label,
            canImportHistory: s.canImportHistory ?? true,
          })
        }
      }
    }

    // 3. On-disk ACP native stores (OpenCode, CodeBuddy, Qwen Code, etc.)
    const scanHome = d?.homeDir ?? this.o.homeDir
    if (d && scanHome) {
      for (const s of scanNativeAcpStores(scanHome)) {
        const aid = agentForEngine(s.engine)
        if (!aid || (p.agentId && p.agentId !== aid)) continue
        addItem({
          agentId: aid,
          engine: s.engine,
          engineRef: s.engineRef,
          title: s.title,
          ...(s.cwd ? { cwd: s.cwd } : {}),
          ...(s.createdAt !== undefined ? { createdAt: s.createdAt } : {}),
          ...(s.lastAt !== undefined ? { lastAt: s.lastAt } : {}),
          ...(s.sourceStore ? { sourceStore: s.sourceStore } : {}),
          ...(s.sourceLabel ? { sourceLabel: s.sourceLabel } : {}),
          canImportHistory: s.canImportHistory ?? true,
        })
      }
    }

    // 4. Live RPC `adapter.listSessions()` for ACP agents (or Codex if no local root)
    for (const entry of this.o.agents) {
      if (p.agentId && entry.id !== p.agentId) continue
      if (typeof entry.adapter.listSessions !== 'function') continue
      if (entry.adapter.kind === 'codex' && (d?.codex || d?.codexDesktop)) continue
      const live = await entry.adapter.listSessions(p.cwd).catch(() => [])
      for (const s of live) {
        if (s.parentEngineRef) continue
        addItem({
          agentId: entry.id,
          engine: s.engine,
          engineRef: s.engineRef,
          title: s.title || '(untitled)',
          ...(s.cwd ? { cwd: s.cwd } : {}),
          ...(s.model ? { model: s.model } : {}),
          ...(s.createdAt !== undefined ? { createdAt: s.createdAt } : {}),
          ...(s.lastAt !== undefined ? { lastAt: s.lastAt } : {}),
          ...(s.sourceStore ? { sourceStore: s.sourceStore } : {}),
          ...(s.sourceLabel ? { sourceLabel: s.sourceLabel } : {}),
          canImportHistory: s.canImportHistory ?? typeof entry.adapter.loadHistory === 'function',
        })
      }
    }

    let items = [...byKey.values()]
    if (p.query && p.query.trim()) {
      const q = p.query.trim().toLowerCase()
      items = items.filter((s) =>
        s.title.toLowerCase().includes(q) ||
        (s.cwd?.toLowerCase().includes(q) ?? false) ||
        s.engineRef.toLowerCase().includes(q) ||
        (s.sourceLabel?.toLowerCase().includes(q) ?? false) ||
        s.agentId.toLowerCase().includes(q),
      )
    }
    items.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
    return { sessions: items.slice(0, p.limit) }
  }

  /** Load full conversation history for an external session into deterministic, idempotent `SessionEventDraft`s. */
  async importSessionHistory(p: ParamsOf<'node.session.import_history'>): Promise<ResultOf<'node.session.import_history'>> {
    const agent = this.agent(p.agentId)
    this.lineage.record(p.sessionId, p.engineRef)

    if (this.o.remoteDiscovery) {
      const batch = await this.o.remoteDiscovery.importHistory(p)
      return batch as unknown as ResultOf<'node.session.import_history'>
    }

    const d = this.o.discovery
    const importOpts = {
      sessionId: p.sessionId,
      engineRef: p.engineRef,
      ...(p.afterSourceSeq !== undefined ? { afterSourceSeq: p.afterSourceSeq } : {}),
      maxEvents: p.maxEvents,
      maxBytes: p.maxBytes,
    }

    // 1. Claude Code transcript JSONL
    if (agent.adapter.kind === 'claude' && d?.claude) {
      const file = findClaudeTranscriptFile(d.claude, p.engineRef)
      if (file) {
        return importClaudeTranscript(file, importOpts) as unknown as ResultOf<'node.session.import_history'>
      }
    }

    // 2. Codex rollout JSONL (checks both CLI CODEX_HOME and Codex Desktop ~/.codex; mirrors into CLI home for resume!)
    if (agent.adapter.kind === 'codex') {
      const preferredRoots: Array<{ root: string; isDesktop: boolean }> = []
      if (p.sourceStore === 'codex-desktop') {
        if (d?.codexDesktop) preferredRoots.push({ root: d.codexDesktop, isDesktop: true })
        if (d?.codex && d.codex !== d.codexDesktop) preferredRoots.push({ root: d.codex, isDesktop: false })
      } else {
        if (d?.codex) preferredRoots.push({ root: d.codex, isDesktop: false })
        if (d?.codexDesktop && d.codexDesktop !== d.codex) preferredRoots.push({ root: d.codexDesktop, isDesktop: true })
      }
      for (const candidate of preferredRoots) {
        const file = findCodexRolloutFile(candidate.root, p.engineRef)
        if (!file) continue
        let mirroredForResume = false
        // If importing from Codex Desktop (~/.codex) while CLI uses a separate CODEX_HOME (e.g. ~/.codex-gw),
        // mirror the rollout + SQLite index into the CLI's home so `thread/resume` succeeds immediately!
        if (candidate.isDesktop && d?.codex && d.codex !== candidate.root) {
          const res = await mirrorCodexThread({
            sourceHome: candidate.root,
            targetHome: d.codex,
            threadId: p.engineRef,
            ...(p.cwd ? { cwd: p.cwd } : {}),
            originator: 'anywhereai-node',
          }).catch(() => ({ mirrored: false, indexedInSqlite: false }))
          mirroredForResume = res.mirrored
        }
        const batch = importCodexRollout(file, importOpts)
        return { ...batch, ...(mirroredForResume ? { mirroredForResume: true } : {}) } as unknown as ResultOf<'node.session.import_history'>
      }
    }

    // 3. ACP adapter native `loadHistory` (via ACP `session/load`)
    if (typeof agent.adapter.loadHistory === 'function') {
      const batch = await agent.adapter.loadHistory(p.engineRef, {
        sessionId: p.sessionId,
        ...(p.cwd ? { cwd: p.cwd } : {}),
        ...(p.afterSourceSeq !== undefined ? { afterSourceSeq: p.afterSourceSeq } : {}),
        maxEvents: p.maxEvents,
        maxBytes: p.maxBytes,
      }).catch(() => undefined)
      if (batch) return batch as unknown as ResultOf<'node.session.import_history'>
    }

    // 4. Fallback for Claude-compatible ACP stores (CodeBuddy / Qwen Code)
    const home = d?.homeDir ?? this.o.homeDir
    if (home) {
      const storeRoot = agent.id === 'codebuddy' ? join(home, '.codebuddy') : agent.id === 'qwen-code' ? join(home, '.qwen') : undefined
      if (storeRoot) {
        const file = findClaudeTranscriptFile(storeRoot, p.engineRef)
        if (file) return importClaudeTranscript(file, importOpts) as unknown as ResultOf<'node.session.import_history'>
      }
    }

    return {
      events: [],
      nextSourceSeq: Math.max(0, p.afterSourceSeq ?? 0),
      hasMore: false,
      truncated: false,
    }
  }

  /** Workspace paths are local policy; the server supplies a path, never an executable. */
  private sessionCwd(candidate: string): string {
    if (!isAbsolute(candidate) || candidate.includes('\0')) throw new ProtocolError('E_VALIDATION', 'an absolute working directory is required')
    const cwd = real(candidate)
    if (dirname(cwd) === cwd || deniedDirs(this.o.homeDir).some(d => within(cwd, real(d)))) throw new ProtocolError('E_FORBIDDEN', 'this directory cannot be used as a workspace')
    try { if (!statSync(cwd).isDirectory()) throw new Error('not a directory') }
    catch { throw new ProtocolError('E_VALIDATION', 'working directory does not exist') }
    return cwd
  }

  /**
   * The device account's home directory, canonical. It is the browse anchor (crumbs start here when the target lies
   * inside it) and the reference the denied directories are derived from.
   */
  private deviceHome(): string { return real(this.o.homeDir) }

  /**
   * Validate one browsable device directory (workspace round §设备节点): absolute, no `..` segment, an existing
   * directory, neither the filesystem root nor a denied home (`~/.dsh`, `~/.claude`, `~/.codex`). Returns the realpath,
   * so every path a caller gets back is canonical and a symlink cannot hide nesting.
   */
  private browseDir(candidate: string): string {
    if (candidate === '' || candidate.includes('\0') || !isAbsolute(candidate)) throw new ProtocolError('E_VALIDATION', 'an absolute directory path is required')
    // POSIX allows a backslash in a name, so `..` is only a segment where the platform actually separates.
    const segments = process.platform === 'win32' ? candidate.split(/[\\/]+/) : candidate.split('/')
    if (segments.includes('..')) throw new ProtocolError('E_VALIDATION', "a directory path must not contain '..'")
    const target = real(candidate)
    if (dirname(target) === target) throw new ProtocolError('E_FORBIDDEN', 'the filesystem root cannot be used as a workspace')
    if (deniedDirs(this.o.homeDir).some(d => within(target, real(d)))) throw new ProtocolError('E_FORBIDDEN', 'this directory cannot be used as a workspace')
    let st
    try { st = statSync(target) } catch { throw new ProtocolError('E_VALIDATION', 'directory does not exist') }
    if (!st.isDirectory()) throw new ProtocolError('E_VALIDATION', 'not a directory')
    return target
  }

  /**
   * The directories one level below `target`: a workspace is a directory, so files never participate. Dot
   * directories are hidden unless asked for, denied homes are never offered, symlinks are listed by the directory they
   * actually open, and the level is name-sorted case-insensitively and bounded (protocol schema bound).
   */
  private listWorkspaceDirs(target: string, showHidden: boolean): Array<{ name: string; path: string; hidden?: true }> {
    const denied = deniedDirs(this.o.homeDir).map(d => real(d))
    let entries: Dirent[]
    try { entries = readdirSync(target, { withFileTypes: true }) } catch { throw new ProtocolError('E_FORBIDDEN', 'this directory is not readable') }
    const dirs: Array<{ name: string; path: string; hidden?: true }> = []
    for (const e of entries) {
      const hidden = e.name.startsWith('.')
      if (hidden && !showHidden) continue
      const path = join(target, e.name)
      // Never emit a row the protocol's field bounds would refuse.
      if (e.name.length > 500 || path.length > 4_096) continue
      let isDir = e.isDirectory()
      if (!isDir && e.isSymbolicLink()) { try { isDir = statSync(path).isDirectory() } catch { continue } } // broken/cyclic link: not enterable
      if (!isDir) continue
      const resolved = e.isSymbolicLink() ? real(path) : path
      if (denied.some(d => within(resolved, d))) continue
      dirs.push({ name: e.name, path: resolved, ...(hidden ? { hidden: true as const } : {}) })
    }
    dirs.sort((a, b) => {
      const al = a.name.toLowerCase(), bl = b.name.toLowerCase()
      if (al !== bl) return al < bl ? -1 : 1
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0 // stable, deterministic tie-break between cases
    })
    return dirs.slice(0, WORKSPACE_BROWSE_LIMIT)
  }

  /** Breadcrumb chain, anchor inclusive: from the device home when `target` is inside it, else from the filesystem root. */
  private workspaceCrumbs(target: string): Array<{ name: string; path: string }> {
    const home = this.deviceHome()
    const insideHome = within(target, home)
    const crumbs: Array<{ name: string; path: string }> = []
    let at = target
    for (;;) {
      const name = basename(at)
      crumbs.unshift({ name: name === '' ? at : name, path: at }) // a root has no basename: label it by its path
      if (insideHome && at === home) break
      const up = dirname(at)
      if (up === at) break
      at = up
    }
    return crumbs.slice(-WORKSPACE_CRUMBS_LIMIT)
  }

  /**
   * The directory one level up, or absent when there is no browsable one: the filesystem root itself is refused as a
   * workspace, so a first-level directory reports no parent instead of a link the browser could not follow.
   */
  private workspaceParent(target: string): string | undefined {
    const up = dirname(target)
    if (up === target || dirname(up) === up) return undefined
    return up
  }

  private rememberWorkspace(cwd: string, permissionMode: 'read' | 'write' | 'full'): void {
    this.workspace = { permissionMode, recentProjects: [cwd, ...this.workspace.recentProjects.filter(p => p !== cwd)].slice(0, 20) }
    writeFileAtomic(this.workspaceFile, JSON.stringify(this.workspace))
    this.agentDecls = this.agentDecls.map(a => ({ ...a, defaultPermission: this.o.agents.find(x => x.id === a.id)?.defaultPermission ?? permissionMode }))
    this.revision++
    if (this.link.state() === 'online') void this.link.request('core.node.update', { node: this.buildHello() }).catch(() => undefined)
  }

  // ── lifecycle ───────────────────────────────────────────────────────────────────────────────────────────────────
  async start(): Promise<void> {
    // Reap any orphaned provider process groups left behind by a previous crashed boot (Orca ownership journal).
    await this.ownership.recoverOrphans().then(({ swept }) => {
      if (swept > 0) this.o.log?.('warn', 'reaped orphaned provider process groups from previous boot', { swept })
    }).catch(() => undefined)
    await this.refreshAgents()
    for (const r of this.recs.values()) if (r.agent.eagerResume) await this.ensureOpen(r)
    this.link.start()
    if (this.o.discovery && this.o.discovery.autoSync !== false && (this.o.discoveryIntervalMs ?? 60_000) > 0) {
      this.scanTimer = setInterval(() => { void this.syncDiscovered() }, this.o.discoveryIntervalMs ?? 60_000)
      this.scanTimer.unref()
    }
  }

  async stop(): Promise<void> {
    clearInterval(this.scanTimer); clearTimeout(this.leaseTimer)
    this.localSources.stop()
    await this.terminals.closeAll()
    await this.link.stop()
    for (const r of this.recs.values()) { r.off?.(); await r.session?.close().catch(() => undefined) }
    for (const a of this.o.agents) await a.adapter.dispose().catch(() => undefined)
  }

  private onLinkState(s: LinkState): void {
    if (s === 'backoff' || s === 'revoked' || s === 'stopped') void this.terminals.closeAll()
    if (s === 'online') {
      this.offlineSince = undefined
      clearTimeout(this.leaseTimer)
      for (const r of this.recs.values()) this.pushQueue(r)
      if (this.o.discovery?.autoSync !== false) void this.syncDiscovered()
    } else if (this.offlineSince === undefined && s !== 'idle') {
      this.offlineSince = Date.now()
      clearTimeout(this.leaseTimer)
      this.leaseTimer = setTimeout(() => { this.releaseStaleLeases() }, this.o.leaseDisconnectMs ?? 30 * 60_000)
      this.leaseTimer.unref()
    }
  }

  /** Disconnect-timeout: leases of sessions that are not running are released (a running turn keeps its lease until it ends). */
  releaseStaleLeases(): number {
    let n = 0
    for (const r of this.recs.values()) if (r.meta.writes && r.session?.state() !== 'running') { n += this.leases.releaseBySession(r.meta.id); r.meta.writes = false }
    if (n > 0) this.o.log?.('warn', 'leases released after disconnect timeout', { n })
    this.persist()
    return n
  }

  // ── discovery ───────────────────────────────────────────────────────────────────────────────────────────────────
  discover(): DiscoveredSession[] {
    const d = this.o.discovery
    if (d === undefined) return []
    return [...(d.claude ? scanClaudeSessions({ root: d.claude }) : []), ...(d.codex ? scanCodexSessions({ root: d.codex }) : [])]
  }

  private metaOfDiscovered(s: DiscoveredSession): SessionMeta {
    const agentId = this.o.agents.find((a) => a.adapter.kind === s.engine)?.id ?? s.engine
    return {
      id: `dev:${agentId}:${s.engineRef}`, agentId, deviceId: this.localId, title: s.title, titleSource: 'engine', ...(s.cwd ? { cwd: s.cwd } : {}), engineRef: s.engineRef,
      state: 'idle', startedBy: 'device', writes: false, ...(s.lastAt ? { lastAt: s.lastAt } : {}), ...(s.createdAt ? { createdAt: s.createdAt } : {}),
      ...(s.parentEngineRef ? { parentSessionId: `dev:${agentId}:${s.parentEngineRef}` } : {}),
    }
  }

  /** Discovered CLI sessions that the platform does not already own (resume lineage prevents re-announcing a resumed copy). */
  discoveredMetas(): SessionMeta[] {
    return this.discover().filter((s) => !this.lineage.isKnown(s.engineRef)).map((s) => this.metaOfDiscovered(s))
  }

  async syncDiscovered(): Promise<number> {
    if (this.o.discovery === undefined || this.link.state() !== 'online') return 0
    const metas = this.discoveredMetas()
    const byAgent = new Map<string, SessionMeta[]>()
    for (const m of metas) byAgent.set(m.agentId, [...(byAgent.get(m.agentId) ?? []), m])
    let n = 0
    for (const [agentId, sessions] of byAgent) {
      try { await this.link.request('core.sessions.sync', { agentId, sessions: sessions.slice(0, 500), complete: true }); n += sessions.length } catch { /* retried at the next tick */ }
    }
    return n
  }

  // ── sessions ────────────────────────────────────────────────────────────────────────────────────────────────────
  private persist(): void { writeFileAtomic(this.sessionsFile, JSON.stringify({ version: 1, sessions: [...this.recs.values()].map(persistedShape) })) }
  private restoreSessions(): void {
    const raw = readJsonFile(this.sessionsFile) as { sessions?: Array<ReturnType<typeof persistedShape>> } | undefined
    for (const p of raw?.sessions ?? []) {
      const agent = this.o.agents.find((a) => a.id === p.agentId)
      if (agent === undefined || p.state === 'archived') continue
      if (agent.kind === 'super' && [...this.recs.values()].some(r => r.agent.id === agent.id)) continue
      this.recs.set(p.id, this.newRec({ id: p.id, agentId: p.agentId, title: p.title, titleSource: p.titleSource ?? 'default', ...(p.model ? { model: p.model } : {}), ...(p.effort ? { effort: p.effort } : {}), ...(p.cwd ? { cwd: p.cwd } : {}), ...(p.engineRef ? { engineRef: p.engineRef } : {}), state: 'idle', startedBy: p.startedBy, writes: p.writes, noProject:p.noProject??false, permissionMode: p.permissionMode ?? (p.writes ? 'write' : 'read'), ...(p.lastAt ? { lastAt: p.lastAt } : {}), ...(p.worker ? { worker: true } : {}) }, agent))
    }
  }
  private newRec(meta: SessionMeta, agent: AgentEntry): Rec {
    return { meta, agent, session: undefined, queue: new SessionQueue(), node: new DraftEmitter(meta.id), capture: undefined, off: undefined }
  }
  private rec(id: string): Rec { const r = this.recs.get(id); if (r === undefined) throw new ProtocolError('E_SESSION_NOT_FOUND', 'unknown session', { sessionId: id } as never); return r }
  private agent(id: string): AgentEntry { const a = this.o.agents.find((x) => x.id === id); if (a === undefined) throw new ProtocolError('E_NO_AGENT', 'unknown agent', { agentId: id } as never); return a }

  private nodeEvent(r: Rec, body: { kind: string; [k: string]: unknown }): void { this.link.emit(r.node.emit(body)) }
  private setState(r: Rec, state: SessionMeta['state']): void {
    if (r.meta.state === state) return
    r.meta.state = state
    r.meta.lastAt = Date.now()
    this.nodeEvent(r, { kind: 'state_changed', state })
    this.maybePresence()
  }

  private async ensureOpen(r: Rec): Promise<AdapterSession> {
    if (r.session !== undefined && r.session.state() !== 'closed') return r.session
    const s = await r.agent.adapter.open({
      sessionId: r.meta.id, cwd: r.meta.cwd ?? this.o.locations.workspace.path, engineRef: r.meta.engineRef,
      mode: r.meta.writes ? r.meta.permissionMode ?? 'write' : 'read',
      ...(r.meta.model !== undefined ? { model: r.meta.model } : {}),
      ...(r.meta.effort !== undefined ? { effort: r.meta.effort } : {}),
      ...(r.meta.title !== undefined && r.meta.title !== '' ? { title: r.meta.title } : {}),
      // A worker conversation MUST be reopened as a worker: the runtime would otherwise bind it to the agent's
      // permanent conversation, mixing the window content into the monitor bot's main chat.
      ...(r.meta.worker === true ? { worker: true } : {}),
      system: `Shared Markdown document library: ${JSON.stringify(this.o.locations.vault.path)}. Use native file/search/edit tools to maintain .md files. Read root and target directory AGENTS.md first. When adding a todo with background, steps, or acceptance criteria, also create a companion detail note (<todo-doc>/<slug>.md, type: note) and link it on the task line via [[<todo-doc>/<slug>|详情]]. Changes are validated and synchronized by AnywhereAI; protected guides/system documents require user approval. Do not bypass validation or approval.`,
    })
    r.session = s
    r.off?.()
    r.off = s.onEvent((d) => { this.onAdapterEvent(r, d) })
    void s.whenEngineRef().then((ref) => {
      if (ref === undefined) return
      // Resume may mint a NEW engine id: remember every id so discovery does not announce the resumed copy as a new device session.
      this.lineage.record(r.meta.id, ref)
      if (r.meta.engineRef !== ref) { r.meta.engineRef = ref; this.persist(); void this.link.request('core.session.upsert', { session: r.meta }).catch(() => undefined) }
      this.adoptEngineTitle(r)
    })
    return s
  }

  /**
   * Normalize a subagent adapter failure to a protocol error. The DEVICE-side adapter is plain ESM and throws its host's
   * code as a plain Error (`E_SUBAGENT_NOT_RESUMABLE` etc.); the link would otherwise collapse that to E_INTERNAL, so the
   * known registry code is preserved here. Unknown failures stay E_INTERNAL (the honest "runtime fault").
   */
  private subagentFailure(e: unknown, fallback: string): ProtocolError {
    if (e instanceof ProtocolError) return e
    const code = (e as { code?: unknown } | null)?.code
    const message = e instanceof Error ? e.message : fallback
    return typeof code === 'string' && isKnownErrorCode(code) ? new ProtocolError(code, message) : new ProtocolError('E_INTERNAL', message)
  }

  /**
   * Engines with their own naming (DSH title service, Codex thread names) report through `session_title`. Engines without
   * one (Codex app-server usually, Claude Code) get a title from their OWN model after the first completed turn — never
   * from the user's first message. Runs in the background; failures leave the session untitled instead of blocking a turn.
   */
  private maybeGenerateTitle(r: Rec): void {
    const adapter = r.agent.adapter
    if (typeof adapter.suggestTitle !== 'function') return
    if (r.meta.titleSource !== 'default') return
    if ((r.titleAsked ?? 0) >= 2) return
    const capture = r.capture
    if (capture === undefined) return
    const query = capture.query.trim()
    const reply = capture.reply.trim()
    if (query === '' && reply === '') return
    r.titleAsked = (r.titleAsked ?? 0) + 1
    const snapshot = [query !== '' ? 'User: ' + query.slice(0, 2_000) : '', reply !== '' ? 'Assistant: ' + reply.slice(0, 2_000) : ''].filter(Boolean).join('\n\n')
    void adapter.suggestTitle(snapshot).then((raw) => {
      const title = cleanSessionTitle(raw)
      if (title === undefined || r.meta.titleSource !== 'default') return
      r.meta.title = title
      r.meta.titleSource = 'auto'
      this.persist()
      this.syncNativeSession(r, { titleChanged: true })
      void this.link.request('core.session.upsert', { session: r.meta }).catch(() => undefined)
    }).catch(() => { /* untitled is honest; the next turn may ask once more */ })
  }

  /**
   * Adopt the CLI's own name for a session the hub opened without one. Only `default`/`auto` titles are replaced (a user
   * title is never overwritten) and the result goes through `core.session.upsert`, so the hub owns whether it keeps it.
   */
  private adoptEngineTitle(r: Rec): void {
    if (r.meta.titleSource !== 'default' && r.meta.titleSource !== 'auto') return
    const ref = r.meta.engineRef
    if (ref === undefined) return
    const found = this.discover().find((x) => x.engineRef === ref && x.title.trim() !== '' && !/^new session$/i.test(x.title.trim()))
    if (found === undefined) return
    r.meta.title = found.title.slice(0, 500)
    r.meta.titleSource = 'engine'
    this.persist()
    void this.link.request('core.session.upsert', { session: r.meta }).catch(() => undefined)
  }

  private onAdapterEvent(r: Rec, d: SessionEventDraft): void {
    // The ENGINE's own conversation name: adopt it for untitled sessions and keep it OUT of the timeline/digest. The hub
    // owns the final decision (`core.session.upsert` only adopts while the title is default/auto).
    if (d.kind === 'session_title') {
      const title = typeof (d as { title?: unknown }).title === 'string' ? (d as { title: string }).title.trim() : ''
      if (d.agentPath.length === 0 && title !== '' && r.meta.titleSource !== 'user') {
        r.meta.title = title.slice(0, 500)
        r.meta.titleSource = 'engine'
        this.persist()
        void this.link.request('core.session.upsert', { session: r.meta }).catch(() => undefined)
      }
      return
    }
    // One durable device turn ordinal is shared by the timeline and digest ledger.
    if (d.agentPath.length === 0 && d.kind === 'turn_ended') d = { ...d, turn: this.digest.turnCount(r.meta.id) }
    if (d.kind === 'turn_ended' || d.kind === 'exited') this.agentActiveUntil = Date.now() + 1000
    if (d.kind === 'user_message' && (d.origin === undefined || d.origin.kind === 'user')) this.lastActivityAt = Date.now()
    this.link.emit(d)
    if (d.kind === 'user_message' && nativeQuestionReply(d.input)) return
    // Read the just-finished turn BEFORE the digest capture clears it (engine-model title fallback).
    if (d.kind === 'turn_ended') this.maybeGenerateTitle(r)
    this.captureDigest(r, d)
    switch (d.kind) {
      case 'user_message': this.setState(r, 'running'); break
      case 'app_request': this.setState(r, 'waiting_user'); break
      case 'turn_ended': {
        this.setState(r, r.session?.pendingRequests() ? 'waiting_user' : 'idle')
        this.syncNativeSession(r)
        void r.queue.flush(r.session!, (atts) => this.attachments.prepare(r.meta.id, atts)).then(() => { r.meta.queued = r.queue.size(); this.pushQueue(r); if (r.session?.state() === 'running') this.setState(r, 'running') })
        break
      }
      case 'exited': this.setState(r, 'idle'); break
      default: break
    }
    this.maybePresence()
  }

  /** Digest capture runs on the DEVICE for every turn (also while the hub is away); entries land in the on-disk ledger. */
  private captureDigest(r: Rec, d: SessionEventDraft): void {
    const e = d as unknown as { kind: string; input?: unknown; text?: unknown; agentPath?: unknown[]; outcome?: { kind?: string }; origin?: { kind?: string; source?: string } }
    const top = !Array.isArray(e.agentPath) || e.agentPath.length === 0
    if (!top) return
    switch (e.kind) {
      case 'user_message':
        r.capture ??= { query: typeof e.input === 'string' ? e.input : '', origin: e.origin?.kind === 'user' ? 'you' : e.origin?.source ?? e.origin?.kind, startedAt: Date.now(), reply: '', afterTool: false }
        break
      case 'tool_call_started': if (top && r.capture) r.capture.afterTool = true; break
      case 'text_delta':
        if (top && typeof e.text === 'string') {
          r.capture ??= { query: '', origin: undefined, startedAt: Date.now(), reply: '', afterTool: false }
          if (r.capture.afterTool) { r.capture.reply = ''; r.capture.afterTool = false }
          r.capture.reply += e.text
        }
        break
      case 'turn_ended':
      case 'exited': {
        const c = r.capture
        if (e.kind === 'exited' && c === undefined) break
        r.capture = undefined
        const k = e.outcome?.kind
        this.digest.record({
          sessionId: r.meta.id, query: c?.query ?? '', reply: c?.reply ?? '', queryOrigin: c?.origin, startedAt: c?.startedAt,
          outcome: e.kind === 'exited' ? 'interrupted' : k === 'aborted' ? 'stopped' : k === 'failed' ? 'failed' : 'done',
        })
        break
      }
      default: break
    }
  }

  /** Monotonic epoch for queue revisions: a restarted device must be able to publish its (now empty) queue over a
   * revision persisted on the hub. Without this, the hub keeps a stale queued item forever after a device restart. */
  private readonly queueEpoch = Date.now()
  private readonly queueFlushTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** A queued input can arrive after the turn_ended flush already ran (or while the engine is between turns). Keep a
   * single short retry until the session is idle, instead of leaving it queued forever after a restart/race. */
  private scheduleQueueFlush(r: Rec): void {
    if (r.queue.size() === 0 || this.queueFlushTimers.has(r.meta.id)) return
    const timer = setTimeout(() => {
      this.queueFlushTimers.delete(r.meta.id)
      const s = r.session
      if (!s || r.queue.size() === 0) return
      if (s.state() !== 'idle') { this.scheduleQueueFlush(r); return }
      void r.queue.flush(s, (atts) => this.attachments.prepare(r.meta.id, atts)).then(() => {
        this.pushQueue(r)
        if (r.queue.size() > 0) this.scheduleQueueFlush(r)
      }).catch(() => this.scheduleQueueFlush(r))
    }, 120)
    timer.unref?.()
    this.queueFlushTimers.set(r.meta.id, timer)
  }

  private queueSnapshot(r: Rec): SessionQueueState {
    return {
      sessionId: r.meta.id,
      revision: this.queueEpoch + r.queue.rev(),
      items: r.queue.all().slice(0, QUEUE_LIMIT).map((q, position) => ({
        inputId: q.inputId,
        ...(q.clientMessageId ? { clientMessageId: q.clientMessageId } : {}),
        status: 'queued',
        position,
        when: q.when,
        ...(q.origin ? { origin: q.origin } : {}),
        preview: (q.text.trim() !== '' ? q.text : (q.attachments?.map((a) => `[${a.name}]`).join(' ') ?? '')).slice(0, 200),
        enqueuedAt: q.enqueuedAt,
      })),
    }
  }

  private pushQueue(r: Rec): void {
    r.meta.queued = r.queue.size()
    this.link.notify('core.queue.update', this.queueSnapshot(r))
  }

  // ── handlers ────────────────────────────────────────────────────────────────────────────────────────────────────
  private registerHandlers(): void {
    const L = this.link
    L.handle('node.ping', () => ({ serverTime: Date.now() }) as never)
    L.handle('node.terminal.open', (async (p: ParamsOf<'node.terminal.open'>) => {
      const r = this.rec(p.sessionId)
      if (r.meta.state === 'archived') throw new ProtocolError('E_FORBIDDEN', 'the session is archived')
      const cwd = await this.validateCwd(r.meta.cwd ?? this.o.locations.workspace.path)
      return this.terminals.open({ ...p, cwd })
    }) as never)
    L.handle('node.terminal.read', ((p: ParamsOf<'node.terminal.read'>) => this.terminals.read(p)) as never)
    L.handle('node.terminal.input', ((p: ParamsOf<'node.terminal.input'>) => this.terminals.input(p)) as never)
    L.handle('node.terminal.resize', ((p: ParamsOf<'node.terminal.resize'>) => this.terminals.resize(p)) as never)
    L.handle('node.terminal.close', ((p: ParamsOf<'node.terminal.close'>) => this.terminals.close(p)) as never)
    L.handle('node.workspace.list', (() => ({ ...this.workspaceDefaults(), home: this.o.remoteFs ? this.o.homeDir : this.deviceHome() })) as never)
    /**
     * Read-only directory browser over the DEVICE's own filesystem (the device is the authority; the hub never reads
     * local paths). Nothing here has a side effect: it lists, it never creates, adopts or remembers anything.
     */
    L.handle('node.workspace.browse', (async (p: ParamsOf<'node.workspace.browse'>) => {
      if (this.o.remoteFs) return this.o.remoteFs.browse(p.path ?? this.o.locations.workspace.path, p.showHidden === true)
      const target = this.browseDir(p.path ?? this.o.locations.workspace.path)
      const parent = this.workspaceParent(target)
      return {
        path: target,
        home: this.deviceHome(),
        ...(parent !== undefined ? { parent } : {}),
        crumbs: this.workspaceCrumbs(target),
        entries: this.listWorkspaceDirs(target, p.showHidden === true),
      }
    }) as never)
    L.handle('node.agent.catalog', ((p: ParamsOf<'node.agent.catalog'>) => this.agentCatalog(p.agentId)) as never)
    /**
     * Create one Bot on the device's runtime (`node.bot.create`). The HOST owns the runtime object (so the Bot survives
     * a restart in the runtime's own state); the NODE owns the declaration: the new agent joins the registry, the hello
     * is refreshed and pushed, and the result is the AgentDecl from that fresh hello. Every other route resolves agents
     * by id, so `node.agent.catalog` and `node.session.open/configure` work for the new Bot with no extra wiring.
     */
    L.handle('node.bot.create', (async (p: ParamsOf<'node.bot.create'>) => {
      const host = this.o.botHost
      if (host === undefined) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'this device cannot create bots')
      const created = await host.create({
        name: p.name,
        ...(p.role !== undefined ? { role: p.role } : {}),
        ...(p.instructions !== undefined ? { instructions: p.instructions } : {}),
        ...(p.model !== undefined ? { model: p.model } : {}),
        ...(p.effort !== undefined ? { effort: p.effort } : {}),
        ...(p.color !== undefined ? { color: p.color } : {}),
      })
      // The runtime mints the id: a create that lands on a live id must not shadow the existing agent entry.
      if (this.o.agents.some((a) => a.id === created.agent.id)) throw new ProtocolError('E_CONFLICT', 'an agent with this id already exists', { agentId: created.agent.id } as never)
      this.o.agents.push({
        id: created.agent.id, adapter: created.agent.adapter, name: created.agent.name, kind: created.agent.kind,
        ...(created.agent.model !== undefined ? { model: created.agent.model } : {}),
      })
      await this.refreshAgents()
      const decl = this.agentDecls.find((a) => a.id === created.agent.id)
      if (decl === undefined) throw new ProtocolError('E_INTERNAL', 'the created bot is missing from the device declaration', { agentId: created.agent.id } as never)
      // The hub only opens sessions for declared agents, so publish the refreshed hello BEFORE answering: a hub that
      // received this result can immediately call `node.session.open` for the new id (revision-ordered node.update).
      if (this.link.state() === 'online') await this.link.request('core.node.update', { node: this.buildHello() }).catch(() => undefined)
      return { agent: decl }
    }) as never)
    /**
     * Delete one Bot on the device's runtime (`node.bot.delete`). The device drops the `server-bot` agent from its own
     * registry, republishes the hello, then answers: a successful reply is the hub's proof that the id is gone. The
     * runtime owns the object (and refuses to remove a Main Bot); this handler never invents an id.
     */
    L.handle('node.bot.delete', (async (p: ParamsOf<'node.bot.delete'>) => {
      const host = this.o.botHost
      if (host?.delete === undefined) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'this device cannot delete bots')
      const agent = this.o.agents.find((a) => a.id === p.agentId && a.kind === 'server-bot')
      if (agent === undefined) throw new ProtocolError('E_NOT_FOUND', 'unknown bot', { agentId: p.agentId } as never)
      const result = await host.delete({ agentId: p.agentId })
      if (result.deleted !== true) throw new ProtocolError('E_INTERNAL', 'the runtime did not delete the bot', { agentId: p.agentId } as never)
      const index = this.o.agents.indexOf(agent)
      if (index >= 0) this.o.agents.splice(index, 1)
      await this.refreshAgents()
      // Publish the removal before answering: a hub that receives this reply may immediately re-list agents.
      if (this.link.state() === 'online') await this.link.request('core.node.update', { node: this.buildHello() }).catch(() => undefined)
      return { deleted: true }
    }) as never)
    L.handle('node.session.configure', (async (p: ParamsOf<'node.session.configure'>) => {
      const r = this.rec(p.sessionId)
      // Title sync is non-disruptive and allowed even while a turn runs.
      if (p.title !== undefined && p.title.trim() !== '') {
        r.meta.title = p.title.trim().slice(0, 500)
        r.meta.titleSource = 'user'
        this.persist()
        this.syncNativeSession(r, { titleChanged: true })
      }
      const isSuper = r.agent.kind === 'super'
      // The Super Agent has one permanent conversation: its model/thinking level ARE user-selectable (same provider
      // catalogue as any other agent), but permissions/project are properties of its host, not of the session.
      if (isSuper && (p.permissionMode !== undefined || p.cwd !== undefined || p.noProject !== undefined)) throw new ProtocolError('E_FORBIDDEN', 'Super Agent permissions and directory are configured on its host')
      const oldCwd = r.meta.cwd ?? this.o.locations.workspace.path
      const oldPermission = r.meta.permissionMode ?? (r.meta.writes ? 'write' : 'read')
      const nextCwd = p.cwd === undefined ? oldCwd : p.cwd === null ? await this.validateCwd(this.o.locations.workspace.path) : await this.validateCwd(p.cwd)
      const nextPermission = p.permissionMode ?? oldPermission
      const nextModel = p.model === undefined ? r.meta.model : p.model === null ? undefined : p.model
      const nextEffort = p.effort === undefined ? r.meta.effort : p.effort === null ? undefined : p.effort
      const nextNoProject = p.noProject ?? r.meta.noProject
      const changed = nextCwd !== oldCwd || nextPermission !== oldPermission || nextModel !== r.meta.model || nextEffort !== r.meta.effort || nextNoProject !== r.meta.noProject
      if (!changed) return { session: r.meta, ...(r.meta.engineRef ? { engineRef: r.meta.engineRef } : {}) }
      // Model / effort / cwd are LAUNCH options for every engine we drive, so a change reopens the engine session at a turn
      // boundary (OAR semantics). A running turn keeps what it started with: report a clear conflict instead of pretending
      // the switch already took effect.
      if (r.meta.state !== 'idle' || (r.session?.pendingRequests() ?? 0) > 0) throw new ProtocolError('E_CONFLICT', 'finish the active turn before changing model, effort, permissions or directory', { field: nextModel !== r.meta.model ? 'model' : nextEffort !== r.meta.effort ? 'effort' : nextCwd !== oldCwd ? 'cwd' : 'permissionMode' } as never)
      const onlyModelEffort = nextCwd === oldCwd && nextPermission === oldPermission && nextNoProject === r.meta.noProject
      // A host that owns the model as a setting (DSH/DS-Bot) switches in place: same conversation, next part on the new model.
      if (onlyModelEffort && typeof r.agent.adapter.configure === 'function') {
        const oldModel = r.meta.model, oldEffort = r.meta.effort
        await r.agent.adapter.configure({ sessionId: r.meta.id, ...(nextModel !== undefined ? { model: nextModel } : { model: null }), ...(nextEffort !== undefined ? { effort: nextEffort } : { effort: null }) })
        const nextMeta: SessionMeta = { ...r.meta }
        delete nextMeta.model; delete nextMeta.effort
        if (nextModel !== undefined) nextMeta.model = nextModel
        if (nextEffort !== undefined) nextMeta.effort = nextEffort
        r.meta = nextMeta
        this.applied.set(r.meta.agentId, { ...(nextModel !== undefined ? { model: nextModel } : {}), ...(nextEffort !== undefined ? { effort: nextEffort } : {}) })
        this.catalogCache.delete(r.meta.agentId)
        this.persist()
        void oldModel; void oldEffort
        return { session: r.meta, ...(r.meta.engineRef ? { engineRef: r.meta.engineRef } : {}) }
      }
      const old = { ...r.meta }
      const writes = nextPermission !== 'read'
      this.leases.releaseBySession(r.meta.id)
      if (writes) this.leases.acquire(nextCwd, r.meta.id)
      try {
        r.off?.(); await r.session?.close(); r.session = undefined
        // Clearing a model/effort REMOVES the key: a frame carries JSON, and an explicit `undefined` is not JSON.
        const nextMeta: SessionMeta = { ...r.meta, permissionMode: nextPermission, writes, cwd: nextCwd, noProject: nextNoProject }
        delete nextMeta.model
        delete nextMeta.effort
        if (nextModel !== undefined) nextMeta.model = nextModel
        if (nextEffort !== undefined) nextMeta.effort = nextEffort
        r.meta = nextMeta
        await this.ensureOpen(r)
      } catch (e) {
        r.meta = old
        this.leases.releaseBySession(r.meta.id)
        if (old.writes) this.leases.acquire(oldCwd, r.meta.id)
        throw e
      }
      if (!writes) this.leases.releaseBySession(r.meta.id)
      this.applied.set(r.meta.agentId, { ...(nextModel !== undefined ? { model: nextModel } : {}), ...(nextEffort !== undefined ? { effort: nextEffort } : {}) })
      this.catalogCache.delete(r.meta.agentId)
      if (p.permissionMode !== undefined || nextCwd !== oldCwd) this.rememberWorkspace(nextCwd, nextPermission)
      this.persist()
      return { session: r.meta, ...(r.meta.engineRef ? { engineRef: r.meta.engineRef } : {}) }
    }) as never)
    L.handle('node.workspace.create', (async (p: ParamsOf<'node.workspace.create'>) => {
      if (p.name === '.' || p.name === '..' || /[\/\\\0]/.test(p.name)) throw new ProtocolError('E_VALIDATION', 'invalid project name')
      if (this.o.remoteFs) {
        const res = await this.o.remoteFs.create(p.name, p.parent)
        this.rememberWorkspace(res.cwd, this.workspace.permissionMode)
        return res
      }
      // `parent` = the folder the browser is showing: create exactly one level below it, nothing deeper.
      if (p.parent !== undefined) {
        const parent = this.browseDir(p.parent)
        const cwd = real(join(parent, p.name))
        if (!within(cwd, parent)) throw new ProtocolError('E_FORBIDDEN', 'the folder must be inside its parent directory')
        if (existsSync(cwd)) {
          if (!statSync(cwd).isDirectory()) throw new ProtocolError('E_VALIDATION', 'a file with that name already exists')
        } else mkdirSync(cwd, { mode: 0o700 })
        this.rememberWorkspace(cwd, this.workspace.permissionMode)
        return { cwd }
      }
      const root = this.sessionCwd(this.o.locations.workspace.path)
      const cwd = real(join(root, 'projects', p.name))
      if (!within(cwd, root)) throw new ProtocolError('E_FORBIDDEN', 'project must be inside the device workspace')
      mkdirSync(cwd, { recursive: true, mode: 0o700 })
      this.rememberWorkspace(this.sessionCwd(cwd), this.workspace.permissionMode)
      return { cwd }
    }) as never)
    L.handle('node.session.list', ((p: ParamsOf<'node.session.list'>) => {
      const own = [...this.recs.values()].filter((r) => r.meta.agentId === p.agentId && r.meta.state !== 'archived' && (p.cwd === undefined || r.meta.cwd === p.cwd)).map((r) => r.meta)
      const found = this.discoveredMetas().filter((m) => m.agentId === p.agentId && (p.cwd === undefined || m.cwd === p.cwd) && !own.some((o) => o.engineRef === m.engineRef))
      return { sessions: [...own, ...found].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)).slice(0, p.limit) }
    }) as never)
    L.handle('node.session.discover', (async (p: ParamsOf<'node.session.discover'>) => this.discoverExternalSessions(p)) as never)
    L.handle('node.session.import_history', (async (p: ParamsOf<'node.session.import_history'>) => this.importSessionHistory(p)) as never)
    L.handle('node.session.open', (async (p: ParamsOf<'node.session.open'>) => {
      const agent = this.agent(p.agentId)
      // A worker conversation is an EXTRA conversation, so only a Bot (`server-bot`) may own one; the hub enforces the
      // same rule, but the device refuses a bypass instead of silently opening a second Chief/CLI session.
      if (p.worker === true && agent.kind !== 'server-bot') throw new ProtocolError('E_VALIDATION', 'worker sessions are only available to a server-bot agent', { agentId: p.agentId, kind: agent.kind } as never)
      if (p.mode !== 'new' && p.engineRef === undefined && p.sessionId === undefined) throw new ProtocolError('E_NO_ENGINE_REF', 'resume/attach needs engineRef or sessionId')
      const existing = p.sessionId !== undefined ? this.recs.get(p.sessionId) : undefined
      const id = p.sessionId ?? `s_${randomUUID()}`
      if (agent.kind === 'super' && [...this.recs.values()].some(r => r.agent.id === agent.id && r.meta.id !== id && r.meta.state !== 'archived')) throw new ProtocolError('E_CONFLICT', 'Super Agent has one permanent conversation')
      const cwd = await this.validateCwd(p.cwd ?? existing?.meta.cwd ?? this.o.locations.workspace.path)
      const permissionMode = p.permissionMode ?? (p.writes ? 'write' : 'read')
      if ((permissionMode !== 'read') !== p.writes) throw new ProtocolError('E_VALIDATION', 'permissionMode and writes must agree')
      if (p.mode === 'resume' || p.mode === 'attach') {
        const owner = p.engineRef !== undefined ? this.lineage.sessionFor(p.engineRef) : undefined
        if (owner !== undefined && owner !== id && [...this.recs.values()].some((r) => r.meta.id === owner && r.session?.state() !== 'closed' && r.session !== undefined)) throw new ProtocolError('E_SESSION_BOUND_ELSEWHERE', 'engine session already controlled by another session', { sessionId: owner } as never)
      }
      if (p.writes) this.leases.acquire(cwd, id) // per-session access; other agents keep their grants
      const meta: SessionMeta = existing?.meta ?? {
        id, agentId: p.agentId, deviceId: this.localId,
        // The hub owns the visible title. A device never invents "New session"; it says "untitled" with titleSource default
        // and adopts the engine's own title later when the hub has not named it.
        title: p.title ?? '', titleSource: p.title !== undefined && p.title !== '' ? 'user' : 'default',
        cwd, ...(p.engineRef ? { engineRef: p.engineRef } : {}), state: 'idle', startedBy: p.startedBy ?? 'you', writes: p.writes,
        ...(p.taskId ? { taskId: p.taskId } : {}), ...(p.model !== undefined ? { model: p.model } : {}), ...(p.effort !== undefined ? { effort: p.effort } : {}),
        ...(p.worker === true ? { worker: true } : {}),
        createdAt: Date.now(), lastAt: Date.now(),
      }
      if (p.title !== undefined) { meta.title = p.title; meta.titleSource = p.title === '' ? 'default' : 'user' }
      if (p.model !== undefined) meta.model = p.model
      if (p.effort !== undefined) meta.effort = p.effort
      if (p.worker === true) meta.worker = true
      meta.writes = p.writes
      meta.permissionMode = permissionMode
      meta.noProject = p.noProject ?? existing?.meta.noProject ?? false
      // Resuming a CLI session the device discovered: reuse the engine's real name instead of a placeholder.
      const known = existing === undefined && p.engineRef !== undefined ? this.discover().find((x) => x.engineRef === p.engineRef) : undefined
      if (known !== undefined && (meta.titleSource === 'default' || meta.titleSource === 'auto') && known.title.trim() !== '') { meta.title = known.title.slice(0, 500); meta.titleSource = 'engine' }
      const r = existing ?? this.newRec(meta, agent)
      this.recs.set(id, r)
      // An explicit model/effort on open is applied like every other launch option: an already-open engine session is
      // reopened at this boundary instead of silently keeping the old model.
      if (existing !== undefined && r.session !== undefined && (p.model !== undefined || p.effort !== undefined) && (p.model !== existing.meta.model || p.effort !== existing.meta.effort)) {
        r.off?.(); await r.session.close(); r.session = undefined
      }
      try { await this.ensureOpen(r); this.adoptEngineTitle(r) } catch (e) { if (p.writes) this.leases.releaseBySession(id); if (existing === undefined) this.recs.delete(id); throw new ProtocolError('E_AGENT_UNAVAILABLE', e instanceof Error ? e.message : 'open failed') }
      if (p.model !== undefined || p.effort !== undefined) { this.applied.set(p.agentId, { ...(p.model !== undefined ? { model: p.model } : {}), ...(p.effort !== undefined ? { effort: p.effort } : {}) }); this.catalogCache.delete(p.agentId) }
      this.persist()
      // A programmatic read-only session must not overwrite the user's saved
      // permission preference. Explicit changes use node.session.configure.
      this.rememberWorkspace(cwd, this.workspace.permissionMode)
      return { session: r.meta, ...(r.meta.engineRef ? { engineRef: r.meta.engineRef } : {}) }
    }) as never)
    L.handle('node.session.send', (async (p: ParamsOf<'node.session.send'>) => {
      const r = this.rec(p.sessionId)
      try {
        const s = await this.ensureOpen(r)
        const d = await r.queue.deliver(
          {
            text: p.text,
            when: p.when,
            inputId: p.inputId,
            ...(p.attachments?.length ? { attachments: p.attachments } : {}),
            ...(p.clientMessageId ? { clientMessageId: p.clientMessageId } : {}),
            ...(p.origin ? { origin: p.origin } : {}),
          },
          s,
          (atts) => this.attachments.prepare(p.sessionId, atts),
        )
        this.pushQueue(r)
        if (d.landed === 'queue') this.scheduleQueueFlush(r)
        return { sessionId: p.sessionId, inputId: p.inputId, landed: d.landed, queued: d.landed === 'queue', ...(d.code ? { code: d.code } : {}), ...(d.reason ? { reason: d.reason } : {}) }
      } catch (e) {
        // A runtime-side stable code (e.g. E_SESSION_ARCHIVED for a stopped worker session) must reach the hub
        // instead of collapsing to E_INTERNAL; unknown failures stay E_INTERNAL.
        throw this.subagentFailure(e, 'session send failed')
      }
    }) as never)
    L.handle('node.session.withdraw', ((p: ParamsOf<'node.session.withdraw'>) => {
      const r = this.rec(p.sessionId)
      const ok = r.queue.withdraw(p.inputId)
      if (ok) this.pushQueue(r)
      return { withdrawn: ok, ...(ok ? {} : { code: 'not_queued' }), queue: this.queueSnapshot(r) }
    }) as never)
    L.handle('node.session.queue_edit', ((p: ParamsOf<'node.session.queue_edit'>) => {
      const r = this.rec(p.sessionId)
      const ok = r.queue.update(p.inputId, p.text)
      if (ok) this.pushQueue(r)
      return { updated: ok, ...(ok ? {} : { code: 'not_queued' }), queue: this.queueSnapshot(r) }
    }) as never)
    L.handle('node.session.queue_steer', (async (p: ParamsOf<'node.session.queue_steer'>) => {
      const r = this.rec(p.sessionId)
      const initial = r.queue.get(p.inputId)
      if (initial === undefined) return { steered: false, code: 'not_queued', queue: this.queueSnapshot(r) }
      try {
        const s = await this.ensureOpen(r)
        const entry = r.queue.get(p.inputId)
        if (entry === undefined) return { steered: false, code: 'not_queued', queue: this.queueSnapshot(r) }
        if (s.state() === 'idle') {
          const local = entry.attachments?.length ? await this.attachments.prepare(p.sessionId, entry.attachments) : undefined
          r.queue.withdraw(entry.inputId)
          try {
            await s.prompt(entry.inputId, entry.text, entry.origin, local)
          } catch (err) {
            r.queue.enqueue({ inputId: entry.inputId, text: entry.text, when: entry.when, ...(entry.attachments?.length ? { attachments: entry.attachments } : {}), ...(entry.clientMessageId ? { clientMessageId: entry.clientMessageId } : {}), ...(entry.origin ? { origin: entry.origin } : {}) })
            this.pushQueue(r)
            throw err
          }
          this.pushQueue(r)
          return { steered: true, landed: 'prompt', queue: this.queueSnapshot(r) }
        }
        if (s.canSteer() && s.steer !== undefined) {
          const local = entry.attachments?.length ? await this.attachments.prepare(p.sessionId, entry.attachments) : undefined
          const ok = await s.steer(entry.inputId, entry.text, entry.origin, local)
          if (ok) {
            r.queue.withdraw(entry.inputId)
            this.pushQueue(r)
            return { steered: true, landed: 'steer', queue: this.queueSnapshot(r) }
          }
          return { steered: false, code: 'steer_rejected', queue: this.queueSnapshot(r) }
        }
        return { steered: false, code: 'unsupported', queue: this.queueSnapshot(r) }
      } catch (e) {
        throw this.subagentFailure(e, 'queue steer failed')
      }
    }) as never)
    L.handle('node.session.answer', (async (p: ParamsOf<'node.session.answer'>) => {
      const r = this.rec(p.sessionId)
      const denied = p.decision === 'deny' || p.optionId === 'deny'
      const native = !!p.message && denied && (r.session?.takesAnswerMessage?.(p.requestId, denied) ?? false)
      const ok = (await r.session?.answer(p.requestId, { decision: p.decision, optionId: p.optionId, answers: p.answers, ...(native ? { message: p.message } : {}) })) ?? false
      if (ok) {
        this.nodeEvent(r, { kind: 'app_resolved', requestId: p.requestId, by: p.by, ...(p.decision ? { decision: p.decision } : {}), ...(p.optionId ? { optionId: p.optionId } : {}), ...(p.answers ? { answers: p.answers } : {}), ...(native ? { message: p.message } : {}) })
        if (r.session!.pendingRequests() === 0) this.setState(r, r.session!.state() === 'running' ? 'running' : 'idle')
      }
      return { accepted: ok, ...(p.message ? { messageDelivered: ok && native } : {}) }
    }) as never)
    L.handle('node.session.stop', (async (p: ParamsOf<'node.session.stop'>) => {
      const r = this.rec(p.sessionId)
      const dropped = p.dropQueue ? r.queue.size() : 0
      if (p.dropQueue) for (const q of [...r.queue.all()]) r.queue.withdraw(q.inputId)
      await r.session?.cancel()
      this.pushQueue(r)
      return { stopped: r.session !== undefined, droppedInputs: dropped }
    }) as never)
    L.handle('node.session.archive', (async (p: ParamsOf<'node.session.archive'>) => {
      const r = this.rec(p.sessionId)
      if (r.agent.kind === 'super') throw new ProtocolError('E_FORBIDDEN', 'Super Agent has one permanent conversation')
      await this.terminals.closeSession(p.sessionId)
      r.off?.(); await r.session?.close(); r.session = undefined
      this.leases.releaseBySession(r.meta.id)
      r.meta.writes = false
      this.setState(r, 'archived')
      this.persist()
      return { archived: true }
    }) as never)
    L.handle('node.session.ask', ((p: ParamsOf<'node.session.ask'>) => this.ask(p)) as never)
    L.handle('node.session.transcript', ((p: ParamsOf<'node.session.transcript'>) => this.transcript(p)) as never)
    L.handle('node.session.digest_pull', ((p: ParamsOf<'node.session.digest_pull'>) => this.digestPull(p)) as never)
    // ── subagents (right-hand inspector panel, 2026-11-22 contract §1) ─────────────────────────────────────────
    /**
     * Read-only child-session catalog. An engine without the optional `listSubagents` capability answers
     * `supported:false` (the UI degrades to an event-derived list). A session that cannot even be opened is reported as
     * E_SUBAGENT_UNAVAILABLE so the hub can apply the same graceful downgrade instead of a 500.
     */
    /** Native session fork: the runtime copies its own conversation into a new engine session; the hub opens a new row. */
    L.handle('node.session.fork', (async (p: ParamsOf<'node.session.fork'>) => {
      const r = this.rec(p.sessionId)
      const s = await this.ensureOpen(r)
      if (typeof s.fork !== 'function') throw new ProtocolError('E_FORK_UNSUPPORTED', 'this runtime cannot fork', { hint: 'use ask/snapshot' } as never)
      try {
        const out = await s.fork(p.boundary)
        if (typeof out.forkRef !== 'string' || out.forkRef === '') throw new ProtocolError('E_INTERNAL', 'the runtime returned no fork reference')
        return { forkRef: out.forkRef }
      } catch (e) { throw this.subagentFailure(e, 'fork failed') }
    }) as never)
    // ── read-only file access for the inspector panel (device scopes apply inside the fs tools) ─────────────────
    /** Read one file the panel wants to show (an agent-presented file or a file the owner opened). */
    L.handle('node.file.read', (async (p: ParamsOf<'node.file.read'>) => {
      const t = this.tools.get('fs.read')
      if (t === undefined) throw new ProtocolError('E_AGENT_UNAVAILABLE', 'this device has no file reader')
      try {
        const out = await t.run({ path: p.path, ...(p.maxBytes !== undefined ? { maxBytes: p.maxBytes } : {}) }) as { path: string; text: string; bytes: number; truncated: boolean }
        return { path: out.path, text: out.text, bytes: out.bytes, truncated: out.truncated }
      } catch (e) { throw this.subagentFailure(e, 'file read failed') }
    }) as never)
    /** List one directory the owner is browsing in the inspector. */
    L.handle('node.file.list', (async (p: ParamsOf<'node.file.list'>) => {
      const t = this.tools.get('fs.list')
      if (t === undefined) throw new ProtocolError('E_AGENT_UNAVAILABLE', 'this device has no file lister')
      try {
        const out = await t.run({ path: p.path }) as { path: string; entries: { name: string; kind: 'file' | 'dir' | 'symlink' | 'other' }[]; truncated: boolean }
        return { path: out.path, entries: out.entries, truncated: out.truncated }
      } catch (e) { throw this.subagentFailure(e, 'file list failed') }
    }) as never)
    L.handle('node.subagent.list', (async (p: ParamsOf<'node.subagent.list'>) => {
      const r = this.rec(p.sessionId)
      let s: AdapterSession
      try { s = await this.ensureOpen(r) } catch (e) { throw new ProtocolError('E_SUBAGENT_UNAVAILABLE', e instanceof Error ? e.message : 'session open failed', { sessionId: p.sessionId } as never) }
      if (typeof s.listSubagents !== 'function') return { supported: false, subagents: [] }
      try {
        const out = await s.listSubagents()
        return { supported: out.supported !== false, subagents: Array.isArray(out.subagents) ? out.subagents : [] }
      } catch (e) { throw this.subagentFailure(e, 'subagent list failed') }
    }) as never)
    /** Continue one `continuable` child. The host's own code is preserved (E_SUBAGENT_NOT_RESUMABLE / E_SUBAGENT_UNAVAILABLE); anything else is an internal fault. */
    L.handle('node.subagent.prompt', (async (p: ParamsOf<'node.subagent.prompt'>) => {
      const r = this.rec(p.sessionId)
      const s = await this.ensureOpen(r)
      if (typeof s.promptSubagent !== 'function') throw new ProtocolError('E_SUBAGENT_UNAVAILABLE', 'this engine cannot continue subagents')
      try {
        const out = await s.promptSubagent({ childId: p.childId, text: p.text, delivery: p.delivery, ...(p.requestId !== undefined ? { requestId: p.requestId } : {}) })
        return out.messageId !== undefined ? { messageId: out.messageId } : {}
      } catch (e) { throw this.subagentFailure(e, 'subagent prompt failed') }
    }) as never)
    L.handle('node.lease.acquire', (async (p: ParamsOf<'node.lease.acquire'>) => ({ lease: this.leases.acquire(await this.validateCwd(p.cwd), p.sessionId, p.ttlMs) })) as never)
    L.handle('node.lease.release', ((p: ParamsOf<'node.lease.release'>) => ({ released: this.leases.release({ ...(p.leaseId ? { leaseId: p.leaseId } : {}), ...(p.sessionId ? { sessionId: p.sessionId } : {}), reason: p.reason }) })) as never)
    L.handle('node.tool.call', (async (p: ParamsOf<'node.tool.call'>) => {
      const t = this.tools.get(p.tool)
      // A tool the node did not declare in node.hello is refused with its own registry-backed code (open wire code:
      // protocol's ErrorObject allows E_* codes this older package does not list yet).
      if (t === undefined) throw new ProtocolError('E_TOOL_NOT_DECLARED' as never, 'tool is not declared by this device', { tool: p.tool } as never)
      return { result: (await t.run(p.args)) ?? null }
    }) as never)
    L.handle('node.source.probe', (async (p: ParamsOf<'node.source.probe'>) => this.localSources.probe(p)) as never)
    L.handle('node.source.sync', (async (p: ParamsOf<'node.source.sync'>) => this.localSources.sync(p)) as never)
    L.handle('node.source.watch', (async (p: ParamsOf<'node.source.watch'>) => ({ watching: this.localSources.setWatches(p.sources) })) as never)
    L.onNotification('node.session.title_sync', (raw) => {
      const p = raw as { sessionId?: unknown; title?: unknown }
      if (typeof p?.sessionId !== 'string' || typeof p?.title !== 'string') return
      const title = p.title.trim()
      if (!title) return
      const r = this.recs.get(p.sessionId)
      if (!r || r.meta.state === 'archived') return
      r.meta.title = title.slice(0, 500)
      r.meta.titleSource = 'user'
      this.persist()
      this.syncNativeSession(r, { titleChanged: true })
    })
  }

  // ── transcript / digest / ask (read-only paths: they never touch a session's queue, lease, adapter session or event stream) ──
  private resolveTarget(id: string): { meta: SessionMeta; agent: AgentEntry; rec: Rec | undefined; recent: Array<{ role: 'user' | 'agent'; text: string; at?: number | undefined }> } {
    const r = this.recs.get(id)
    if (r !== undefined) return { meta: r.meta, agent: r.agent, rec: r, recent: [] }
    const found = this.discover().find((s) => this.metaOfDiscovered(s).id === id)
    if (found === undefined) throw new ProtocolError('E_SESSION_NOT_FOUND', 'unknown session', { sessionId: id } as never)
    const meta = this.metaOfDiscovered(found)
    return { meta, agent: this.agent(meta.agentId), rec: undefined, recent: found.recent }
  }

  /** Bounded final-text view: per turn the query and the final reply (tools are never stored, so `includeTools` is accepted and ignored). */
  transcript(p: ParamsOf<'node.session.transcript'>): ResultOf<'node.session.transcript'> {
    const t = this.resolveTarget(p.sessionId)
    let events: Array<{ role: 'user' | 'agent'; text: string; turn?: number; seq?: number; at?: number; outcome?: string }> = []
    for (const e of this.digest.forSession(p.sessionId)) {
      if ((p.fromSeq !== undefined && e.seq < p.fromSeq) || (p.toSeq !== undefined && e.seq > p.toSeq)) continue
      const at = e.endedAt
      if ((e.queryText ?? '') !== '') events.push({ role: 'user', text: e.queryText ?? '', turn: e.turn, seq: e.seq, ...(e.startedAt !== undefined ? { at: e.startedAt } : {}) })
      events.push({ role: 'agent', text: e.replyText, turn: e.turn, seq: e.seq, ...(at !== undefined ? { at } : {}), outcome: e.outcome })
    }
    if (events.length === 0 && p.fromSeq === undefined && p.toSeq === undefined) events = t.recent.map((m) => ({ role: m.role, text: m.text, ...(m.at !== undefined ? { at: m.at } : {}) })) // discovered CLI session: head/tail window of its own transcript file
    let truncated = false
    if (p.tail !== undefined && events.length > p.tail) { events = events.slice(-p.tail); truncated = true }
    const kept: typeof events = []
    let budget = p.maxChars
    for (let i = events.length - 1; i >= 0; i--) { // newest first: the freshest text survives the budget
      const e = events[i]!
      if (budget <= 0) { truncated = true; break }
      const text = e.text.length > budget ? `${e.text.slice(0, Math.max(0, budget - 1))}…` : e.text
      if (text !== e.text) truncated = true
      kept.unshift({ ...e, text })
      budget -= text.length
    }
    return { events: kept.slice(-LIMITS.maxPageEvents) as never, truncated }
  }

  digestPull(p: ParamsOf<'node.session.digest_pull'>): ResultOf<'node.session.digest_pull'> {
    return this.digest.pull(p.sinceSeq, { sessionId: p.sessionId, limit: p.limit }) as never
  }

  private snapshotText(sessionId: string, recent: Array<{ role: 'user' | 'agent'; text: string }>): { text: string; turn: number; asOf: number } {
    const entries = this.digest.forSession(sessionId).slice(-8)
    let text = entries.map((e) => `[turn ${String(e.turn)}] user: ${e.queryText ?? ''}\n[turn ${String(e.turn)}] assistant (${e.outcome}): ${e.replyText.slice(0, 1_500)}`).join('\n')
    if (entries.length === 0) text = recent.map((m) => `${m.role === 'user' ? 'user' : 'assistant'}: ${m.text.slice(0, 1_500)}`).join('\n')
    const last = entries[entries.length - 1]
    return { text: text.slice(-12_000), turn: last?.turn ?? 0, asOf: last?.endedAt ?? Date.now() }
  }

  /**
   * Ask without disturbing (acp-fork-ask.md §5 ladder, device half). `fork` = ephemeral engine fork; `snapshot` = fresh no-tools
   * thread primed with the device-captured final texts. Anything the adapter cannot serve is `E_FORK_UNSUPPORTED` with
   * `details.hint` naming what is left (`digest` is always served by the hub). Never downgrades silently.
   */
  async ask(p: ParamsOf<'node.session.ask'>): Promise<ResultOf<'node.session.ask'>> {
    const t = this.resolveTarget(p.sessionId)
    const adapter = t.agent.adapter
    const can = { fork: adapter.askSide !== undefined && adapter.capabilities().fork === 'native' && adapter.capabilities().ask.includes('fork'), snapshot: adapter.askSide !== undefined && adapter.capabilities().ask.includes('snapshot') }
    const hint = [...(can.snapshot ? ['snapshot'] : []), 'digest']
    if (p.mode === 'digest' || p.mode === 'readonly_resume' || (p.mode === 'fork' && !can.fork) || (p.mode === 'snapshot' && !can.snapshot)) {
      throw new ProtocolError('E_FORK_UNSUPPORTED', `${adapter.kind} cannot serve ask mode '${p.mode}' on this device`, { hint, requested: p.mode } as never)
    }
    if (p.allowTools) throw new ProtocolError('E_VALIDATION', 'side questions never get tools', { field: 'allowTools' } as never)
    const cwd = t.meta.cwd ?? this.o.locations.workspace.path
    const snap = this.snapshotText(p.sessionId, t.recent)
    if (p.mode === 'fork' && t.meta.engineRef === undefined) throw new ProtocolError('E_NO_ENGINE_REF', 'session has no engine session to fork')
    // fork boundary: the last COMPLETED turn the adapter session knows; a running turn is never part of the fork
    const lastTurnId = t.rec?.session?.lastTurnId?.()
    const asOf = snap.asOf
    try {
      const r = await adapter.askSide!({ mode: p.mode as 'fork' | 'snapshot', cwd, engineRef: t.meta.engineRef, lastTurnId, question: p.question, snapshot: snap.text, timeoutMs: p.timeoutMs, maxReplyChars: p.maxReplyChars })
      return { answer: r.text, modeUsed: p.mode, basedOn: { turn: snap.turn, asOf, includesInflight: p.mode === 'fork' && lastTurnId === undefined && t.rec?.session?.state() === 'running' }, ...(r.forkRef ? { forkRef: r.forkRef } : {}) } as never
    } catch (e) {
      if ((e as { code?: string }).code === 'TIMEOUT') throw new ProtocolError('E_ASK_TIMEOUT', 'the side question timed out; its thread was reclaimed')
      throw new ProtocolError('E_AGENT_UNAVAILABLE', e instanceof Error ? e.message : 'side question failed')
    }
  }

  // ── introspection for tests / desktop ───────────────────────────────────────────────────────────────────────────
  sessionIds(): string[] { return [...this.recs.keys()] }
  sessionMeta(id: string): SessionMeta | undefined { return this.recs.get(id)?.meta }
}
