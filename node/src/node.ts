/**
 * DeviceNode: ties the hub link, agent adapters, discovery, leases and queues together. Own work.
 * It executes ONLY the hub_to_device methods registered below and the tools declared in its own node.hello; nothing the hub
 * sends is ever interpreted as a command line.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  ProtocolError, type NodeHello, type SessionEventDraft, type SessionMeta, type ToolDecl, type AgentDecl, type DeviceInfo,
  type ParamsOf, type ResultOf, QUEUE_LIMIT, LIMITS,
} from '@anywhereai/protocol'
import { HubLink, type LinkState } from './link/client.ts'
import { Outbox } from './link/outbox.ts'
import type { TokenStore } from './link/token-store.ts'
import type { AgentAdapter, AdapterSession } from './adapters/types.ts'
import { DraftEmitter } from './adapters/emitter.ts'
import { LeaseStore } from './leases.ts'
import { SessionQueue } from './queue.ts'
import { LineageTable } from './discovery/lineage.ts'
import { DigestLedger } from './digest.ts'
import { scanClaudeSessions } from './discovery/claude.ts'
import { scanCodexSessions } from './discovery/codex.ts'
import type { DiscoveredSession } from './discovery/types.ts'
import { deniedDirs } from './locations/validate.ts'
import { tildify } from './locations/paths.ts'
import type { ResolvedLocations } from './locations/resolve.ts'
import { readJsonFile, writeFileAtomic } from './fsutil.ts'

export interface DiscoveryRoots { claude?: string; codex?: string }

export interface AgentEntry { id: string; adapter: AgentAdapter; name?: string }

export interface DeviceTool { decl: ToolDecl; run: (args: Record<string, unknown>) => Promise<unknown> }

export interface DeviceNodeOptions {
  hubUrl: string
  /** Where node state lives (outbox, leases, lineage, sessions.json, device.json): `<home>/node`. */
  stateDir: string
  locations: ResolvedLocations
  homeDir: string
  store: TokenStore
  device: Omit<DeviceInfo, 'id'> & { id?: string }
  agents: AgentEntry[]
  /** Explicit transcript roots for CLI-session discovery. Absent = no discovery (the real ~/.claude is never guessed). */
  discovery?: DiscoveryRoots
  discoveryIntervalMs?: number
  tools?: DeviceTool[]
  /** Optional capabilities advertised in node.hello `meta.capabilities`. */
  capabilities?: string[]
  leaseDisconnectMs?: number
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void
  backoff?: { baseMs?: number; capMs?: number }
  random?: () => number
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
}

/** Accumulates one turn for the digest ledger: the query, the FINAL reply (text after the last top-level tool call), timings. */
interface TurnCapture { query: string; origin: string | undefined; startedAt: number; reply: string; afterTool: boolean }

const persistedShape = (r: Rec) => ({ id: r.meta.id, agentId: r.meta.agentId, cwd: r.meta.cwd, engineRef: r.meta.engineRef, title: r.meta.title, writes: r.meta.writes, state: r.meta.state, startedBy: r.meta.startedBy, lastAt: r.meta.lastAt })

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
  private readonly tools: Map<string, DeviceTool>
  private readonly sessionsFile: string

  constructor(o: DeviceNodeOptions) {
    this.o = o
    this.sessionsFile = join(o.stateDir, 'sessions.json')
    const devFile = join(o.stateDir, 'device.json')
    const saved = readJsonFile(devFile) as { id?: string } | undefined
    this.localId = o.device.id ?? saved?.id ?? `dev_${randomUUID()}`
    if (saved?.id !== this.localId) writeFileAtomic(devFile, JSON.stringify({ id: this.localId }))
    this.tools = new Map((o.tools ?? []).map((t) => [t.decl.name, t]))
    this.leases = new LeaseStore(this.localId, join(o.stateDir, 'leases.json'))
    this.lineage = new LineageTable(join(o.stateDir, 'lineage.json'))
    this.digest = new DigestLedger({ file: join(o.stateDir, 'digest.jsonl') })
    this.link = new HubLink({
      url: o.hubUrl, store: o.store, device: this.deviceInfo(), hello: () => this.buildHello(),
      outbox: new Outbox({ file: join(o.stateDir, 'outbox.jsonl') }), log: o.log, backoff: o.backoff, random: o.random,
      onState: (s) => { this.onLinkState(s) },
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
      out.push({
        id: a.id, kind: 'cli', name: a.name ?? a.id,
        engine: { runtime: a.adapter.kind, ...('version' in d && d.version ? { version: d.version } : {}) },
        state: d.found ? (d.signedIn === 'no' ? 'needs_login' : 'ready') : 'unavailable',
        capabilities: { ...a.adapter.capabilities(), discover: a.adapter.capabilities().discover && this.o.discovery !== undefined },
      })
    }
    return out
  }
  private agentDecls: AgentDecl[] = []
  async refreshAgents(): Promise<void> { this.agentDecls = await this.declareAgents(); this.revision++ }

  buildHello(): NodeHello {
    const l = this.o.locations
    return {
      device: this.deviceInfo(),
      presence: { state: 'online', active: true },
      tools: [...this.tools.values()].map((t) => t.decl),
      agents: this.agentDecls,
      paths: {
        home: { ...l.home }, vault: { ...l.vault }, workspace: { ...l.workspace }, shellData: { ...l.shellData },
        denied: deniedDirs(this.o.homeDir).map((d) => tildify(d, this.o.homeDir)),
      },
      revision: this.revision,
      meta: { capabilities: this.o.capabilities ?? [], node: 'anywhereai-node/0.1.0' },
    }
  }

  // ── lifecycle ───────────────────────────────────────────────────────────────────────────────────────────────────
  async start(): Promise<void> {
    await this.refreshAgents()
    this.link.start()
    if (this.o.discovery && (this.o.discoveryIntervalMs ?? 60_000) > 0) {
      this.scanTimer = setInterval(() => { void this.syncDiscovered() }, this.o.discoveryIntervalMs ?? 60_000)
      this.scanTimer.unref()
    }
  }

  async stop(): Promise<void> {
    clearInterval(this.scanTimer); clearTimeout(this.leaseTimer)
    await this.link.stop()
    for (const r of this.recs.values()) { r.off?.(); await r.session?.close().catch(() => undefined) }
    for (const a of this.o.agents) await a.adapter.dispose().catch(() => undefined)
  }

  private onLinkState(s: LinkState): void {
    if (s === 'online') {
      this.offlineSince = undefined
      clearTimeout(this.leaseTimer)
      for (const r of this.recs.values()) this.pushQueue(r)
      void this.syncDiscovered()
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
      id: `dev:${agentId}:${s.engineRef}`, agentId, deviceId: this.localId, title: s.title, ...(s.cwd ? { cwd: s.cwd } : {}), engineRef: s.engineRef,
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
      this.recs.set(p.id, this.newRec({ id: p.id, agentId: p.agentId, title: p.title, ...(p.cwd ? { cwd: p.cwd } : {}), ...(p.engineRef ? { engineRef: p.engineRef } : {}), state: 'idle', startedBy: p.startedBy, writes: p.writes, ...(p.lastAt ? { lastAt: p.lastAt } : {}) }, agent))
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
  }

  private async ensureOpen(r: Rec): Promise<AdapterSession> {
    if (r.session !== undefined && r.session.state() !== 'closed') return r.session
    const s = await r.agent.adapter.open({ sessionId: r.meta.id, cwd: r.meta.cwd ?? this.o.locations.workspace.path, engineRef: r.meta.engineRef, mode: r.meta.writes ? 'write' : 'read' })
    r.session = s
    r.off?.()
    r.off = s.onEvent((d) => { this.onAdapterEvent(r, d) })
    void s.whenEngineRef().then((ref) => {
      if (ref === undefined) return
      // Resume may mint a NEW engine id: remember every id so discovery does not announce the resumed copy as a new device session.
      this.lineage.record(r.meta.id, ref)
      if (r.meta.engineRef !== ref) { r.meta.engineRef = ref; this.persist(); void this.link.request('core.session.upsert', { session: r.meta }).catch(() => undefined) }
    })
    return s
  }

  private onAdapterEvent(r: Rec, d: SessionEventDraft): void {
    this.link.emit(d)
    this.captureDigest(r, d)
    switch (d.kind) {
      case 'user_message': this.setState(r, 'running'); break
      case 'app_request': this.setState(r, 'waiting_user'); break
      case 'turn_ended': {
        this.setState(r, 'idle')
        void r.queue.flush(r.session!).then(() => { r.meta.queued = r.queue.size(); this.pushQueue(r); if (r.session?.state() === 'running') this.setState(r, 'running') })
        break
      }
      case 'exited': this.setState(r, 'idle'); break
      default: break
    }
  }

  /** Digest capture runs on the DEVICE for every turn (also while the hub is away); entries land in the on-disk ledger. */
  private captureDigest(r: Rec, d: SessionEventDraft): void {
    const e = d as unknown as { kind: string; input?: unknown; text?: unknown; agentPath?: unknown[]; outcome?: { kind?: string }; origin?: { kind?: string; source?: string } }
    const top = !Array.isArray(e.agentPath) || e.agentPath.length === 0
    switch (e.kind) {
      case 'user_message':
        r.capture ??= { query: typeof e.input === 'string' ? e.input : '', origin: e.origin?.kind === 'user' ? 'you' : e.origin?.source ?? e.origin?.kind, startedAt: Date.now(), reply: '', afterTool: false }
        break
      case 'tool_call_started': if (top && r.capture) r.capture.afterTool = true; break
      case 'text_delta':
        if (top && typeof e.text === 'string') {
          r.capture ??= { query: '', origin: undefined, startedAt: Date.now(), reply: '', afterTool: false }
          if (r.capture.afterTool) { r.capture.reply = ''; r.capture.afterTool = false }
          r.capture.reply += (r.capture.reply !== '' && !r.capture.reply.endsWith('\n') ? '\n\n' : '') + e.text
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

  private pushQueue(r: Rec): void {
    r.meta.queued = r.queue.size()
    this.link.notify('core.queue.update', {
      sessionId: r.meta.id, revision: r.queue.rev(),
      items: r.queue.all().slice(0, QUEUE_LIMIT).map((q, position) => ({ inputId: q.inputId, ...(q.clientMessageId ? { clientMessageId: q.clientMessageId } : {}), status: 'queued', position, when: q.when, preview: q.text.slice(0, 200), enqueuedAt: q.enqueuedAt })),
    })
  }

  // ── handlers ────────────────────────────────────────────────────────────────────────────────────────────────────
  private registerHandlers(): void {
    const L = this.link
    L.handle('node.ping', () => ({ serverTime: Date.now() }) as never)
    L.handle('node.session.list', ((p: ParamsOf<'node.session.list'>) => {
      const own = [...this.recs.values()].filter((r) => r.meta.agentId === p.agentId && r.meta.state !== 'archived' && (p.cwd === undefined || r.meta.cwd === p.cwd)).map((r) => r.meta)
      const found = this.discoveredMetas().filter((m) => m.agentId === p.agentId && (p.cwd === undefined || m.cwd === p.cwd) && !own.some((o) => o.engineRef === m.engineRef))
      return { sessions: [...own, ...found].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)).slice(0, p.limit) }
    }) as never)
    L.handle('node.session.open', (async (p: ParamsOf<'node.session.open'>) => {
      const agent = this.agent(p.agentId)
      if (p.mode !== 'new' && p.engineRef === undefined && p.sessionId === undefined) throw new ProtocolError('E_NO_ENGINE_REF', 'resume/attach needs engineRef or sessionId')
      const existing = p.sessionId !== undefined ? this.recs.get(p.sessionId) : undefined
      const id = p.sessionId ?? `s_${randomUUID()}`
      const cwd = p.cwd ?? existing?.meta.cwd ?? this.o.locations.workspace.path
      if (p.mode === 'resume' || p.mode === 'attach') {
        const owner = p.engineRef !== undefined ? this.lineage.sessionFor(p.engineRef) : undefined
        if (owner !== undefined && owner !== id && [...this.recs.values()].some((r) => r.meta.id === owner && r.session?.state() !== 'closed' && r.session !== undefined)) throw new ProtocolError('E_SESSION_BOUND_ELSEWHERE', 'engine session already controlled by another session', { sessionId: owner } as never)
      }
      if (p.writes) this.leases.acquire(cwd, id) // throws E_WRITE_LEASE_TAKEN with holder info; the node is the final arbiter
      const meta: SessionMeta = existing?.meta ?? { id, agentId: p.agentId, deviceId: this.localId, title: p.title ?? 'New session', cwd, ...(p.engineRef ? { engineRef: p.engineRef } : {}), state: 'idle', startedBy: p.startedBy ?? 'you', writes: p.writes, ...(p.taskId ? { taskId: p.taskId } : {}), createdAt: Date.now(), lastAt: Date.now() }
      meta.writes = p.writes
      const r = existing ?? this.newRec(meta, agent)
      this.recs.set(id, r)
      try { await this.ensureOpen(r) } catch (e) { if (p.writes) this.leases.releaseBySession(id); if (existing === undefined) this.recs.delete(id); throw new ProtocolError('E_AGENT_UNAVAILABLE', e instanceof Error ? e.message : 'open failed') }
      this.persist()
      return { session: r.meta, ...(r.meta.engineRef ? { engineRef: r.meta.engineRef } : {}) }
    }) as never)
    L.handle('node.session.send', (async (p: ParamsOf<'node.session.send'>) => {
      const r = this.rec(p.sessionId)
      const s = await this.ensureOpen(r)
      const d = await r.queue.deliver({ text: p.text, when: p.when, inputId: p.inputId, ...(p.clientMessageId ? { clientMessageId: p.clientMessageId } : {}), ...(p.origin ? { origin: p.origin } : {}) }, s)
      this.pushQueue(r)
      return { sessionId: p.sessionId, inputId: p.inputId, landed: d.landed, queued: d.landed === 'queue', ...(d.code ? { code: d.code } : {}), ...(d.reason ? { reason: d.reason } : {}) }
    }) as never)
    L.handle('node.session.withdraw', ((p: ParamsOf<'node.session.withdraw'>) => { const r = this.rec(p.sessionId); const ok = r.queue.withdraw(p.inputId); this.pushQueue(r); return { withdrawn: ok, ...(ok ? {} : { code: 'not_queued' }) } }) as never)
    L.handle('node.session.answer', (async (p: ParamsOf<'node.session.answer'>) => {
      const r = this.rec(p.sessionId)
      const ok = (await r.session?.answer(p.requestId, { decision: p.decision, optionId: p.optionId, answers: p.answers })) ?? false
      if (ok) {
        this.nodeEvent(r, { kind: 'app_resolved', requestId: p.requestId, by: p.by, ...(p.decision ? { decision: p.decision } : {}), ...(p.optionId ? { optionId: p.optionId } : {}) })
        if (r.session!.pendingRequests() === 0) this.setState(r, 'running')
      }
      return { accepted: ok }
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
    L.handle('node.lease.acquire', ((p: ParamsOf<'node.lease.acquire'>) => ({ lease: this.leases.acquire(p.cwd, p.sessionId, p.ttlMs) })) as never)
    L.handle('node.lease.release', ((p: ParamsOf<'node.lease.release'>) => ({ released: this.leases.release({ ...(p.leaseId ? { leaseId: p.leaseId } : {}), ...(p.sessionId ? { sessionId: p.sessionId } : {}), reason: p.reason }) })) as never)
    L.handle('node.tool.call', (async (p: ParamsOf<'node.tool.call'>) => {
      const t = this.tools.get(p.tool)
      if (t === undefined) throw new ProtocolError('E_FORBIDDEN', 'tool not declared')
      return { result: (await t.run(p.args)) ?? null }
    }) as never)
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
