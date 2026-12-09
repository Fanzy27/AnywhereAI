/**
 * Hub: registry of live device links + hub-initiated operations (deliver / stop / archive), presence and metrics. Own work.
 *  deliver(): idempotent per (session, clientMessageId) through the `deliveries` ledger; a call whose outcome is unknown (timeout/disconnect while in
 *  flight) is recorded as `unknown` and is NEVER re-sent automatically (dev-standards §4.7) - the caller must verify and use a new clientMessageId.
 */
import { randomUUID, createHash } from 'node:crypto'
import { ProtocolError, QUEUE_LIMIT, LeaseTakenDetailsSchema, utf8ByteLength, LIMITS, isSuperAgentEligibleForMcp, isBuiltinMonitorBotName, isBuiltinReporterBotName, tierForNativeMode, toolArgs, toolPaths, deliveryCapabilitiesOf, isUserQueueOrigin, type AgentDeliveryCapabilities, type AskMode, type BotExecutionMode, type BotRegistryRecord, type BotSwitchModeRequest, type BotSwitchModeResult, type DeliveryMode, type SessionMeta, type SessionQueueState, type DeliverParams, type DeliverResult, type NodeHello, type LiveSessionReport, type SessionStatusReport, type SessionEventDraft, type MethodName, type ParamsOf, type ResultOf, type Presence, type AgentCatalog, type AgentDecl, type ToolDecl, type JsonValue } from '@anywhereai/protocol'
import { executeBotFallbackToDefault, executeBotModeSwitch, replayPendingRebindQueuesForDevice } from '../bots/switch.ts'
import { expectedMemoryToolsForKind } from '../bots/memory-mcp.ts'
import type { DigestService } from '../digest/service.ts'
import { truncateText } from '../digest/summarize.ts'
import { scrubText } from '../digest/scrub.ts'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { Config } from '../config.ts'
import type { AuthService } from '../auth/service.ts'
import type { SessionStore } from '../store/sessions.ts'
import { AgentPreferencesStore, type AgentPreference, type AgentPreferencePatch } from '../store/agent-preferences.ts'
import type { SessionRow } from '../store/rows.ts'
import type { Fanout } from './fanout.ts'
import { DeviceLink, CLOSE } from './link.ts'
import { DownloadTicketStore, TicketStore } from '../auth/tickets.ts'
import { leases } from '../store/leases.ts'
import { newId } from '../util/ids.ts'
import { resolveMonitorBot } from '../extract/worker.ts'
import { resolveReporterBot } from '../reports/runner.ts'
import { KeyedQueue } from '../util/sync.ts'
import { isPathWithinRoot, normalizeProjectPath, pickDeepestProject } from '../projects/paths.ts'

const IMPORT_MAX_PAGES = 400
const IMPORT_RPC_TIMEOUT_MS = 90_000

const isAbsFilePath = (p: string): boolean =>
  (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)) && !p.includes('\0')

function isRootPathStr(p: string | null | undefined): boolean {
  if (!p) return true
  const s = p.trim()
  return s === '' || s === '/' || /^[A-Za-z]:[\\/]?$/.test(s)
}

function extractEventFilePaths(
  events: ReadonlyArray<{ kind?: unknown; locations?: unknown; diff?: unknown; input?: unknown; payload?: unknown }>,
  limit = 200,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (raw: unknown): void => {
    if (typeof raw !== 'string') return
    const s = raw.trim()
    if (!isAbsFilePath(s) || isRootPathStr(s) || seen.has(s)) return
    seen.add(s)
    out.push(s)
  }
  for (const ev of events) {
    if (out.length >= limit) break
    const body = (ev.payload && typeof ev.payload === 'object' ? ev.payload : ev) as Record<string, unknown>
    if (ev.kind === 'tool_call_started') {
      if (Array.isArray(body['locations'])) {
        for (const l of body['locations']) {
          if (l && typeof l === 'object') add((l as Record<string, unknown>)['path'])
        }
      }
      const args = toolArgs(body['input'])
      if (args) {
        for (const p of toolPaths(args)) add(p)
      }
    } else if (ev.kind === 'tool_call_ended') {
      if (Array.isArray(body['diff'])) {
        for (const d of body['diff']) {
          if (d && typeof d === 'object') add((d as Record<string, unknown>)['path'])
        }
      }
    }
  }
  return out.slice(0, limit)
}

/**
 * Agent kinds with exactly ONE permanent conversation: the built-in chief (`super`) and user-created Bots
 * (`server-bot`, bot-feature contract §2). Opening another session returns the existing one; archiving is refused.
 */
export const SINGLE_SESSION_KINDS: ReadonlySet<string> = new Set(['super', 'server-bot'])
export const isSingleSessionKind = (kind: string): boolean => SINGLE_SESSION_KINDS.has(kind)

/** Resolve the permission-modes catalog engine id from a device agent declaration (matches web `permissionEngineOf`). */
function engineIdOfAgentDecl(decl: AgentDecl | undefined): string | undefined {
  if (!decl) return undefined
  const rt = decl.engine?.runtime?.trim().toLowerCase()
  if (rt && rt !== 'acp') {
    if (rt.startsWith('acp:')) return rt.slice(4) || 'acp'
    return rt === 'claude-code' ? 'claude' : rt
  }
  const idTail = decl.id.trim().toLowerCase()
  const name = (decl.name ?? '').toLowerCase()
  if (idTail === 'antigravity' || idTail === 'acp-antigravity' || name.includes('antigravity') || /\bagy\b/.test(name) || name.includes('反重力')) return 'antigravity'
  if (idTail === 'cursor' || idTail === 'acp-cursor' || name.includes('cursor')) return 'cursor'
  if (idTail === 'codebuddy' || idTail === 'acp-codebuddy' || name.includes('codebuddy')) return 'codebuddy'
  if (idTail === 'gemini' || idTail === 'acp-gemini' || name.includes('gemini')) return 'gemini'
  if (idTail === 'kimi' || idTail === 'acp-kimi' || /\bkimi\b/.test(name)) return 'kimi'
  if (idTail === 'qwen-code' || idTail === 'acp-qwen-code' || name.includes('qwen')) return 'qwen-code'
  if (idTail === 'goose' || idTail === 'acp-goose' || /\bgoose\b/.test(name)) return 'goose'
  if (idTail === 'hermes' || idTail === 'acp-hermes' || /\bhermes\b/.test(name)) return 'hermes'
  if (idTail === 'devin' || idTail === 'acp-devin' || /\bdevin\b/.test(name)) return 'devin'
  if (idTail === 'droid' || idTail === 'acp-droid' || /\bdroid\b/.test(name)) return 'droid'
  if (idTail === 'claude' || idTail === 'claude-code' || name.includes('claude')) return 'claude'
  if (idTail === 'codex' || name.includes('codex')) return 'codex'
  if (idTail === 'dsh' || name.includes('dsh') || decl.kind === 'super' || decl.kind === 'server-bot') return 'dsh'
  return rt || (decl.kind === 'cli' ? 'acp' : undefined)
}

export interface HubDeps { db: Db; log: Log; cfg: Config; auth: AuthService; store: SessionStore; fanout: Fanout; serverVersion: string }
export interface DeliverInput {
  text: string
  when: DeliverParams['when']
  stopAndSend?: boolean | undefined
  inputId?: string | undefined
  clientMessageId?: string | undefined
  origin?: DeliverParams['origin'] | undefined
  preview?: string | undefined
  hidden?: boolean | undefined
  attachments?: DeliverParams['attachments'] | undefined
}
export interface SessionAskInput {
  question: string
  mode?: AskMode | 'auto' | undefined
  timeoutMs?: number | undefined
  maxReplyChars?: number | undefined
  forkPoint?: 'last_turn_end' | 'now' | undefined
}
export type AskDegradationReason = 'agent_unsupported' | 'device_offline' | 'fork_failed' | 'timeout'

export interface SessionAskResult {
  sessionId: string
  modeUsed: 'fork' | 'snapshot' | 'readonly_resume' | 'digest'
  requestedMode: AskMode | 'auto'
  availableModes: AskMode[]
  answerKind: 'model_answer' | 'retrieved_entries'
  modelAsked: boolean
  degraded: boolean
  degradationReason: AskDegradationReason | null
  degradationNotice: string | null
  answer: string | null
  forkId?: string | null | undefined
  entries?: Array<Record<string, unknown>> | undefined
  rollingSummary?: string | null | undefined
  question: string
  basedOn: Record<string, unknown>
  disclaimer: string
  tried?: Array<{ mode: string; code: string; message: string }> | undefined
  downgradedFrom?: string | undefined
}

export interface AnswerInput {
  requestId: string; by: 'user' | 'chief'
  decision?: 'allow_once' | 'allow_always' | 'deny' | undefined
  optionId?: string | undefined
  answers?: Record<string, string> | undefined
  /** Written reply to an approval: native with the decision when the engine supports it, else the next user message. */
  message?: string | undefined
  idempotencyKey?: string | undefined
}
const replyOf = (r: { reply?: unknown }): { reply?: AnswerReply } => r.reply === 'native' || r.reply === 'message' || r.reply === 'failed' ? { reply: r.reply } : {}
/** How an approval reply reached the agent: with the decision, as a follow-up user message, or not (the decision still landed). */
export type AnswerReply = 'native' | 'message' | 'failed'

export interface OpenSessionInput {
  deviceId?: string | undefined; agentId?: string | undefined; mode: 'new' | 'resume' | 'attach'; cwd?: string | undefined; title?: string | undefined; writes?: boolean | undefined
  noProject?: boolean | undefined; permissionMode?: 'read'|'write'|'full'|undefined; taskId?: string | undefined; engineRef?: string | undefined; sessionId?: string | undefined; startedBy?: 'you' | 'chief' | 'device' | undefined
  model?: string | undefined; effort?: string | undefined
  planMode?: boolean | undefined; modeId?: string | undefined
  privacy?: 'normal' | 'private' | 'sensitive' | undefined
  projectId?: string | undefined
  /** Open an EXTRA worker conversation instead of the single-session Bot's permanent one (monitor worker round). */
  worker?: boolean | undefined
  /** Persist explicitly chosen permissionMode / modeId / model / effort as this agent's default for future sessions. */
  persistPreferences?: boolean | undefined
}

/** Mutable attributes of `PATCH /api/v1/sessions/:id` (bugfix-contract §3.2). `null` clears back to the engine default. */
export interface SessionPatch {
  title?: string | undefined
  permissionMode?: 'read'|'write'|'full' | undefined
  model?: string | null | undefined
  effort?: string | null | undefined
  cwd?: string | null | undefined
  noProject?: boolean | undefined
  planMode?: boolean | null | undefined
  modeId?: string | null | undefined
}

/** A device presence row (`device_presence`); listing it never touches any session timeline (bugfix-contract §3.8). */
export interface PresenceRow { deviceId: string; state: 'online' | 'intermittent' | 'offline'; lastSeenAt: number | null; offlineSince: number | null; revision: number }

export class Hub {
  readonly db: Db; readonly log: Log; readonly cfg: Config; readonly auth: AuthService; readonly store: SessionStore; readonly fanout: Fanout; readonly serverVersion: string
  readonly agentPreferences: AgentPreferencesStore
  readonly tickets = new TicketStore()
  readonly downloadTickets = new DownloadTicketStore()
  readonly metrics = { slowDeviceSockets: 0, connects: 0, replacedLinks: 0 }
  private readonly links = new Map<string, DeviceLink>()
  /** Unexpected device disconnects held briefly before marking offline so transient WS blips stay invisible to clients. */
  private readonly offlineGrace = new Map<string, { timer: ReturnType<typeof setTimeout>; since: number; waiters: Set<(online: boolean) => void> }>()
  private readonly recoveredGraceLinks = new WeakSet<DeviceLink>()
  private readonly openLanes = new KeyedQueue()
  private readonly presence = new Map<string, Presence>()
  /** wall-clock time this hub process started (a device never seen since then counts as offline since this instant) */
  readonly startedAt = Date.now()
  private readonly offlineSince = new Map<string, number>()
  private readonly onlineListeners = new Set<(deviceId: string, online: boolean) => void>()
  private readonly reconnectListeners = new Set<(deviceId: string) => void>()
  private shuttingDown = false
  private readonly presenceJobs = new Set<Promise<unknown>>()
  /** 60 s cache of `node.agent.catalog` (bugfix-contract §3.1); keyed by device+agent. */
  private readonly catalogs = new Map<string, { at: number; value: AgentCatalog }>()
  /** 60 s cache of `node.agent.commands`; keyed by device+agent+cwd. */
  private readonly agentCommandsCache = new Map<string, { at: number; value: ResultOf<'node.agent.commands'> }>()
  /** Single-flight & cooldown tracking for lazy/proactive external session history catch-up. */
  private readonly externalCatchupInFlight = new Map<string, Promise<void>>()
  private readonly externalCatchupAt = new Map<string, number>()
  /** Serializes proactive background full-imports per device so ACP `session/load` calls don't stampede. */
  private readonly externalAutoImportLanes = new KeyedQueue()
  private readonly externalAutoImportQueued = new Set<string>()
  /** Single-flight reconciliation map per session so concurrent connect / outbox / stuck / periodic passes never double-close a turn. */
  private readonly reconcileInFlight = new Map<string, Promise<boolean>>()
  /** Delayed follow-up timers after connect when a device still had pending outbox items. */
  private readonly connectReconcileTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Per-device sessions deferred on connect (`pendingOutboxSessions`) awaiting `core.outbox.drained` before reconciliation. */
  private readonly pendingOutboxReconcile = new Map<string, Set<string>>()
  /** Digest store (core.digest.push + imported session summary extraction); set by boot, undefined in unit setups that do not need it. */
  digest: {
    push(deviceId: string, p: ParamsOf<'core.digest.push'>): Promise<number>
    pullFromDevice?(sessionId: string): Promise<unknown>
    extractImportedSession?(
      sessionId: string,
      opts?: { truncated?: boolean },
    ): Promise<{ entries: number; newEntries: number; rollingSummary: string | null; topics: string[] | null }>
  } | undefined

  vault: {
    observe(deviceId: string, input: unknown): Promise<{ accepted: number; results: unknown[] }>
    syncFromDb?(paths?: string[]): Promise<void>
    readMirrored?(path: string): Promise<{ body: string | null; issue?: { path: string; code: string; issues?: unknown; message?: string } }>
    tryIngestAsset?(rawTarget: string, fromDoc?: string): Promise<string | null>
  } | undefined
  /** Content-addressed Vault image asset storage; set by boot. */
  docAssets: import('../docs/assets.ts').DocAssetStore | undefined
  /** File-based Bot org hierarchy, self-maintained nameplates & per-bot long-term memory; set by boot. */
  botOrg: import('../bots/org.ts').BotOrgService | undefined
  /** Server-side Bot Registry (SSOT for Bot identity, permissions, memory, org, execution mode). */
  botRegistry: import('../bots/registry.ts').BotRegistryService | undefined
  /** Unified server-side pre-turn capability injection layer & receipt/drift tracker. */
  botInjection: import('../bots/injection.ts').BotInjectionService | undefined
  /** External Bot integration service (Routine Webhook wakeup + Unified Remote MCP callback). */
  externalBots: import('../bots/external.ts').ExternalBotService | undefined
  /** Per-session incremental injection hash cache for non-DSH executors (local CLI/ACP). */
  private readonly hubInjectionState = new Map<string, { contractHash?: string | undefined; sectionHashes: Record<string, string> }>()
  /** In-memory cache of active per-Bot isolated executor bearer tokens (`claude`/`codex`/`antigravity`), revoked on switch or delete. */
  private readonly executorBotTokens = new Map<string, { token: string; tokenId: string; deviceId: string; engine: 'claude' | 'codex' | 'antigravity' }>()
  /** Optional hook set by boot to kick the wake dispatcher when a Bot recovers from circuit_open or switches host. */
  onBotExecutorRecovered: ((botId: string) => void) | undefined
  /** User-configured custom prompt rules for built-in background bots (monitor / reporter). */
  builtinBotRules: import('../bots/builtin-rules.ts').BuiltinBotRulesService | undefined
  /** Durable reminders (reminders round 2026-11-23); set by boot. */
  reminders: import('../reminders/service.ts').Reminders | undefined
  /** Daily journal automation settings/prompt (2026-11-24). */
  dailyDigest: import('../digest/daily.ts').DailyDigest | undefined
  /** Nightly low-cost memory distillation & expiry cleanup. */
  memoryDistiller: import('../digest/memory-distill.ts').NightlyMemoryDistiller | undefined
  /** Durable Chief wake queue (P0). */
  wakes: import('../chief/wakes.ts').ChiefWakes | undefined
  /** Core proactive scheduler (P0-3). */
  proactive: import('../chief/proactive.ts').ProactiveScheduler | undefined
  /** Durable user notifications (P0-4). */
  notifications: import('../notifications/service.ts').Notifications | undefined
  /** Proactive wake policy settings (P0-2/P0-3). */
  proactivity: import('../chief/proactivity.ts').ProactivitySettings | undefined
  /** P2-1 user-defined proactive rules. */
  rules: import('../chief/rules.ts').Rules | undefined
  /** Server-managed conditional self-wake watchers. */
  watchers: import('../chief/watchers.ts').WatchersService | undefined
  /** Dual-placement information source connector manager (cloud 24/7 + local_device). */
  sources: import('../sources/manager.ts').SourceConnectorManager | undefined
  /** Periodic report worker runner (daily / weekly / monthly reports via built-in 报告员 bot). */
  reports: import('../reports/runner.ts').PeriodicReportRunner | undefined
  /** Background Web Push delivery service (VAPID). */
  push: import('../push/service.ts').PushService | undefined
  /** Content-addressed binary attachment store. */
  attachments: import('../attachments/store.ts').AttachmentStore | undefined
  /** Durable SSE replay store (`client` / `chief`). */
  sseReplay: import('./sse-replay.ts').SseReplayStore | undefined
  /** Bidirectional external calendar sync service (ICS / CalDAV / Feishu). */
  calendarSync: import('../calendar-sync/service.ts').CalendarSyncService | undefined
  /** Background traceable usage analytics (no UI entry; fail-open). */
  analytics: import('../analytics/service.ts').AnalyticsService | undefined
  /** Super Agent MCP server registry & per-agent binding service. */
  mcp: import('../mcp/store.ts').McpRegistryService | undefined
  /** MCP OAuth 2.0/2.1 service. */
  mcpOAuth: import('../mcp/oauth.ts').McpOAuthService | undefined
  /** MCP Test Connection probe service. */
  mcpProbe: import('../mcp/probe.ts').McpProbeService | undefined
  /** MCP Hub Streamable HTTP relay service. */
  mcpRelay: import('../mcp/relay.ts').McpRelayService | undefined
  /** MCP node.mcp.sync push service. */
  mcpSync: import('../mcp/sync.ts').McpSyncService | undefined
  /** Project lifecycle, session attribution & board service. */
  projects: import('../projects/service.ts').ProjectsService | undefined

  /** `hasOnlyImportEvents` results: checked through `through` (a committed last_seq) at store timeline `epoch`. */
  private readonly importOnlyCache = new Map<string, { engineRef: string; epoch: number; through: number; result: boolean }>()

  constructor(d: HubDeps) {
    this.db = d.db; this.log = d.log; this.cfg = d.cfg; this.auth = d.auth; this.store = d.store; this.fanout = d.fanout; this.serverVersion = d.serverVersion
    this.agentPreferences = new AgentPreferencesStore(d.db)
    d.auth.onRevoked((deviceId, reason) => this.kick(deviceId, reason))
    // post-commit fan-out to client streams
    d.store.addListener({
      onEvents: (c) => {
        for (const e of c.events) d.fanout.publish(c.sessionId, { type: 'event', event: e })
        // Detect mid-run auth expiration or process crash/disconnect on non-DSH Bot executors and trip circuit breaker!
        if (this.botRegistry && c.meta.worker !== true && c.meta.kind !== 'ask-fork') {
          for (const e of c.events) {
            if (Array.isArray(e.agentPath) && e.agentPath.length > 0) continue
            if (e.kind === 'turn_ended' && e.outcome.kind === 'failed') {
              const fc = e.outcome.failure
              const reason = e.outcome.reason || `turn failed (${fc})`
              if (fc === 'auth' || fc === 'runtime_exited') {
                const causeCode = fc === 'auth' ? 'E_UNAUTHENTICATED' : 'E_RUNTIME_EXITED'
                void this.handleBotSessionRuntimeEventFailure(c.sessionId, causeCode, reason).catch(() => undefined)
                break
              }
            } else if (e.kind === 'exited' && (e.code !== 0 || (typeof e.reason === 'string' && e.reason.trim() !== ''))) {
              const reason = e.reason?.trim() || `executor process exited (${String(e.code ?? 'signal')})`
              void this.handleBotSessionRuntimeEventFailure(c.sessionId, 'E_RUNTIME_EXITED', reason).catch(() => undefined)
              break
            }
          }
        }
        if (!this.push || c.meta.worker === true || c.meta.kind === 'ask-fork') return
        for (const e of c.events) {
          if (e.kind !== 'app_request' || e.requestKind === 'service') continue
          const isNormal = (c.meta.privacy ?? 'normal') === 'normal'
          const title = isNormal ? `待你确认：${c.meta.title || '会话'}` : '待你确认'
          const detail = e.action || e.detail || e.questions?.[0]?.text || '有一个请求需要你的确认'
          const body = isNormal ? detail.slice(0, 180) : '有一个会话正在等待你的确认'
          this.push.dispatchAsync({
            payload: {
              title: title.slice(0, 120),
              body,
              kind: 'waiting_user',
              tag: `req:${e.requestId}`,
              url: `#/chat/${c.sessionId}`,
              priority: 90,
              ts: Date.now(),
            },
            dedupeKey: `push:req:${e.requestId}`,
            urgency: 'high',
          })
        }
      },
      onMeta: (m) => d.fanout.publish(m.id, { type: 'meta', session: m }),
      onQueue: (q) => d.fanout.publish(q.sessionId, { type: 'queue', queue: q }),
      onReset: (sid, seq) => d.fanout.publish(sid, { type: 'reset', resetSeq: seq, sessionId: sid }),
    })
  }

  // ── registry ──────────────────────────────────────────────────────────────────────────────────────────────
  attach(link: DeviceLink, deviceId: string, opts: { emitOnline?: boolean } = {}): void {
    if (!link.isOpen) return
    const old = this.links.get(deviceId)
    const grace = this.offlineGrace.get(deviceId)
    this.links.set(deviceId, link)
    this.metrics.connects++
    if (grace) {
      clearTimeout(grace.timer)
      this.offlineGrace.delete(deviceId)
      this.recoveredGraceLinks.add(link)
      for (const resolve of grace.waiters) { try { resolve(true) } catch { /* ignore */ } }
      grace.waiters.clear()
    }
    if (old && old !== link) { this.metrics.replacedLinks++; old.close(CLOSE.replaced, 'replaced by a newer connection') }
    this.presence.set(deviceId, { state: 'online' })
    this.offlineSince.delete(deviceId)
    this.savePresence(deviceId, 'online', null)
    if (opts.emitOnline !== false && !grace) {
      this.fireOnline(deviceId, true)
    }
  }
  emitDeviceOnline(link: DeviceLink, deviceId: string): void {
    if (this.shuttingDown || !link.isOpen || this.links.get(deviceId) !== link) return
    const recoveredWithinGrace = this.recoveredGraceLinks.delete(link)
    if (!recoveredWithinGrace) {
      this.fireOnline(deviceId, true)
    }
    this.fireReconnect(deviceId)
  }
  detach(link: DeviceLink, opts: { immediate?: boolean } = {}): void {
    const id = link.deviceId
    if (id !== undefined && this.links.get(id) === link) {
      this.links.delete(id)
      const now = Date.now()
      const graceMs = opts.immediate || this.shuttingDown ? 0 : this.cfg.AA_DEVICE_OFFLINE_GRACE_MS
      if (graceMs <= 0) {
        this.finalizeOffline(id, now)
        return
      }
      const prev = this.offlineGrace.get(id)
      if (prev) clearTimeout(prev.timer)
      const waiters = prev?.waiters ?? new Set<(online: boolean) => void>()
      const timer = setTimeout(() => this.finalizeOffline(id, now), graceMs)
      timer.unref?.()
      this.offlineGrace.set(id, { timer, since: now, waiters })
      this.log.debug({ deviceId: id, graceMs }, 'device disconnected; entering offline grace period')
    }
  }
  private finalizeOffline(deviceId: string, since: number): void {
    const grace = this.offlineGrace.get(deviceId)
    if (grace) {
      clearTimeout(grace.timer)
      this.offlineGrace.delete(deviceId)
      for (const resolve of grace.waiters) { try { resolve(false) } catch { /* ignore */ } }
      grace.waiters.clear()
    }
    if (this.isOnline(deviceId)) return
    const reconTimer = this.connectReconcileTimers.get(deviceId)
    if (reconTimer) {
      clearTimeout(reconTimer)
      this.connectReconcileTimers.delete(deviceId)
    }
    this.pendingOutboxReconcile.delete(deviceId)
    this.presence.set(deviceId, { state: 'offline' })
    this.offlineSince.set(deviceId, since)
    this.savePresence(deviceId, 'offline', since)
    this.fireOnline(deviceId, false)
    if (this.botRegistry && !this.shuttingDown) {
      void this.handleDeviceOfflineForRunningBots(deviceId).catch((err: unknown) => {
        this.log.warn({ deviceId, err: err instanceof Error ? err.message : String(err) }, 'failed to trip circuit breaker for disconnected Bot executor sessions')
      })
    }
  }
  /** Subscribe to device online/offline transitions (a replaced link does not count as offline). */
  onOnlineChange(fn: (deviceId: string, online: boolean) => void): () => void { this.onlineListeners.add(fn); return () => this.onlineListeners.delete(fn) }
  /** Subscribe to every successful device `core.hello` (including short grace-window recoveries that suppress UI presence flaps). */
  onDeviceReconnect(fn: (deviceId: string) => void): () => void { this.reconnectListeners.add(fn); return () => this.reconnectListeners.delete(fn) }
  private fireOnline(deviceId: string, online: boolean): void {
    if (this.shuttingDown) return
    this.fanout.publishGlobal({ type: 'device_presence', deviceId, online, at: Date.now() })
    for (const l of this.onlineListeners) { try { l(deviceId, online) } catch (e) { this.log.error({ err: (e as Error).message }, 'online listener failed') } }
    if (online && this.botRegistry) {
      void replayPendingRebindQueuesForDevice(this, deviceId).catch((err: unknown) => {
        this.log.warn({ deviceId, err: err instanceof Error ? err.message : String(err) }, 'pending rebind queue replay failed')
      })
    }
  }
  private fireReconnect(deviceId: string): void {
    if (this.shuttingDown) return
    for (const l of this.reconnectListeners) { try { l(deviceId) } catch (e) { this.log.error({ err: (e as Error).message }, 'reconnect listener failed') } }
  }
  /** Since when the device has been offline (epoch ms); undefined while online or within transient reconnect grace. */
  offlineSinceOf(deviceId: string): number | undefined { return this.isOnlineOrReconnecting(deviceId) ? undefined : (this.offlineSince.get(deviceId) ?? this.startedAt) }
  isOnline(deviceId: string): boolean { return this.links.get(deviceId)?.isOpen === true }
  isReconnecting(deviceId: string): boolean { return this.offlineGrace.has(deviceId) }
  /** True while connected OR within the short disconnect grace window (used by UI list endpoints so brief blips don't flash offline). */
  isOnlineOrReconnecting(deviceId: string): boolean { return this.isOnline(deviceId) || this.offlineGrace.has(deviceId) }
  /** Wait up to `maxWaitMs` for a device currently in its disconnect grace window to reconnect. Returns immediately if already online or truly offline. */
  waitForDevice(deviceId: string, maxWaitMs?: number): Promise<boolean> {
    if (this.isOnline(deviceId)) return Promise.resolve(true)
    const grace = this.offlineGrace.get(deviceId)
    if (!grace || this.shuttingDown) return Promise.resolve(false)
    const budget = Math.max(0, Math.min(maxWaitMs ?? 8_000, this.cfg.AA_DEVICE_OFFLINE_GRACE_MS))
    if (budget === 0) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      let settled = false
      const done = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(t)
        grace.waiters.delete(done)
        resolve(ok)
      }
      const t = setTimeout(() => done(this.isOnline(deviceId)), budget)
      t.unref?.()
      grace.waiters.add(done)
    })
  }
  /** Ensure a device is reachable, seamlessly waiting through its transient reconnect grace window before throwing `E_DEVICE_OFFLINE`. */
  async ensureDeviceOnline(deviceId: string, maxWaitMs?: number): Promise<void> {
    if (this.isOnline(deviceId)) return
    if (this.offlineGrace.has(deviceId) && await this.waitForDevice(deviceId, maxWaitMs)) return
    throw new ProtocolError('E_DEVICE_OFFLINE', 'device is not connected', { deviceId, reason: 'device_offline' })
  }
  get onlineDevices(): string[] { return [...this.links.keys()] }
  linkOrigin(deviceId: string): string | undefined { return this.links.get(deviceId)?.upgradeOrigin }
  presenceOf(deviceId: string): Presence {
    if (this.isOnlineOrReconnecting(deviceId)) {
      const p = this.presence.get(deviceId)
      return p && p.state !== 'offline' ? p : { state: 'online' }
    }
    return this.presence.get(deviceId) ?? { state: 'offline' }
  }
  setPresence(deviceId: string, p: unknown): void {
    if (!p || typeof p !== 'object') return
    this.presence.set(deviceId, p as Presence)
    const state = (p as Presence).state
    if (state === 'online' || state === 'intermittent' || state === 'offline') this.savePresence(deviceId, state, state === 'offline' ? Date.now() : null)
  }

  /** Persist one presence transition (`device_presence`, bugfix-contract §3.8). Fire-and-forget: presence must never fail a handshake. */
  private savePresence(deviceId: string, state: PresenceRow['state'], offlineSince: number | null): void {
    if (this.shuttingDown) return
    const now = Date.now()
    const job = this.db.query(
      `INSERT INTO device_presence(device_id, state, last_seen_at, offline_since, revision) VALUES ($1,$2,$3,$4,1)
       ON CONFLICT (device_id) DO UPDATE SET state=$2, last_seen_at=COALESCE($3, device_presence.last_seen_at),
         offline_since=$4, revision=device_presence.revision+1`,
      [deviceId, state, now, offlineSince]).catch((e: Error) => {
        if (!this.shuttingDown) this.log.warn({ err: e.message, deviceId, state }, 'presence write failed')
      }).finally(() => {
        this.presenceJobs.delete(job)
      })
    this.presenceJobs.add(job)
  }

  /**
   * Hydrate the in-memory presence view from `device_presence`. No device can be connected to a process that just started, so any row still marked
   * online/intermittent is corrected to offline (offline since it was last seen) instead of pretending the device is up until it reconnects.
   */
  async loadPresence(): Promise<void> {
    await this.db.query(`UPDATE device_presence SET state='offline', offline_since=COALESCE(offline_since, last_seen_at), revision=revision+1 WHERE state <> 'offline'`)
    const rows = (await this.db.query<{ device_id: string; state: PresenceRow['state']; offline_since: number | null }>(
      `SELECT device_id, state, offline_since FROM device_presence`)).rows
    for (const r of rows) {
      this.presence.set(r.device_id, { state: r.state })
      if (r.state === 'offline') { if (r.offline_since !== null) this.offlineSince.set(r.device_id, r.offline_since) }
      else this.offlineSince.delete(r.device_id)
    }
  }

  /** Durable presence list (board / `device_list`), one row per known device. Never derived from session events. */
  async presenceList(): Promise<PresenceRow[]> {
    const rows = (await this.db.query<{ device_id: string; state: PresenceRow['state']; last_seen_at: number | null; offline_since: number | null; revision: number }>(
      `SELECT d.id AS device_id, COALESCE(p.state, 'offline') AS state, p.last_seen_at, p.offline_since, COALESCE(p.revision, 0) AS revision
         FROM devices d LEFT JOIN device_presence p ON p.device_id = d.id WHERE d.revoked_at IS NULL ORDER BY d.id`)).rows
    return rows.map((r) => ({ deviceId: r.device_id, state: this.isOnlineOrReconnecting(r.device_id) ? 'online' : r.state, lastSeenAt: r.last_seen_at, offlineSince: r.offline_since, revision: r.revision }))
  }

  kick(deviceId: string, reason: 'revoked' | 'device_removed'): void {
    if (this.offlineGrace.has(deviceId)) {
      this.finalizeOffline(deviceId, Date.now())
    }
    const l = this.links.get(deviceId)
    if (l) {
      // Mark revoked before notifying so an immediate client-initiated close skips offlineGrace.
      l.markRevoked()
      l.notify('node.auth.revoked', { reason })
      // give the notification a moment to flush, then close
      setTimeout(() => l.close(CLOSE.revoked, 'token revoked'), 50).unref()
    }
    if (!this.shuttingDown) {
      this.fanout.publishGlobal({ type: 'device_presence', deviceId, online: false, at: Date.now() })
    }
  }

  /**
   * Persist a device's `node.hello`. `revision` orders incremental `core.node.update` frames; the FIRST hello of a fresh
   * connection is authoritative regardless of it (`force`), because a node restarts its counter at 1 while the hub keeps the
   * previous process's high-water mark — without force a restarted/rebuilt app would keep serving the OLD hello forever
   * (stale tools/capabilities after an upgrade).
   */
  async saveNodeHello(deviceId: string, node: NodeHello, opts: { force?: boolean; skipMcpSync?: boolean; emitPresence?: boolean } = {}): Promise<number> {
    let prevEligibleKey: string | undefined
    if (opts.skipMcpSync !== true && this.isOnline(deviceId) && this.mcpSync) {
      const prevRow = (await this.db.query<{ node_hello: NodeHello | null }>(`SELECT node_hello FROM devices WHERE id=$1`, [deviceId])).rows[0]
      const prevAgents = prevRow?.node_hello?.agents ?? []
      const prevIds = prevAgents
        .filter((a) => isSuperAgentEligibleForMcp(a, {
          monitorId: this.cfg.AA_MONITOR_AGENT_ID,
          reporterId: this.cfg.AA_REPORTER_AGENT_ID,
        }))
        .map((a) => a.id)
        .sort()
      prevEligibleKey = prevIds.join('\0')
    }
    const apply = opts.force === true ? 'TRUE' : '$3 >= node_rev'
    const r = await this.db.query<{ node_rev: number }>(
      `UPDATE devices
          SET node_hello = CASE WHEN ${apply} THEN $2::jsonb ELSE node_hello END,
              node_rev = GREATEST(node_rev, $3),
              name = CASE WHEN ${apply} AND NOT COALESCE((info->>'customName')::boolean, false) THEN $4 ELSE name END
        WHERE id=$1 AND revoked_at IS NULL RETURNING node_rev`, [deviceId, JSON.stringify(node), node.revision, node.device.name])
    if (!r.rows[0]) throw new ProtocolError('E_TOKEN_REVOKED', 'device was revoked')
    if (opts.force === true) {
      this.invalidateCatalogs(deviceId)
    }
    if (opts.emitPresence !== false) {
      this.fanout.publishGlobal({ type: 'device_presence', deviceId, online: this.isOnlineOrReconnecting(deviceId), revision: r.rows[0].node_rev, at: Date.now() })
    }
    if (prevEligibleKey !== undefined && this.isOnline(deviceId) && this.mcpSync) {
      const nextIds = node.agents
        .filter((a) => isSuperAgentEligibleForMcp(a, {
          monitorId: this.cfg.AA_MONITOR_AGENT_ID,
          reporterId: this.cfg.AA_REPORTER_AGENT_ID,
        }))
        .map((a) => a.id)
        .sort()
      if (nextIds.join('\0') !== prevEligibleKey) {
        void this.mcpSync.syncDevice(deviceId).catch(() => undefined)
      }
    }
    if (this.botOrg && node.agents.some((a) => a.kind === 'server-bot')) {
      void this.botOrg.reconcileFromRuntime({ createIfMissing: this.vault !== undefined }).catch(() => undefined)
    }
    if (this.botRegistry && node.agents.some((a) => a.kind === 'super' || a.kind === 'server-bot')) {
      void this.botRegistry.mirrorFromNodeHello(deviceId, node).catch(() => undefined)
    }
    return r.rows[0].node_rev
  }

  /**
   * Resolve a revoked/superseded `deviceId` to the currently active (non-revoked) device that shares its strong
   * hardware/SSH identity (`deviceIdentityKeys` + same `isSuper` role).
   *
   * Security invariants:
   *  - Never matches by display name alone (requires strong `deviceIdentityKeys`).
   *  - Never returns another revoked device.
   *  - Returns `undefined` if the device was revoked without an active same-identity replacement, so revoked devices
   *    remain strictly denied.
   */
  async resolveSupersededDeviceId(
    deviceId: string,
    knownNodeHello?: NodeHello | null,
  ): Promise<string | undefined> {
    let oldNode = knownNodeHello
    if (oldNode === undefined) {
      const row = (await this.db.query<{ revoked_at: number | string | null; node_hello: NodeHello | null }>(
        `SELECT revoked_at, node_hello FROM devices WHERE id = $1`,
        [deviceId],
      )).rows[0]
      if (!row || row.revoked_at === null) return undefined
      oldNode = row.node_hello
    }
    const oldKeys = deviceIdentityKeys(oldNode)
    if (oldKeys.length === 0) return undefined
    const oldKeySet = new Set(oldKeys)
    const oldIsSuper = Array.isArray(oldNode?.agents) && oldNode.agents.some((a) => a && a.kind === 'super')

    const activeRows = (await this.db.query<{ id: string; node_hello: NodeHello | null }>(
      `SELECT id, node_hello FROM devices
        WHERE id <> $1 AND revoked_at IS NULL AND node_hello IS NOT NULL
        ORDER BY created_at DESC, id DESC`,
      [deviceId],
    )).rows

    const matches: string[] = []
    for (const row of activeRows) {
      const candNode = row.node_hello
      if (!candNode) continue
      const candIsSuper = Array.isArray(candNode.agents) && candNode.agents.some((a) => a && a.kind === 'super')
      if (candIsSuper !== oldIsSuper) continue
      if (deviceIdentityKeys(candNode).some((k) => oldKeySet.has(k))) {
        matches.push(row.id)
      }
    }
    if (matches.length === 0) return undefined
    return matches.find((id) => this.isOnline(id)) ?? matches[0]
  }

  /**
   * Startup self-heal: re-run idempotent device identity adoption for every active (non-revoked) device so historical
   * dangling references (`acceptances.files`/`images`, `proposals.target`, `bots.host_device_id`, Vault `config.md`)
   * left behind by prior re-pairings heal immediately on boot without waiting for the next reconnect.
   */
  async reconcileSupersededDevicesOnStartup(): Promise<{ adopted: number; acceptancesUpdated: number }> {
    const active = (await this.db.query<{ id: string; node_hello: NodeHello | null }>(
      `SELECT id, node_hello FROM devices
        WHERE revoked_at IS NULL AND node_hello IS NOT NULL
        ORDER BY created_at DESC, id DESC`,
    )).rows
    let adopted = 0
    let acceptancesUpdated = 0
    for (const row of active) {
      if (!row.node_hello) continue
      const res = await this.adoptSupersededDevices(row.id, row.node_hello).catch((err: unknown) => {
        this.log.warn({ deviceId: row.id, err: err instanceof Error ? err.message : String(err) }, 'startup superseded device reconciliation failed')
        return undefined
      })
      if (res) {
        adopted += res.adoptedDeviceIds.length
        acceptancesUpdated += res.acceptancesUpdated
      }
    }
    return { adopted, acceptancesUpdated }
  }

  /**
   * Automatic device identity continuity on reconnect / re-pair (`core.hello`):
   *
   * When the exact same physical machine (`machineFingerprint` + platform), the exact same SSH remote host
   * (`transport='ssh-relay'` + `remoteHostname`/`remoteHome` or `sshHost`/`sshUser`), or the singleton
   * Super Agent reconnects under a NEW `deviceId` (e.g. after re-pairing, re-adding an SSH relay, or
   * restoring a backup), adopt all operational ownership (`projects`, `sessions`, `session_digest_head`,
   * `tasks`, `reminders`, `information_sources`, `acceptances`, `proposals`, `bots`, `agent_preferences`,
   * `agent_device_tiers`, `device_agent_tier`) from any OFFLINE/revoked superseded `deviceId` sharing that
   * identity, and revoke stale un-revoked duplicates.
   *
   * Safety invariants:
   *  - Never matches generic display names alone (requires strong identity keys).
   *  - Never steals from an actively connected live WebSocket (`this.links.has(cand.id)`).
   *  - Never mutates append-only `message_ledger`.
   *  - Runs atomically in one Postgres transaction BEFORE `cursorsFor(deviceId)` so the reconnected node
   *    immediately receives resume cursors and `ensureDeviceSession` can auto-reopen sessions via `engineRef`.
   */
  async adoptSupersededDevices(
    deviceId: string,
    node: NodeHello,
  ): Promise<{ adoptedDeviceIds: string[]; sessionsMoved: number; projectsMoved: number; acceptancesUpdated: number }> {
    const targetKeys = deviceIdentityKeys(node)
    if (targetKeys.length === 0) {
      return { adoptedDeviceIds: [], sessionsMoved: 0, projectsMoved: 0, acceptancesUpdated: 0 }
    }
    const targetKeySet = new Set(targetKeys)
    const isSuper = node.agents.some((a) => a.kind === 'super')

    const rows = (await this.db.query<{ id: string; revoked_at: string | number | null; revoked_reason: string | null; node_hello: NodeHello | null }>(
      `SELECT id, revoked_at, revoked_reason, node_hello FROM devices
        WHERE id <> $1 AND node_hello IS NOT NULL`,
      [deviceId],
    )).rows

    const candidates = rows.filter((row) => {
      if (this.links.has(row.id)) return false
      const candNode = row.node_hello
      if (!candNode) return false
      const candIsSuper = Array.isArray(candNode.agents) && candNode.agents.some((a) => a && a.kind === 'super')
      if (candIsSuper !== isSuper) return false
      const candKeys = deviceIdentityKeys(candNode)
      return candKeys.some((k) => targetKeySet.has(k))
    })

    if (candidates.length === 0) {
      return { adoptedDeviceIds: [], sessionsMoved: 0, projectsMoved: 0, acceptancesUpdated: 0 }
    }

    const now = Date.now()
    const adoptedDeviceIds: string[] = []
    const movedProjectIds = new Set<string>()
    const movedSessionIds = new Set<string>()
    let acceptancesUpdated = 0

    await this.db.tx(async (c) => {
      for (const cand of candidates) {
        const oldId = cand.id
        const rProj = await c.query<{ id: string }>(
          `UPDATE projects SET device_id = $2 WHERE device_id = $1 RETURNING id`,
          [oldId, deviceId],
        )
        for (const r of rProj.rows) movedProjectIds.add(r.id)

        let botProjCount = 0
        if (isSuper) {
          const rBotProj = await c.query<{ id: string }>(
            `UPDATE projects SET bot_device_id = $2 WHERE bot_device_id = $1 RETURNING id`,
            [oldId, deviceId],
          )
          botProjCount = rBotProj.rows.length
          for (const r of rBotProj.rows) movedProjectIds.add(r.id)
        }

        const rSess = await c.query<{ id: string }>(
          `UPDATE sessions SET device_id = $2 WHERE device_id = $1 RETURNING id`,
          [oldId, deviceId],
        )
        for (const r of rSess.rows) movedSessionIds.add(r.id)

        const rDig = await c.query(`UPDATE session_digest_head SET device_id = $2 WHERE device_id = $1`, [oldId, deviceId])
        const rTask = await c.query(`UPDATE tasks SET device_id = $2 WHERE device_id = $1`, [oldId, deviceId])
        const rRem = await c.query(`UPDATE reminders SET device_id = $2 WHERE device_id = $1`, [oldId, deviceId])
        const rSrc = await c.query(`UPDATE information_sources SET device_id = $2 WHERE device_id = $1`, [oldId, deviceId])

        // Migrate Inbox acceptance card file & image deliverables (JSONB arrays) referencing the superseded deviceId.
        const rAccFiles = await c.query(
          `UPDATE acceptances
              SET files = COALESCE(
                    (SELECT jsonb_agg(
                       CASE
                         WHEN jsonb_typeof(t.elem) = 'object' AND t.elem->>'deviceId' = $1
                         THEN jsonb_set(t.elem, '{deviceId}', to_jsonb($2::text), false)
                         ELSE t.elem
                       END
                       ORDER BY t.ord
                     )
                     FROM jsonb_array_elements(files) WITH ORDINALITY AS t(elem, ord)),
                    '[]'::jsonb
                  )
            WHERE jsonb_typeof(files) = 'array'
              AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(files) AS e
                 WHERE jsonb_typeof(e) = 'object' AND e->>'deviceId' = $1
              )`,
          [oldId, deviceId],
        )
        const rAccImages = await c.query(
          `UPDATE acceptances
              SET images = COALESCE(
                    (SELECT jsonb_agg(
                       CASE
                         WHEN jsonb_typeof(t.elem) = 'object' AND t.elem->>'deviceId' = $1
                         THEN jsonb_set(t.elem, '{deviceId}', to_jsonb($2::text), false)
                         ELSE t.elem
                       END
                       ORDER BY t.ord
                     )
                     FROM jsonb_array_elements(images) WITH ORDINALITY AS t(elem, ord)),
                    '[]'::jsonb
                  )
            WHERE jsonb_typeof(images) = 'array'
              AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(images) AS e
                 WHERE jsonb_typeof(e) = 'object' AND e->>'deviceId' = $1
              )`,
          [oldId, deviceId],
        )
        const rPropTarget = await c.query(
          `UPDATE proposals
              SET target = jsonb_set(target, '{deviceId}', to_jsonb($2::text), false)
            WHERE jsonb_typeof(target) = 'object'
              AND target->>'deviceId' = $1`,
          [oldId, deviceId],
        )
        const rBots = await c.query(
          `UPDATE bots SET host_device_id = $2, updated_at = $3 WHERE host_device_id = $1`,
          [oldId, deviceId, now],
        )
        acceptancesUpdated += (rAccFiles.rowCount ?? 0) + (rAccImages.rowCount ?? 0)

        const rPrefIns = await c.query(
          `INSERT INTO agent_preferences (device_id, agent_id, permission_mode, mode_id, model, effort, updated_at)
           SELECT $2, agent_id, permission_mode, mode_id, model, effort, updated_at
             FROM agent_preferences WHERE device_id = $1
           ON CONFLICT (device_id, agent_id) DO NOTHING`,
          [oldId, deviceId],
        )
        const rPrefDel = await c.query(`DELETE FROM agent_preferences WHERE device_id = $1`, [oldId])

        const rTierIns = await c.query(
          `INSERT INTO agent_device_tiers (device_id, agent_id, tier, updated_at, updated_by)
           SELECT $2, agent_id, tier, updated_at, updated_by
             FROM agent_device_tiers WHERE device_id = $1
           ON CONFLICT (device_id, agent_id) DO NOTHING`,
          [oldId, deviceId],
        )
        const rTierDel = await c.query(`DELETE FROM agent_device_tiers WHERE device_id = $1`, [oldId])

        const rDevTierIns = await c.query(
          `INSERT INTO device_agent_tier (device_id, tier, updated_at, updated_by)
           SELECT $2, tier, updated_at, updated_by
             FROM device_agent_tier WHERE device_id = $1
           ON CONFLICT (device_id) DO NOTHING`,
          [oldId, deviceId],
        )
        const rDevTierDel = await c.query(`DELETE FROM device_agent_tier WHERE device_id = $1`, [oldId])

        await c.query(`DELETE FROM leases WHERE device_id = $1`, [oldId])
        await c.query(`DELETE FROM device_presence WHERE device_id = $1`, [oldId])

        let revokedOld = false
        if (cand.revoked_at === null) {
          const rRev = await c.query(
            `UPDATE devices SET revoked_at = $2, revoked_reason = 'superseded_by_reconnected_device'
              WHERE id = $1 AND revoked_at IS NULL`,
            [oldId, now],
          )
          await c.query(
            `UPDATE device_tokens SET revoked_at = $2, revoked_reason = 'superseded_by_reconnected_device'
              WHERE device_id = $1 AND revoked_at IS NULL`,
            [oldId, now],
          )
          revokedOld = (rRev.rowCount ?? 0) > 0
        }

        const movedAnything =
          revokedOld
          || rProj.rows.length > 0
          || botProjCount > 0
          || rSess.rows.length > 0
          || (rDig.rowCount ?? 0) > 0
          || (rTask.rowCount ?? 0) > 0
          || (rRem.rowCount ?? 0) > 0
          || (rSrc.rowCount ?? 0) > 0
          || (rAccFiles.rowCount ?? 0) > 0
          || (rAccImages.rowCount ?? 0) > 0
          || (rPropTarget.rowCount ?? 0) > 0
          || (rBots.rowCount ?? 0) > 0
          || (rPrefIns.rowCount ?? 0) > 0
          || (rPrefDel.rowCount ?? 0) > 0
          || (rTierIns.rowCount ?? 0) > 0
          || (rTierDel.rowCount ?? 0) > 0
          || (rDevTierIns.rowCount ?? 0) > 0
          || (rDevTierDel.rowCount ?? 0) > 0
        if (movedAnything) adoptedDeviceIds.push(oldId)
      }
    })

    // Keep Vault `projects/*/config.md` synchronized with active device_id even if the DB project row was adopted on an earlier version.
    if (!this.shuttingDown && this.projects && (adoptedDeviceIds.length > 0 || movedProjectIds.size > 0)) {
      await this.projects.syncConfigDocsForDevice(deviceId).catch(() => undefined)
    }

    if (adoptedDeviceIds.length === 0) {
      return { adoptedDeviceIds: [], sessionsMoved: 0, projectsMoved: 0, acceptancesUpdated: 0 }
    }

    this.log.info(
      { deviceId, adoptedDeviceIds, sessionsMoved: movedSessionIds.size, projectsMoved: movedProjectIds.size, acceptancesUpdated },
      'adopted superseded device identity on reconnect',
    )

    for (const oldId of adoptedDeviceIds) {
      const g = this.offlineGrace.get(oldId)
      if (g) {
        clearTimeout(g.timer)
        this.offlineGrace.delete(oldId)
        for (const resolve of g.waiters) { try { resolve(false) } catch { /* ignore */ } }
        g.waiters.clear()
      }
      this.presence.delete(oldId)
      this.invalidateCatalogs(oldId)
      if (!this.shuttingDown) {
        this.fanout.publishGlobal({ type: 'device_presence', deviceId: oldId, online: false, at: now })
      }
    }

    if (!this.shuttingDown) {
      for (const projectId of movedProjectIds) {
        this.fanout.publishGlobal({ type: 'project_updated', projectId, at: now })
      }
      if (movedSessionIds.size > 0) {
        const listed = await this.store.list({ deviceId, limit: 100 }).catch(() => ({ sessions: [] as SessionMeta[] }))
        for (const meta of listed.sessions) {
          if (movedSessionIds.has(meta.id)) {
            this.fanout.publish(meta.id, { type: 'meta', session: meta })
          }
        }
      }
    }

    return {
      adoptedDeviceIds,
      sessionsMoved: movedSessionIds.size,
      projectsMoved: movedProjectIds.size,
      acceptancesUpdated,
    }
  }

  // ── hub -> device ────────────────────────────────────────────────────────────────────────────────────────
  async callDevice<M extends MethodName>(deviceId: string, method: M, params: ParamsOf<M>, timeoutMs?: number): Promise<ResultOf<M>> {
    let l = this.links.get(deviceId)
    if ((!l || !l.isOpen) && this.offlineGrace.has(deviceId)) {
      await this.waitForDevice(deviceId)
      l = this.links.get(deviceId)
    }
    if (!l || !l.isOpen) throw new ProtocolError('E_DEVICE_OFFLINE', 'device is not connected', { deviceId })
    return l.call(method, params, timeoutMs)
  }

  /** Resolve declared agent metadata & derived delivery capabilities from the device's latest `node.hello`. */
  async resolveAgentDelivery(deviceId: string | null, agentId: string): Promise<{ decl: AgentDecl | undefined; delivery: AgentDeliveryCapabilities }> {
    if (!deviceId) return { decl: undefined, delivery: deliveryCapabilitiesOf(undefined) }
    const dev = await this.auth.getDevice(deviceId)
    const hello = dev?.node_hello as NodeHello | null | undefined
    const decl = hello?.agents?.find((a) => a.id === agentId)
    return { decl, delivery: deliveryCapabilitiesOf(decl?.capabilities) }
  }

  private interruptUnsupportedError(
    s: SessionRow,
    decl: AgentDecl | undefined,
    delivery: AgentDeliveryCapabilities,
    reason?: string,
  ): ProtocolError {
    const label = decl?.name ?? s.agent_id
    const runtime = decl?.engine?.runtime ?? s.agent_id
    const msg = reason ?? `Agent "${label}" (${runtime}) does not support mid-turn interrupt (steer=false). Use queue (after_turn/when_idle), side-channel ask, or explicit stopAndSend to stop the current turn first.`
    return new ProtocolError('E_INTERRUPT_UNSUPPORTED', msg, {
      sessionId: s.id,
      agentId: s.agent_id,
      runtime,
      steer: false,
      supportedModes: delivery.modes,
      askModes: delivery.askModes,
      fallbackActions: ['queue', 'ask', 'stop_and_send'],
      deliveryCapabilities: delivery as unknown as JsonValue,
      hint: `Agent "${label}" does not support mid-turn interrupt (steer=false). Choose mode="queue" (when="after_turn"/"when_idle"), side-channel ask, or resend with stopAndSend=true to cancel the current turn first.`,
    })
  }

  async deliver(sessionId: string, input: DeliverInput): Promise<DeliverResult & { delivery: 'landed' | 'rejected' }> {
    const s = await this.store.require(sessionId)
    if (s.state === 'archived') throw new ProtocolError('E_CONFLICT', 'session is archived')
    if (s.bot_id && s.executor_kind === 'external-mcp' && this.externalBots) {
      return await this.externalBots.deliverToSession(s, input)
    }
    if (s.project_id) {
      const proj = (await this.db.query<{ device_id: string }>(`SELECT device_id FROM projects WHERE id=$1`, [s.project_id])).rows[0]
      if (proj && proj.device_id !== s.device_id) {
        throw new ProtocolError('E_FORBIDDEN', 'session device does not match project bound device', {
          projectId: s.project_id,
          expectedDeviceId: proj.device_id,
          deviceId: s.device_id,
        })
      }
    }
    if (s.bot_id && this.botRegistry) {
      const regBot = await this.botRegistry.getBot(s.bot_id)
      if (regBot?.status === 'disabled') {
        throw new ProtocolError('E_CONFLICT', 'bot is currently disabled; re-enable it before sending messages', {
          reason: 'bot_disabled',
          botId: regBot.id,
        })
      }
      if (regBot && (regBot.runtimeHealth === 'circuit_open' || regBot.circuitBreaker?.open === true)) {
        throw new ProtocolError(
          'E_BOT_CIRCUIT_OPEN',
          regBot.circuitBreaker?.reason ?? 'Bot executor circuit breaker is open due to capability loss or mid-run disconnect; switch back to the server default executor',
          {
            botId: regBot.id,
            circuitBreaker: (regBot.circuitBreaker ?? { open: true, code: 'E_BOT_CIRCUIT_OPEN', reason: 'runtime capability loss', triggeredAt: Date.now(), fallbackAvailable: true }) as unknown as JsonValue,
          },
        )
      }
    }
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    await this.ensureDeviceOnline(s.device_id)
    const { decl, delivery: deliveryCaps } = await this.resolveAgentDelivery(s.device_id, s.agent_id)
    // Defense-in-depth: reject explicit interrupt on a running non-steer agent before touching the device or ledger,
    // so older/remote nodes can never silently queue or silently cancel the active turn.
    if (input.when === 'interrupt' && input.stopAndSend !== true && decl?.capabilities.steer === false && (s.state === 'running' || s.state === 'waiting_user')) {
      throw this.interruptUnsupportedError(s, decl, deliveryCaps)
    }
    if (input.attachments?.length && this.attachments) {
      await this.attachments.verifyAndPin(sessionId, input.attachments)
    }
    const inputId = input.inputId ?? randomUUID()
    const cmid = input.clientMessageId ?? inputId
    const params: DeliverParams = {
      sessionId,
      inputId,
      text: input.text,
      when: input.when,
      ...(input.stopAndSend === true ? { stopAndSend: true } : {}),
      ...(input.attachments ? { attachments: input.attachments } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.preview !== undefined && input.preview.trim() !== '' ? { preview: input.preview.trim().slice(0, 400) } : {}),
      ...(input.hidden === true ? { hidden: true } : {}),
      clientMessageId: cmid,
    }
    const ph = createHash('sha256').update(JSON.stringify({
      t: input.text,
      w: input.when,
      ...(input.stopAndSend === true ? { s: true } : {}),
      a: input.attachments ?? null,
      o: input.origin ?? null,
      ...(input.preview !== undefined && input.preview.trim() !== '' ? { p: input.preview.trim().slice(0, 400) } : {}),
      ...(input.hidden === true ? { h: true } : {}),
      i: input.inputId ?? null,
    })).digest('hex')
    const now = Date.now()

    // ledger: insert-or-read (store full delivery payload so queued items survive lossless server <-> local mode switches)
    const deliveryPayload = {
      text: input.text,
      when: input.when,
      ...(input.attachments ? { attachments: input.attachments } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.preview !== undefined && input.preview.trim() !== '' ? { preview: input.preview.trim().slice(0, 400) } : {}),
      ...(input.hidden === true ? { hidden: true } : {}),
    }
    const ins = await this.db.query(
      `INSERT INTO deliveries(session_id, client_message_id, input_id, params_hash, status, payload, created_at, updated_at) VALUES ($1,$2,$3,$4,'sending',$5::jsonb,$6,$6) ON CONFLICT DO NOTHING`, [sessionId, cmid, inputId, ph, JSON.stringify(deliveryPayload), now])
    if ((ins.rowCount ?? 0) === 0) {
      const ex = (await this.db.query<{ input_id: string; params_hash: string; status: string; result: DeliverResult | null }>(`SELECT input_id, params_hash, status, result FROM deliveries WHERE session_id=$1 AND client_message_id=$2`, [sessionId, cmid])).rows[0]
      if (!ex) throw new ProtocolError('E_INTERNAL', 'delivery ledger race')
      if (ex.params_hash !== ph) throw new ProtocolError('E_CONFLICT', 'clientMessageId reused with different content')
      if ((ex.status === 'landed' || ex.status === 'rejected') && ex.result) return { ...ex.result, delivery: ex.status }
      if (ex.status === 'unknown') throw new ProtocolError('E_OUTCOME_UNKNOWN', 'an earlier attempt with this clientMessageId has an unknown outcome; verify, then send with a new clientMessageId')
      if (ex.status === 'sending') throw new ProtocolError('E_CONFLICT', 'a delivery with this clientMessageId is still in flight')
      // status 'failed' = provably not executed => safe to retry with the original inputId
      params.inputId = ex.input_id
      const up = await this.db.query(`UPDATE deliveries SET status='sending', updated_at=$3 WHERE session_id=$1 AND client_message_id=$2 AND status='failed'`, [sessionId, cmid, now])
      if ((up.rowCount ?? 0) === 0) throw new ProtocolError('E_CONFLICT', 'a delivery with this clientMessageId is still in flight')
    } else if (s.queued_count >= QUEUE_LIMIT && input.when !== 'interrupt') {
      await this.db.query(`UPDATE deliveries SET status='failed', updated_at=$3 WHERE session_id=$1 AND client_message_id=$2`, [sessionId, cmid, Date.now()])
      throw new ProtocolError('E_INPUT_REJECTED', 'message queue is full', { code: 'queue_full', limit: QUEUE_LIMIT })
    }

    try {
      // Batch 3 Rule #5: never silently deliver messages to a Bot whose executor circuit breaker is open or that is disabled!
      if (s.bot_id && this.botRegistry) {
        const regBot = await this.botRegistry.getBot(s.bot_id)
        if (regBot?.status === 'disabled') {
          await this.db.query(`UPDATE deliveries SET status='rejected', updated_at=$3 WHERE session_id=$1 AND client_message_id=$2`, [sessionId, cmid, Date.now()])
          throw new ProtocolError('E_CONFLICT', 'bot is currently disabled; re-enable it before sending messages', {
            reason: 'bot_disabled',
            botId: regBot.id,
          })
        }
        if (regBot && (regBot.runtimeHealth === 'circuit_open' || regBot.circuitBreaker?.open === true)) {
          await this.db.query(`UPDATE deliveries SET status='rejected', updated_at=$3 WHERE session_id=$1 AND client_message_id=$2`, [sessionId, cmid, Date.now()])
          throw new ProtocolError(
            'E_BOT_CIRCUIT_OPEN',
            regBot.circuitBreaker?.reason ?? 'Bot executor circuit breaker is open due to capability loss; switch back to the server default executor',
            {
              botId: regBot.id,
              circuitBreaker: (regBot.circuitBreaker ?? { open: true, code: 'E_BOT_CIRCUIT_OPEN', reason: 'runtime capability loss', triggeredAt: Date.now(), fallbackAvailable: true }) as unknown as JsonValue,
            },
          )
        }
      }

      let preparedReceiptId: string | undefined
      let pendingInjectionState: { contractHash: string; sectionHashes: Record<string, string> } | undefined
      if (s.bot_id && s.executor_kind && s.executor_kind !== 'dsh-builtin' && this.botInjection) {
        const prevInj = this.hubInjectionState.get(sessionId) ?? { sectionHashes: {} }
        const bundle = await this.botInjection.prepare(
          s.bot_id,
          {
            sessionId,
            turn: Number(s.turn_count) + 1,
            executionMode: s.execution_mode ?? undefined,
            executorKind: s.executor_kind,
            clientState: {
              ...(prevInj.contractHash ? { contractHash: prevInj.contractHash } : {}),
              sectionHashes: prevInj.sectionHashes,
            },
          },
          { kind: 'admin' },
        )
        preparedReceiptId = bundle.receiptId
        const nextHashes: Record<string, string> = { ...prevInj.sectionHashes }
        for (const delta of bundle.contextDeltas) nextHashes[delta.kind] = delta.hash
        pendingInjectionState = { contractHash: bundle.contract.hash, sectionHashes: nextHashes }
        const envelopeSections = [
          ...(bundle.contract.changed ? [{ kind: 'contract', sourceKind: 'anywhere-contract', text: bundle.contract.text }] : []),
          ...bundle.contextDeltas.map((d) => ({ kind: d.kind, sourceKind: d.sourceKind, text: d.text })),
        ]
        // Always attach `contextEnvelope` on every non-DSH turn (even when `sections` is empty on subsequent turns)
        // so the executor ALWAYS executes pre-turn live capability introspection and submits a verifiable receipt!
        params.contextEnvelope = {
          receiptId: bundle.receiptId,
          botId: bundle.botId,
          bundleHash: bundle.bundleHash,
          contractHash: bundle.contract.hash,
          sections: envelopeSections,
          expectedTools: bundle.toolSurface.allowedTools,
          ...(bundle.toolSurface.expectedMemoryTools ? { expectedMemoryTools: bundle.toolSurface.expectedMemoryTools } : {}),
        }
      }
      const res = await this.sendToDevice(s, params)
      let driftReport: import('@anywhereai/protocol').InjectionDriftReport | undefined
      if (preparedReceiptId && s.bot_id && res.injectionAck && this.botInjection) {
        driftReport = await this.botInjection.ack(
          s.bot_id,
          {
            ...res.injectionAck,
            sessionId,
            ...(s.executor_kind ? { executorKind: s.executor_kind } : {}),
            ...(s.execution_mode ? { executionMode: s.execution_mode } : {}),
          },
          { kind: 'admin' },
          { tripBreakerOnCapabilityLoss: s.executor_kind === 'local-cli' || s.executor_kind === 'acp' },
        ).catch((err: unknown) => {
          this.log.warn({ sessionId, botId: s.bot_id, err: err instanceof Error ? err.message : String(err) }, 'hub-side injection ack failed')
          return undefined
        })
      }
      if (s.bot_id && (driftReport?.circuitTripped === true || (res.landed === 'rejected' && res.code === 'E_BOT_CIRCUIT_OPEN'))) {
        // Ensure the crippled executor stops immediately while keeping queued messages intact for lossless fallback!
        if (res.landed !== 'rejected' && s.device_id && this.isOnline(s.device_id)) {
          await this.callDevice(s.device_id, 'node.session.stop', {
            sessionId,
            dropQueue: false,
            reason: 'bot_circuit_breaker',
          }).catch(() => undefined)
        }
        let breaker = driftReport?.circuitBreaker ?? null
        if (!breaker && this.botRegistry) {
          breaker = await this.botRegistry.tripCircuitBreaker(s.bot_id, {
            code: 'E_BOT_CIRCUIT_OPEN',
            reason: res.reason ?? driftReport?.summary ?? 'Bot executor lost mandatory capabilities at runtime',
            ...(preparedReceiptId ? { receiptId: preparedReceiptId } : {}),
          })
        }
        await this.store.append(null, sessionId, [{
          sessionId,
          agentPath: [],
          kind: 'notice',
          tone: 'error',
          code: 'E_BOT_CIRCUIT_OPEN',
          text: `执行器能力缺失已触发熔断：${breaker?.reason ?? driftReport?.summary ?? res.reason ?? 'MCP 工具或上下文注入校验失败'}。已停止本次执行以防降级为普通聊天，请点击「一键切回服务端默认执行器」无损恢复。`,
          receivedAt: Date.now(),
        }]).catch(() => undefined)
        await this.db.query(`UPDATE deliveries SET status='rejected', result=$3, updated_at=$4 WHERE session_id=$1 AND client_message_id=$2`, [sessionId, cmid, JSON.stringify(res), Date.now()])
        throw new ProtocolError('E_BOT_CIRCUIT_OPEN', breaker?.reason ?? driftReport?.summary ?? res.reason ?? 'Bot executor circuit breaker tripped', {
          botId: s.bot_id,
          ...(breaker ? { circuitBreaker: breaker as unknown as JsonValue } : {}),
          ...(driftReport ? { driftReport: driftReport as unknown as JsonValue } : {}),
        })
      }
      if (pendingInjectionState && res.landed !== 'rejected') {
        this.hubInjectionState.set(sessionId, pendingInjectionState)
        if (this.hubInjectionState.size > 2_000) this.hubInjectionState.clear()
      }
      if (res.landed === 'rejected' && res.code === 'E_INTERRUPT_UNSUPPORTED') {
        await this.db.query(`UPDATE deliveries SET status='failed', updated_at=$3 WHERE session_id=$1 AND client_message_id=$2`, [sessionId, cmid, Date.now()])
        throw this.interruptUnsupportedError(s, decl, deliveryCaps, res.reason)
      }
      const inferredMode: DeliveryMode | undefined = res.mode
        ?? (input.when === 'interrupt' || res.landed === 'steer'
          ? 'interrupt'
          : (input.when === 'after_turn' || input.when === 'when_idle' || res.landed === 'queue')
            ? 'queue'
            : undefined)
      const enriched: DeliverResult = {
        ...res,
        ...(inferredMode ? { mode: inferredMode } : {}),
        ...(res.supportedModes ? {} : { supportedModes: deliveryCaps.modes }),
      }
      const status = enriched.landed === 'rejected' ? 'rejected' : 'landed'
      await this.db.query(`UPDATE deliveries SET status=$3, result=$4, updated_at=$5 WHERE session_id=$1 AND client_message_id=$2`, [sessionId, cmid, status, JSON.stringify(enriched), Date.now()])
      return { ...enriched, delivery: status }
    } catch (e) {
      const unknown = e instanceof ProtocolError && e.code === 'E_OUTCOME_UNKNOWN'
      // E_DEVICE_OFFLINE from callDevice/send => nothing was written => retryable; an explicit device error => not executed.
      await this.db.query(`UPDATE deliveries SET status=$3, updated_at=$4 WHERE session_id=$1 AND client_message_id=$2`, [sessionId, cmid, unknown ? 'unknown' : 'failed', Date.now()])
      if (
        s.bot_id
        && (s.executor_kind === 'local-cli' || s.executor_kind === 'acp')
        && e instanceof ProtocolError
        && e.code !== 'E_BOT_CIRCUIT_OPEN'
        && (
          e.code === 'E_DEVICE_OFFLINE'
          || e.code === 'E_OUTCOME_UNKNOWN'
          || e.code === 'E_AGENT_UNAVAILABLE'
          || e.code === 'E_UNAUTHENTICATED'
          || e.code === 'E_CAPABILITY_UNSUPPORTED'
        )
      ) {
        const detailStr = e.details ? JSON.stringify(e.details) : ''
        const causeCode = e.code === 'E_CAPABILITY_UNSUPPORTED' && detailStr.includes('executor_not_authenticated')
          ? 'E_UNAUTHENTICATED'
          : e.code
        await this.tripBotCircuitBreakerForRuntimeFailure(s.bot_id, sessionId, causeCode, e.message).catch(() => undefined)
      }
      throw e
    }
  }

  /**
   * `node.session.send`, with the one allowed repair: the device no longer knows the session (its own session file was lost / it was reinstalled) while
   * the hub still has the durable row. Re-open it once through `engineRef` and retry the SAME inputId (idempotent on the device), then give up
   * (bugfix-contract §3.6). Any other error is passed through untouched.
   */
  private async sendToDevice(s: SessionRow, params: DeliverParams): Promise<DeliverResult> {
    const deviceId = s.device_id as string
    try {
      return await this.callDevice(deviceId, 'node.session.send', params)
    } catch (e) {
      if (!(e instanceof ProtocolError) || e.code !== 'E_SESSION_NOT_FOUND') throw e
      this.log.warn({ sessionId: s.id, deviceId }, 'device lost or has not yet opened the session; reopening it once before retrying the delivery')
      await this.ensureDeviceSession(s.id, { forceOpen: true })
      return await this.callDevice(deviceId, 'node.session.send', params)
    }
  }

  /**
   * Make sure the device really holds the session the hub knows about (bugfix-contract §3.5/§3.6). Idempotent: it first asks the device for its own
   * session list and only re-opens (`node.session.open` with the existing id) when the session is missing there (or when `forceOpen` is set after
   * `E_SESSION_NOT_FOUND`, e.g. for auto-synced `dev:` sessions that appear in `node.session.list` before being adopted into `recs`).
   */
  async ensureDeviceSession(sessionId: string, opts: { forceOpen?: boolean } = {}): Promise<void> {
    const s = await this.store.require(sessionId)
    const deviceId = s.device_id
    if (!deviceId) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    await this.ensureDeviceOnline(deviceId)
    if (!opts.forceOpen) {
      let listed: ResultOf<'node.session.list'>
      try {
        listed = await this.callDevice(deviceId, 'node.session.list', { agentId: s.agent_id, limit: 200 })
      } catch (e) {
        // an older node cannot list its sessions; without evidence of a loss we must not re-open on every call (that would reset the engine session)
        if (e instanceof ProtocolError && e.code === 'E_UNSUPPORTED_METHOD') { this.log.debug({ sessionId, deviceId }, 'node cannot list sessions; skipping the ensure check'); return }
        throw e
      }
      if (listed.sessions.some((x) => x.id === s.id)) return
    }
    const digestNextTurn = (await this.db.query<{ next_turn: number | null }>(
      `SELECT MAX(
                GREATEST(
                  turn,
                  CASE WHEN turn = 0 AND (turn_ref->>'compacted') = 'true'
                       THEN COALESCE((turn_ref->>'toTurn')::int, 0)
                       ELSE turn END
                )
              ) + 1 AS next_turn
         FROM session_digest_entry
        WHERE session_id=$1`,
      [s.id],
    )).rows[0]?.next_turn ?? 0
    const knownTurnCount = Math.max(Number(s.turn_count) || 0, Number(digestNextTurn) || 0)
    const permissionMode = s.permission_mode ?? (s.started_by === 'device' ? 'write' : s.writes ? 'write' : 'read')
    const botRecord = s.bot_id && this.botRegistry
      ? await this.botRegistry.getBot(s.bot_id).catch(() => undefined)
      : undefined
    const botRuntime = s.bot_id && (s.executor_kind === 'local-cli' || s.executor_kind === 'acp')
      ? await this.buildBotRuntimeOpenConfig(s.bot_id, deviceId)
      : undefined
    // Never forward a previous DSH default model (`dsh-default`) into a switched isolated CLI/ACP executor,
    // while still honoring an explicit per-executor auth model or user-chosen CLI/ACP model & effort.
    const nonDshModel = (m: string | null | undefined): string | undefined => {
      const v = m?.trim()
      if (!v || v === 'dsh-default') return undefined
      return v
    }
    const effectiveModel = botRuntime
      ? (botRuntime.providerAuth?.model ?? nonDshModel(s.model) ?? nonDshModel(botRecord?.model))
      : (s.model ?? botRecord?.model ?? undefined)
    const effectiveEffort = s.effort ?? botRecord?.effort ?? undefined
    const openPayload = {
      agentId: s.agent_id, mode: (s.engine_ref ? 'resume' : 'new') as 'resume' | 'new', sessionId: s.id, writes: permissionMode !== 'read', permissionMode,
      ...(s.cwd ? { cwd: s.cwd } : {}), ...(s.title ? { title: s.title } : {}), ...(s.engine_ref ? { engineRef: s.engine_ref } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}), ...(effectiveEffort ? { effort: effectiveEffort } : {}),
      ...(typeof s.plan_mode === 'boolean' ? { planMode: s.plan_mode } : {}),
      ...(s.mode_id ? { modeId: s.mode_id } : {}),
      ...(knownTurnCount > 0 ? { turnCount: knownTurnCount } : {}),
      // A worker session must be re-opened as a worker: falling back to the Bot's permanent conversation would mix the
      // window content into the monitor bot's main chat.
      ...(s.worker === true ? { worker: true } : {}),
      ...(botRuntime ? { botRuntime } : {}),
    }
    let res: ResultOf<'node.session.open'>
    try {
      res = await this.callDevice(deviceId, 'node.session.open', openPayload)
    } catch (e) {
      if (s.cwd && s.started_by === 'device' && e instanceof ProtocolError && (e.code === 'E_VALIDATION' || e.code === 'E_FORBIDDEN')) {
        const { cwd: _droppedCwd, ...withoutCwd } = openPayload
        res = await this.callDevice(deviceId, 'node.session.open', withoutCwd)
      } else {
        throw e
      }
    }
    await this.store.upsertSession(deviceId, {
      ...res.session,
      writes: res.session.writes ?? s.writes,
      permissionMode: res.session.permissionMode ?? permissionMode,
      ...(res.session.planMode === undefined && typeof s.plan_mode === 'boolean' ? { planMode: s.plan_mode } : {}),
      ...(res.session.modeId === undefined && s.mode_id ? { modeId: s.mode_id } : {}),
    })
  }

  /**
   * Open a session on a device. For a write session the device lease is acquired FIRST (the device is the final arbiter; the hub's lease rows are a
   * mirror that is reconciled to what the device granted). A refusal surfaces as E_WRITE_LEASE_TAKEN (holder info when the device sends it) and no
   * session is created; an unanswered acquire is E_OUTCOME_UNKNOWN (best-effort release is attempted so a half-granted lease does not linger).
   */
  async openSession(input: OpenSessionInput): Promise<{ session: SessionMeta }> {
    let resolvedDeviceId = input.deviceId
    let resolvedAgentId = input.agentId
    if (input.projectId !== undefined) {
      const proj = (await this.db.query<{
        id: string; status: string; device_id: string; root_path: string
        default_agent_id: string | null; default_permission: 'read' | 'write' | 'full'; default_model: string | null; default_effort: string | null
      }>(
        `SELECT id, status, device_id, root_path, default_agent_id, default_permission, default_model, default_effort FROM projects WHERE id=$1`,
        [input.projectId],
      )).rows[0]
      if (!proj) throw new ProtocolError('E_NOT_FOUND', 'project not found', { projectId: input.projectId })
      if (proj.status === 'archived') throw new ProtocolError('E_CONFLICT', 'project is archived', { projectId: input.projectId })
      if (input.deviceId !== undefined && input.deviceId !== proj.device_id) {
        throw new ProtocolError('E_FORBIDDEN', 'project sessions are locked to the project device', {
          projectId: proj.id,
          expectedDeviceId: proj.device_id,
          deviceId: input.deviceId,
        })
      }
      resolvedDeviceId = proj.device_id
      resolvedAgentId = resolvedAgentId ?? proj.default_agent_id ?? undefined
    }
    if (!resolvedDeviceId) throw new ProtocolError('E_VALIDATION', 'deviceId or projectId is required')
    if (!resolvedAgentId) throw new ProtocolError('E_VALIDATION', 'agentId is required')
    return this.openLanes.run(`${resolvedDeviceId}:${resolvedAgentId}`, () => this.openSessionOnce({ ...input, deviceId: resolvedDeviceId, agentId: resolvedAgentId }))
  }

  private async openSessionOnce(input: OpenSessionInput & { deviceId: string; agentId: string }): Promise<{ session: SessionMeta }> {
    let lockedProject: {
      id: string; device_id: string; root_path: string
      default_agent_id: string | null; default_permission: 'read' | 'write' | 'full'; default_mode_id: string | null
      default_model: string | null; default_effort: string | null
    } | undefined
    if (input.projectId !== undefined) {
      const proj = (await this.db.query<{
        id: string; status: string; device_id: string; root_path: string
        default_agent_id: string | null; default_permission: 'read' | 'write' | 'full'; default_mode_id: string | null
        default_model: string | null; default_effort: string | null
      }>(
        `SELECT id, status, device_id, root_path, default_agent_id, default_permission, default_mode_id, default_model, default_effort FROM projects WHERE id=$1`,
        [input.projectId],
      )).rows[0]
      if (!proj) throw new ProtocolError('E_NOT_FOUND', 'project not found', { projectId: input.projectId })
      if (proj.status === 'archived') throw new ProtocolError('E_CONFLICT', 'project is archived', { projectId: input.projectId })
      if (input.deviceId !== proj.device_id) {
        throw new ProtocolError('E_FORBIDDEN', 'project sessions are locked to the project device', {
          projectId: proj.id,
          expectedDeviceId: proj.device_id,
          deviceId: input.deviceId,
        })
      }
      if (input.noProject === true) {
        throw new ProtocolError('E_VALIDATION', 'noProject cannot be true when projectId is set')
      }
      if (input.cwd !== undefined) {
        const normCwd = normalizeProjectPath(input.cwd)
        if (!isPathWithinRoot(normCwd, proj.root_path)) {
          throw new ProtocolError('E_FORBIDDEN', 'cwd must be inside project root_path', {
            projectId: proj.id,
            rootPath: proj.root_path,
            cwd: input.cwd,
          })
        }
        input = { ...input, cwd: normCwd }
      } else {
        input = { ...input, cwd: proj.root_path }
      }
      lockedProject = proj
    }
    const dev = await this.auth.getDevice(input.deviceId)
    if (!dev || dev.revoked_at !== null) throw new ProtocolError('E_NOT_FOUND', 'device not found')
    await this.ensureDeviceOnline(input.deviceId)
    const hello=dev.node_hello as NodeHello|undefined
    const decl=hello?.agents?.find(a=>a.id===input.agentId)
    if(!decl)throw new ProtocolError('E_NO_AGENT','agent is not advertised by this device')
    if (lockedProject && isSingleSessionKind(decl.kind)) {
      throw new ProtocolError('E_FORBIDDEN', 'single-session bots cannot be opened as project execution sessions', {
        agentId: input.agentId,
        kind: decl.kind,
      })
    }
    // Client-minted ids are only for the draft page's optimistic open. Reject a malformed or already-bound id BEFORE
    // touching the device/lease; a same-owner retry is idempotent (the server may have committed the first attempt even
    // when its HTTP response was lost), while a collision with another session is a hard conflict.
    if (input.sessionId !== undefined) {
      if (!/^ses_[A-Za-z0-9_-]{8,120}$/.test(input.sessionId)) {
        throw new ProtocolError('E_VALIDATION', 'sessionId must look like ses_<8..120 url-safe chars>')
      }
      const existing = await this.store.getMeta(input.sessionId)
      if (existing) {
        if (input.mode === 'new') {
          if (existing.deviceId === input.deviceId && existing.agentId === input.agentId && existing.state !== 'archived') return { session: existing }
          throw new ProtocolError('E_CONFLICT', 'session id already exists', { sessionId: input.sessionId })
        }
        if (existing.deviceId !== input.deviceId || existing.agentId !== input.agentId || existing.state === 'archived') {
          throw new ProtocolError('E_CONFLICT', 'session id belongs to another device/agent or is archived', { sessionId: input.sessionId })
        }
      }
    }
    // A worker session is an EXTRA conversation, so it must never be single-session: it is allowed for `server-bot`
    // agents (the built-in monitor bot) only, and skips the "one permanent conversation" branch below.
    if (input.worker === true && decl.kind !== 'server-bot') {
      throw new ProtocolError('E_VALIDATION', 'worker sessions are only available to a server-bot agent', { agentId: input.agentId, kind: decl.kind })
    }
    if(isSingleSessionKind(decl.kind) && input.worker !== true){
      // One permanent conversation per single-session agent (chief `super`, every user-created `server-bot`): return the
      // existing row, but make sure the device still has it (its state file may have been lost); re-open it when it is
      // gone so a fresh/renamed device can still be talked to without manual repair (bugfix-contract §3.5, bot §4.3).
      const existing=await this.singleSessionRow(input.deviceId, input.agentId)
      if(existing){
        await this.ensureDeviceSession(existing)
        return { session: (await this.store.getMeta(existing))! }
      }
    }
    // A Bot's platform session is bound to that Bot: pass its id as `engineRef` so the runtime re-binds the existing
    // Bot instead of minting a fresh one (single-session kinds only; CLI agents keep their own engineRef semantics).
    const botEngineRef = decl.kind === 'server-bot' ? (input.engineRef ?? input.agentId) : undefined
    if (botEngineRef !== undefined) input = { ...input, engineRef: botEngineRef }
    const callerExplicitPermissionMode = input.permissionMode
    const callerExplicitModel = input.model
    const callerExplicitEffort = input.effort
    const callerExplicitModeId = input.modeId
    const agentPref = input.mode === 'new' && input.worker !== true
      ? await this.agentPreferences.get(input.deviceId, input.agentId)
      : null
    const defaultCwd=hello?.workspaceDefaults?.cwd??hello?.paths?.workspace?.path
    const effectiveCwd = input.noProject ? defaultCwd : input.cwd ?? defaultCwd
    const inheritedPermission = lockedProject?.default_permission ?? agentPref?.permissionMode ?? decl.defaultPermission ?? hello?.workspaceDefaults?.permissionMode ?? 'full'
    const explicitPermission = input.permissionMode !== undefined || input.writes === false
    let permissionMode = input.permissionMode ?? (
      input.writes === false
        ? 'read'
        : input.writes === true
          ? (inheritedPermission === 'read' ? 'write' : inheritedPermission)
          : inheritedPermission
    )
    if (!explicitPermission && input.writes !== true && !effectiveCwd && permissionMode !== 'read') {
      permissionMode = 'read'
    }
    const matchesProjectDefaultAgent = Boolean(
      lockedProject && (!lockedProject.default_agent_id || input.agentId === lockedProject.default_agent_id),
    )
    const projectModel = input.mode === 'new' && matchesProjectDefaultAgent ? lockedProject?.default_model ?? undefined : undefined
    const projectEffort = input.mode === 'new' && matchesProjectDefaultAgent ? lockedProject?.default_effort ?? undefined : undefined
    const model = input.model ?? projectModel ?? agentPref?.model
    const explicitOrProjectModel = input.model ?? projectModel
    const modelChangedFromPref = explicitOrProjectModel !== undefined && agentPref?.model !== undefined && explicitOrProjectModel !== agentPref.model
    const effort = input.effort ?? projectEffort ?? (!modelChangedFromPref ? agentPref?.effort : undefined)
    const modeId =
      input.modeId ??
      (input.mode === 'new' &&
      matchesProjectDefaultAgent &&
      lockedProject?.default_mode_id &&
      permissionMode === lockedProject.default_permission
        ? lockedProject.default_mode_id
        : (!lockedProject &&
           !explicitPermission &&
           input.planMode === undefined &&
           agentPref?.modeId &&
           (agentPref.permissionMode === undefined || agentPref.permissionMode === permissionMode)
          ? agentPref.modeId
          : undefined))
    input = {
      ...input,
      cwd: effectiveCwd,
      permissionMode,
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(modeId !== undefined ? { modeId, ...(modeId === 'plan' && input.planMode === undefined ? { planMode: true } : {}) } : {}),
    }
    const writes = permissionMode!=='read'
    if (writes && !input.cwd) throw new ProtocolError('E_VALIDATION', 'a write session needs a cwd')
    const sessionId = input.sessionId ?? newId('ses')
    if (writes) {
      try { await this.callDevice(input.deviceId, 'node.lease.acquire', { cwd: input.cwd as string, sessionId }) }
      catch (e) {
        if (e instanceof ProtocolError && e.code === 'E_WRITE_LEASE_TAKEN') {
          const h = LeaseTakenDetailsSchema.safeParse(e.details)
          throw new ProtocolError('E_WRITE_LEASE_TAKEN', 'the device refused the write lease: the directory already has a writer', h.success ? { holder: { sessionId: h.data.holder.sessionId, ...(h.data.holder.title ? { title: h.data.holder.title } : {}), ...(h.data.holder.leaseId ? { leaseId: h.data.holder.leaseId } : {}) } } : undefined)
        }
        if (e instanceof ProtocolError && e.code === 'E_OUTCOME_UNKNOWN') await this.releaseOnDevice(input.deviceId, sessionId, 'manual')
        throw e
      }
    }
    const mirror = { acquire: (c: Parameters<typeof leases.acquire>[0], d: string, cwd: string, sid: string, title: string) => leases.acquire(c, d, cwd, sid, title, Date.now(), true), release: leases.release }
    let deviceSessionOpened = false
    let sessionPersisted = false
    try {
      const res = await this.callDevice(input.deviceId, 'node.session.open', {
        agentId: input.agentId, mode: input.mode, writes, permissionMode, sessionId, ...(input.noProject === undefined ? {} : {noProject:input.noProject}),
        ...(input.cwd ? { cwd: input.cwd } : {}), ...(input.title ? { title: input.title } : {}), ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.engineRef ? { engineRef: input.engineRef } : {}), startedBy: input.startedBy ?? 'you',
        ...(input.model ? { model: input.model } : {}), ...(input.effort ? { effort: input.effort } : {}),
        ...(input.planMode !== undefined ? { planMode: input.planMode } : {}),
        ...(input.modeId !== undefined ? { modeId: input.modeId } : {}),
        ...(input.worker === true ? { worker: true } : {}),
      })
      if (res.session.id !== sessionId) throw new ProtocolError('E_INTERNAL', 'device opened a different session id than requested', { expected: sessionId })
      deviceSessionOpened = true
      const meta: SessionMeta = { ...res.session, writes, permissionMode, ...(input.worker === true ? { worker: true } : {}), ...(input.engineRef && !res.session.engineRef ? { engineRef: input.engineRef } : {}), ...(input.cwd && !res.session.cwd ? { cwd: input.cwd } : {}),
        ...(input.model ? { model: input.model } : {}), ...(input.effort ? { effort: input.effort } : {}),
        ...(res.session.planMode === undefined && input.planMode !== undefined ? { planMode: input.planMode } : {}),
        ...(res.session.modeId === undefined && input.modeId !== undefined ? { modeId: input.modeId } : {}),
        ...(input.privacy ? { privacy: input.privacy } : {}),
        ...(input.title ? { titleSource: (input.startedBy === 'device' && input.mode === 'attach' ? 'engine' : 'user') as 'engine' | 'user' } : {}) }
      let projectOverride: { projectId: string | null; pin: 'auto' | 'manual' | 'detached' } | undefined
      if (lockedProject) {
        const activeOnDevice = (await this.db.query<{ id: string; root_path: string }>(
          `SELECT id, root_path FROM projects WHERE device_id=$1 AND status <> 'archived'`,
          [input.deviceId],
        )).rows
        const finalCwd = res.session.cwd ?? input.cwd
        const deepest = finalCwd ? pickDeepestProject(activeOnDevice, finalCwd) : undefined
        projectOverride = {
          projectId: lockedProject.id,
          pin: deepest && deepest.id === lockedProject.id ? 'auto' : 'manual',
        }
      }
      const saved = await this.store.upsertSession(input.deviceId, meta, mirror, undefined, projectOverride)
      sessionPersisted = true
      if (isSingleSessionKind(decl.kind) && input.worker !== true && this.botRegistry) {
        const regId = decl.kind === 'super' ? 'chief' : input.agentId
        await this.botRegistry.bindPrimarySession(regId, saved.id, input.deviceId, input.agentId).catch(() => undefined)
      }
      if (input.persistPreferences === true && input.mode === 'new' && input.worker !== true) {
        const prefPatch: AgentPreferencePatch = {}
        const echoesProjectPerm = Boolean(lockedProject && callerExplicitPermissionMode === lockedProject.default_permission)
        const echoesProjectMode = Boolean(lockedProject && matchesProjectDefaultAgent && callerExplicitModeId !== undefined && callerExplicitModeId === lockedProject.default_mode_id)
        const echoesProjectModel = Boolean(lockedProject && matchesProjectDefaultAgent && callerExplicitModel !== undefined && callerExplicitModel === lockedProject.default_model)
        const echoesProjectEffort = Boolean(lockedProject && matchesProjectDefaultAgent && callerExplicitEffort !== undefined && callerExplicitEffort === lockedProject.default_effort)
        if (decl.kind !== 'super') {
          if (callerExplicitPermissionMode !== undefined && !echoesProjectPerm) {
            prefPatch.permissionMode = saved.permissionMode ?? callerExplicitPermissionMode
          }
          if (callerExplicitModeId !== undefined && !echoesProjectMode) {
            prefPatch.modeId = saved.modeId ?? callerExplicitModeId
            if (prefPatch.permissionMode === undefined && !echoesProjectPerm && saved.permissionMode) {
              prefPatch.permissionMode = saved.permissionMode
            }
          } else if (prefPatch.permissionMode !== undefined) {
            prefPatch.modeId = saved.modeId ?? null
          }
        }
        if (callerExplicitModel !== undefined && !echoesProjectModel) {
          prefPatch.model = saved.model ?? callerExplicitModel
        }
        if (callerExplicitEffort !== undefined && !echoesProjectEffort) {
          prefPatch.effort = saved.effort ?? callerExplicitEffort
        }
        await this.persistAgentPreferences(input.deviceId, input.agentId, prefPatch)
      }
      this.analytics?.recordSessionLifecycle({
        eventType: 'session.opened',
        actorKind: input.startedBy === 'chief' ? 'chief' : input.startedBy === 'you' ? 'user' : 'system',
        sessionId: saved.id,
        deviceId: input.deviceId,
        agentId: input.agentId,
        taskId: input.taskId,
        payload: { mode: input.mode, writes, permissionMode, worker: input.worker === true, model: input.model ?? null, effort: input.effort ?? null },
      })
      return { session: saved }
    } catch (e) {
      if (deviceSessionOpened && !sessionPersisted && this.isOnline(input.deviceId)) {
        await this.callDevice(input.deviceId, 'node.session.archive', { sessionId }).catch(() => undefined)
      }
      // outcome unknown: the session may exist on the device, so keep its lease; otherwise nothing was created and the lease must not linger
      if (writes && !(e instanceof ProtocolError && e.code === 'E_OUTCOME_UNKNOWN')) await this.releaseOnDevice(input.deviceId, sessionId, 'manual')
      throw e
    } finally {
      if (writes && deviceSessionOpened && !sessionPersisted) {
        await this.db.tx((c) => mirror.release(c, sessionId, 'manual')).catch(() => undefined)
      }
    }
  }

  /**
   * `PATCH /api/v1/sessions/:id` (bugfix-contract §3.2): the title is hub-owned (no device call), every other attribute is forwarded to
   * `node.session.configure` and persisted from the result. `null` clears a value back to the engine default.
   */
  async patchSession(sessionId: string, patch: SessionPatch): Promise<{ session: SessionMeta }> {
    return this.openLanes.run(`configure:${sessionId}`, async () => {
      const s = await this.store.require(sessionId)
      if (s.state === 'archived') throw new ProtocolError('E_CONFLICT', 'session is archived')
      const deviceFields = patch.permissionMode !== undefined || patch.model !== undefined || patch.effort !== undefined || patch.cwd !== undefined || patch.noProject !== undefined || patch.planMode !== undefined || patch.modeId !== undefined
      if (!deviceFields) {
        let titleMeta: SessionMeta | undefined
        if (patch.title !== undefined) {
          titleMeta = await this.store.patchTitle(sessionId, patch.title)
          // Best-effort title sync back to native desktop/CLI stores (Codex thread/name/set, Claude custom-title)
          // via a fire-and-forget notification so title-only PATCH remains hub-owned and never invokes `node.session.configure`.
          if (s.device_id) {
            const link = this.links.get(s.device_id)
            if (link?.isOpen) {
              try { link.notify('node.session.title_sync', { sessionId, title: patch.title }) } catch { /* best-effort */ }
            }
          }
        }
        return { session: titleMeta ?? (await this.store.getMeta(sessionId)) as SessionMeta }
      }
      if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
      const configureParams = {
        sessionId,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
        ...(patch.cwd !== undefined ? { cwd: patch.cwd } : {}),
        ...(patch.noProject !== undefined ? { noProject: patch.noProject } : {}),
        ...(patch.planMode !== undefined ? { planMode: patch.planMode } : {}),
        ...(patch.modeId !== undefined ? { modeId: patch.modeId } : {}),
      }
      let result: ResultOf<'node.session.configure'>
      try {
        result = await this.callDevice(s.device_id, 'node.session.configure', configureParams)
      } catch (e) {
        if (e instanceof ProtocolError && e.code === 'E_SESSION_NOT_FOUND') {
          await this.ensureDeviceSession(sessionId, { forceOpen: true })
          result = await this.callDevice(s.device_id, 'node.session.configure', configureParams)
        } else {
          throw e
        }
      }
      const mirror = { acquire: (c: Parameters<typeof leases.acquire>[0], d: string, cwd: string, sid: string, title: string) => leases.acquire(c, d, cwd, sid, title, Date.now(), true), release: leases.release }
      // Apply explicit null clears and user title inside the same upsert transaction so only one final `meta` SSE frame is emitted.
      const saved = await this.store.upsertSession(s.device_id, result.session, mirror, {
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        model: patch.model,
        effort: patch.effort,
        cwd: patch.cwd,
        noProject: patch.noProject,
        permissionMode: patch.permissionMode,
        planMode: patch.planMode,
        modeId: patch.modeId,
      })
      if (s.worker !== true && s.kind !== 'ask-fork') {
        const prefPatch: AgentPreferencePatch = {}
        const dev = await this.auth.getDevice(s.device_id)
        const decl = (dev?.node_hello as NodeHello | undefined)?.agents?.find((a) => a.id === s.agent_id)
        const engineId = engineIdOfAgentDecl(decl)
        if (decl?.kind !== 'super') {
          if (patch.permissionMode !== undefined) {
            prefPatch.permissionMode = saved.permissionMode ?? patch.permissionMode
            if (patch.modeId === undefined) {
              const resMode = result.session.modeId
              const resTier = resMode ? tierForNativeMode(engineId, resMode) : undefined
              prefPatch.modeId = resMode && (resTier === prefPatch.permissionMode || resMode !== s.mode_id) ? resMode : null
            }
          }
          if (patch.modeId !== undefined) {
            if (patch.modeId === null) {
              prefPatch.modeId = null
            } else {
              const effectiveModeId = saved.modeId ?? patch.modeId
              prefPatch.modeId = effectiveModeId
              if (prefPatch.permissionMode === undefined) {
                const impliedTier = effectiveModeId === 'plan' ? undefined : tierForNativeMode(engineId, effectiveModeId)
                prefPatch.permissionMode = impliedTier ?? saved.permissionMode
              }
            }
          } else if (patch.planMode !== undefined && patch.permissionMode === undefined) {
            if (patch.planMode === true) prefPatch.modeId = saved.modeId ?? 'plan'
            else if (patch.planMode === null) prefPatch.modeId = null
            else if (saved.modeId) prefPatch.modeId = saved.modeId
          }
        }
        if (patch.model !== undefined) {
          prefPatch.model = patch.model === null ? null : (saved.model ?? patch.model)
        }
        if (patch.effort !== undefined) {
          prefPatch.effort = patch.effort === null ? null : (saved.effort ?? patch.effort)
        }
        await this.persistAgentPreferences(s.device_id, s.agent_id, prefPatch)
      }
      if (patch.model !== undefined || patch.effort !== undefined) {
        this.catalogs.delete(`${s.device_id}\u0000${s.agent_id}`)
      }
      if (patch.title !== undefined) {
        const link = this.links.get(s.device_id)
        if (link?.isOpen) {
          try { link.notify('node.session.title_sync', { sessionId, title: patch.title }) } catch { /* best-effort */ }
        }
      }
      return { session: saved }
    })
  }

  private async resolveAgentDecl(agentId: string, deviceIdHint?: string): Promise<{ deviceId: string; decl: AgentDecl }> {
    const hits: { deviceId: string; decl: AgentDecl }[] = []
    for (const row of (await this.db.query<{ id: string; node_hello: NodeHello | null }>(`SELECT id, node_hello FROM devices WHERE revoked_at IS NULL ORDER BY created_at, id`)).rows) {
      if (deviceIdHint !== undefined && row.id !== deviceIdHint) continue
      const decl = row.node_hello?.agents?.find((a) => a.id === agentId)
      if (decl) hits.push({ deviceId: row.id, decl })
    }
    if (hits.length === 0) throw new ProtocolError('E_NOT_FOUND', deviceIdHint === undefined ? 'no such agent' : 'the device does not offer this agent', { agentId, ...(deviceIdHint !== undefined ? { deviceId: deviceIdHint } : {}) })
    if (hits.length > 1) throw new ProtocolError('E_DEVICE_AMBIGUOUS', 'several devices offer this agent id', { candidates: hits.map((h) => ({ deviceId: h.deviceId })) })
    return hits[0]!
  }

  private async persistAgentPreferences(deviceId: string, agentId: string, patch: AgentPreferencePatch): Promise<AgentPreference | null> {
    if (
      patch.permissionMode === undefined &&
      patch.modeId === undefined &&
      patch.model === undefined &&
      patch.effort === undefined
    ) {
      return null
    }
    const saved = await this.agentPreferences.upsert(deviceId, agentId, patch)
    if (this.botRegistry && (patch.model !== undefined || patch.effort !== undefined)) {
      const sets: string[] = ['updated_at = $2']
      const vals: unknown[] = [agentId, saved.updatedAt]
      let idx = 3
      if (patch.model !== undefined) { sets.push(`model = $${idx++}`); vals.push(patch.model) }
      if (patch.effort !== undefined) { sets.push(`effort = $${idx++}`); vals.push(patch.effort) }
      await this.db.query(
        `UPDATE bots SET ${sets.join(', ')} WHERE status <> 'deleted' AND id = $1`,
        vals,
      ).catch(() => undefined)
    }
    this.fanout.publishGlobal({ type: 'agent_preferences_updated', deviceId, agentId, at: saved.updatedAt })
    return saved
  }

  /** Read durable per-(device, agent) session defaults (permission / mode / model / effort). */
  async getAgentPreferences(agentId: string, deviceIdHint?: string): Promise<AgentPreference | null> {
    const { deviceId } = await this.resolveAgentDecl(agentId, deviceIdHint)
    return this.agentPreferences.get(deviceId, agentId)
  }

  /** Update durable per-(device, agent) session defaults (used by DraftSession and settings/API callers). */
  async patchAgentPreferences(agentId: string, patch: AgentPreferencePatch, deviceIdHint?: string): Promise<AgentPreference> {
    const { deviceId, decl } = await this.resolveAgentDecl(agentId, deviceIdHint)
    const normalized: AgentPreferencePatch = { ...patch }
    if (decl.kind === 'super') {
      delete normalized.permissionMode
      delete normalized.modeId
    } else if (normalized.modeId !== undefined && normalized.modeId !== null && normalized.permissionMode === undefined) {
      if (normalized.modeId !== 'plan') {
        const implied = tierForNativeMode(engineIdOfAgentDecl(decl), normalized.modeId)
        if (implied) normalized.permissionMode = implied
      }
    }
    const saved = await this.agentPreferences.upsert(deviceId, agentId, normalized)
    if (normalized.model !== undefined || normalized.effort !== undefined) {
      this.catalogs.delete(`${deviceId}\u0000${agentId}`)
    }
    this.fanout.publishGlobal({ type: 'agent_preferences_updated', deviceId, agentId, at: saved.updatedAt })
    return saved
  }

  private async resolveOnlineAgentDevice(agentId: string, deviceIdHint?: string): Promise<string> {
    const hits: { deviceId: string; decl: AgentDecl }[] = []
    for (const row of (await this.db.query<{ id: string; node_hello: NodeHello | null }>(`SELECT id, node_hello FROM devices WHERE revoked_at IS NULL ORDER BY created_at, id`)).rows) {
      // Agent ids are unique per DEVICE, not globally: the caller passes its device (the web always has one) and only an
      // unspecified device falls back to the old "unique across devices" rule (then E_DEVICE_AMBIGUOUS names the candidates).
      if (deviceIdHint !== undefined && row.id !== deviceIdHint) continue
      const decl = row.node_hello?.agents?.find((a) => a.id === agentId)
      if (decl) hits.push({ deviceId: row.id, decl })
    }
    if (hits.length === 0) throw new ProtocolError('E_NOT_FOUND', deviceIdHint === undefined ? 'no such agent' : 'the device does not offer this agent', { agentId, ...(deviceIdHint !== undefined ? { deviceId: deviceIdHint } : {}) })
    if (hits.length > 1) throw new ProtocolError('E_DEVICE_AMBIGUOUS', 'several devices offer this agent id', { candidates: hits.map((h) => ({ deviceId: h.deviceId })) })
    const deviceId = hits[0]!.deviceId
    if (!this.isOnline(deviceId)) throw new ProtocolError('E_DEVICE_OFFLINE', 'device is not connected', { deviceId })
    return deviceId
  }

  /**
   * Drop Hub-side cached `node.agent.catalog` entries (for one device on fresh reconnect, or all devices on Chief model update).
   */
  invalidateCatalogs(deviceId?: string): void {
    if (!deviceId) {
      this.catalogs.clear()
      return
    }
    const prefix = `${deviceId}\u0000`
    for (const key of this.catalogs.keys()) {
      if (key.startsWith(prefix)) this.catalogs.delete(key)
    }
  }

  /**
   * Per-agent model catalogue from the device (`node.agent.catalog`), cached for 60 s per (device, agent); an offline device is reported as such
   * instead of serving a stale catalogue (bugfix-contract §3.1).
   */
  async agentCatalog(agentId: string, deviceIdHint?: string, now = Date.now()): Promise<AgentCatalog> {
    let effectiveAgentId = agentId
    let effectiveDeviceHint = deviceIdHint
    const regBot = this.botRegistry
      ? await this.botRegistry.getBot(agentId).catch(() => undefined)
      : undefined
    if (regBot && regBot.status !== 'deleted') {
      if (regBot.hostAgentId) effectiveAgentId = regBot.hostAgentId
      if (regBot.hostDeviceId) effectiveDeviceHint = regBot.hostDeviceId
    }
    const deviceId = await this.resolveOnlineAgentDevice(effectiveAgentId, effectiveDeviceHint)
    const key = `${deviceId}\u0000${effectiveAgentId}`
    const cached = this.catalogs.get(key)
    const ttl = cached && cached.value.models.length === 0 ? 3_000 : 60_000
    let value: AgentCatalog
    if (cached && now - cached.at < ttl) {
      value = cached.value
    } else {
      // A cold catalogue probe may have to start the engine (codex app-server, a wrapper that opens a tunnel): 30 s, and the
      // RPC itself uses the same budget so the default 4 s node timeout cannot turn a slow start into "no models".
      value = await this.callDevice(deviceId, 'node.agent.catalog', { agentId: effectiveAgentId }, 30_000)
      this.catalogs.set(key, { at: now, value })
      if (this.catalogs.size > 500) for (const [k, v] of this.catalogs) if (now - v.at >= 60_000) this.catalogs.delete(k)
    }
    if (regBot && regBot.status !== 'deleted' && (regBot.model || regBot.effort)) {
      return {
        ...value,
        ...(regBot.model ? { model: regBot.model } : {}),
        ...(regBot.effort ? { effort: regBot.effort } : {}),
      }
    }
    return value
  }

  /**
   * Re-probe an agent's readiness / CLI sign-in state on its device (`node.agent.recheck`), invalidating any stale
   * Hub-side catalog/commands cache. Falls back gracefully to `node.agent.catalog` on older device nodes.
   */
  async recheckAgent(
    agentId: string,
    deviceIdHint?: string,
  ): Promise<{ deviceId: string; agentId: string; agent?: AgentDecl; changed: boolean }> {
    const deviceId = await this.resolveOnlineAgentDevice(agentId, deviceIdHint)
    this.catalogs.delete(`${deviceId}\u0000${agentId}`)
    for (const k of this.agentCommandsCache.keys()) {
      if (k.startsWith(`${deviceId}\u0000${agentId}\u0000`)) this.agentCommandsCache.delete(k)
    }
    try {
      const res = await this.callDevice(deviceId, 'node.agent.recheck', { agentId }, 25_000)
      const agent = res.agents.find((a) => a.id === agentId)
      return { deviceId, agentId, ...(agent ? { agent } : {}), changed: res.changed }
    } catch (err) {
      if (!(err instanceof ProtocolError && err.code === 'E_UNSUPPORTED_METHOD')) throw err
      // Older nodes without `node.agent.recheck` still self-heal `needs_login` when `node.agent.catalog` returns models.
      await this.callDevice(deviceId, 'node.agent.catalog', { agentId }, 25_000).catch(() => undefined)
      const row = (await this.db.query<{ node_hello: { agents?: AgentDecl[] } | null }>('SELECT node_hello FROM devices WHERE id=$1', [deviceId])).rows[0]
      const agent = row?.node_hello?.agents?.find((a) => a.id === agentId)
      return { deviceId, agentId, ...(agent ? { agent } : {}), changed: false }
    }
  }

  /** Per-agent slash commands and modes (`node.agent.commands`), cached for 60 s per (device, agent, cwd). */
  async agentCommands(agentId: string, opts: { deviceId?: string | undefined; cwd?: string | undefined } = {}, now = Date.now()): Promise<ResultOf<'node.agent.commands'>> {
    const deviceId = await this.resolveOnlineAgentDevice(agentId, opts.deviceId)
    const key = `${deviceId}\u0000${agentId}\u0000${opts.cwd ?? ''}`
    const cached = this.agentCommandsCache.get(key)
    if (cached && now - cached.at < 60_000) return cached.value
    const value = await this.callDevice(deviceId, 'node.agent.commands', { agentId, ...(opts.cwd ? { cwd: opts.cwd } : {}) }, 30_000)
    this.agentCommandsCache.set(key, { at: now, value })
    if (this.agentCommandsCache.size > 500) {
      for (const [k, v] of this.agentCommandsCache) if (now - v.at >= 60_000) this.agentCommandsCache.delete(k)
      while (this.agentCommandsCache.size > 500) {
        const oldest = this.agentCommandsCache.keys().next().value
        if (oldest === undefined) break
        this.agentCommandsCache.delete(oldest)
      }
    }
    return value
  }

  /** Live slash commands and modes for an active session (`node.session.commands`), persisting updates and falling back on older nodes. */
  async sessionCommands(sessionId: string): Promise<ResultOf<'node.session.commands'>> {
    const s = await this.store.require(sessionId)
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    await this.ensureDeviceOnline(s.device_id)
    try {
      let res: ResultOf<'node.session.commands'>
      try {
        res = await this.callDevice(s.device_id, 'node.session.commands', { sessionId }, 30_000)
      } catch (e) {
        if (e instanceof ProtocolError && e.code === 'E_SESSION_NOT_FOUND' && s.started_by === 'device' && s.engine_ref) {
          await this.ensureDeviceSession(sessionId, { forceOpen: true })
          res = await this.callDevice(s.device_id, 'node.session.commands', { sessionId }, 30_000)
        } else {
          throw e
        }
      }
      await this.store.updateCommandsAndModes(sessionId, {
        commands: res.commands,
        ...(res.modes !== undefined ? { modes: res.modes } : {}),
        ...(res.planMode !== undefined ? { planMode: res.planMode } : {}),
        ...(res.modeId !== undefined && res.modeId !== '' ? { modeId: res.modeId } : {}),
      })
      return res
    } catch (e) {
      if (e instanceof ProtocolError && e.code === 'E_UNSUPPORTED_METHOD') {
        this.log.debug({ sessionId, deviceId: s.device_id }, 'node does not support node.session.commands; falling back to persisted state')
        return {
          sessionId,
          commands: s.commands ?? [],
          ...(s.available_modes ? { modes: s.available_modes } : {}),
          ...(typeof s.plan_mode === 'boolean' ? { planMode: s.plan_mode } : {}),
          ...(s.mode_id ? { modeId: s.mode_id } : {}),
        }
      }
      throw e
    }
  }

  /** Execute one slash command on the session's device (`node.session.command`), pinning attachments and persisting mode changes. */
  async executeSessionCommand(
    sessionId: string,
    input: { command: string; args?: string | undefined; attachments?: DeliverParams['attachments'] | undefined },
  ): Promise<ResultOf<'node.session.command'>> {
    const s = await this.store.require(sessionId)
    if (s.state === 'archived') throw new ProtocolError('E_CONFLICT', 'session is archived')
    const cmdTrimLower = input.command.trim().replace(/^\/+/, '').toLowerCase()
    const isCompact = cmdTrimLower === 'compact'
      || (s.commands?.some((c) => c.name.trim().replace(/^\/+/, '').toLowerCase() === cmdTrimLower && c.modeAction === 'compact') ?? false)
    if (isCompact && (s.state === 'running' || s.state === 'waiting_user' || s.turn_active === true)) {
      return {
        ok: false,
        handled: true,
        error: 'Finish the active turn before running /compact',
      }
    }
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    await this.ensureDeviceOnline(s.device_id)
    if (input.attachments?.length && this.attachments) {
      await this.attachments.verifyAndPin(sessionId, input.attachments)
    }
    const cmdParams = {
      sessionId,
      command: input.command,
      ...(input.args !== undefined ? { args: input.args } : {}),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    }
    let res: ResultOf<'node.session.command'>
    try {
      res = await this.callDevice(s.device_id, 'node.session.command', cmdParams, 30_000)
    } catch (e) {
      if (e instanceof ProtocolError && e.code === 'E_SESSION_NOT_FOUND') {
        await this.ensureDeviceSession(sessionId, { forceOpen: true })
        res = await this.callDevice(s.device_id, 'node.session.command', cmdParams, 30_000)
      } else {
        throw e
      }
    }
    const nextModeId = res.modeId !== undefined && res.modeId !== '' ? res.modeId : undefined
    if (res.planMode !== undefined || nextModeId !== undefined) {
      await this.store.applyConfigure(sessionId, {
        ...(res.planMode !== undefined ? { planMode: res.planMode } : {}),
        ...(nextModeId !== undefined ? { modeId: nextModeId } : {}),
      })
    }
    if (res.ok && res.handled !== false && s.worker !== true && s.kind !== 'ask-fork') {
      const prefPatch: AgentPreferencePatch = {}
      const cmdLower = input.command.trim().replace(/^\/+/, '').toLowerCase()
      const argTrim = input.args?.trim() ?? ''
      const dev = await this.auth.getDevice(s.device_id)
      const decl = (dev?.node_hello as NodeHello | undefined)?.agents?.find((a) => a.id === s.agent_id)
      const engineId = engineIdOfAgentDecl(decl)
      if (nextModeId !== undefined && decl?.kind !== 'super') {
        prefPatch.modeId = nextModeId
        if (nextModeId !== 'plan') {
          const implied = tierForNativeMode(engineId, nextModeId)
          if (implied) prefPatch.permissionMode = implied
        }
      }
      if (cmdLower === 'model' && argTrim && !/\s/.test(argTrim)) {
        prefPatch.model = argTrim.toLowerCase() === 'default' ? null : argTrim
      } else if (cmdLower === 'effort' && argTrim && !/\s/.test(argTrim)) {
        prefPatch.effort = argTrim.toLowerCase() === 'default' ? null : argTrim.toLowerCase()
      }
      await this.persistAgentPreferences(s.device_id, s.agent_id, prefPatch)
    }
    return res
  }

  // ── external session discovery & full-history import (bidirectional session interoperability) ───────────────
  private async projectSummaryById(projectId: string): Promise<{ id: string; name: string } | null> {
    const row = (await this.db.query<{ id: string; name: string }>(
      `SELECT id, name FROM projects WHERE id=$1 AND status <> 'archived' LIMIT 1`,
      [projectId],
    )).rows[0]
    return row ? { id: row.id, name: row.name } : null
  }

  private async isProjectAssignableAgent(deviceId: string, agentId: string): Promise<boolean> {
    if (agentId === 'chief' || agentId === 'ag_monitor' || agentId === 'ag_reporter') return false
    const dev = (await this.db.query<{ node_hello: NodeHello | null }>(
      `SELECT node_hello FROM devices WHERE id=$1`,
      [deviceId],
    )).rows[0]
    const decl = dev?.node_hello?.agents?.find((a) => a.id === agentId)
    if (decl && (decl.kind === 'super' || decl.kind === 'server-bot')) return false
    const bot = (await this.db.query<{ id: string }>(
      `SELECT id FROM projects WHERE bot_agent_id=$1 LIMIT 1`,
      [agentId],
    )).rows[0]
    return !bot
  }

  private async matchProjectOnDevice(
    deviceId: string,
    agentId: string,
    cwds: Array<string | null | undefined>,
  ): Promise<{ project: { id: string; name: string; root_path: string }; matchedCwd: string } | undefined> {
    const cleanCwds = [...new Set(cwds.map((c) => c?.trim()).filter((c): c is string => Boolean(c) && !isRootPathStr(c)))]
    if (cleanCwds.length === 0) return undefined
    if (!(await this.isProjectAssignableAgent(deviceId, agentId))) return undefined
    const projects = (await this.db.query<{ id: string; name: string; root_path: string }>(
      `SELECT id, name, root_path FROM projects WHERE device_id=$1 AND status <> 'archived' ORDER BY id`,
      [deviceId],
    )).rows
    if (projects.length === 0) return undefined
    for (const cwd of cleanCwds) {
      const hit = pickDeepestProject(projects, cwd)
      if (hit) return { project: hit, matchedCwd: cwd }
    }
    return undefined
  }

  /**
   * Fallback project matching when an imported session's `cwd` is absent, generic (`defaultCwd`), or a parent
   * folder of the project: counts which non-archived project owns a clear majority (`>= 60%`, unambiguous winner)
   * of the absolute file paths touched by the session's tool calls.
   */
  private async matchProjectFromPaths(
    deviceId: string,
    agentId: string,
    paths: readonly string[],
  ): Promise<{ project: { id: string; name: string; root_path: string }; matchedCwd: string } | undefined> {
    if (paths.length === 0) return undefined
    if (!(await this.isProjectAssignableAgent(deviceId, agentId))) return undefined
    const projects = (await this.db.query<{ id: string; name: string; root_path: string }>(
      `SELECT id, name, root_path FROM projects WHERE device_id=$1 AND status <> 'archived' ORDER BY id`,
      [deviceId],
    )).rows
    if (projects.length === 0) return undefined
    const counts = new Map<string, { project: { id: string; name: string; root_path: string }; count: number }>()
    let totalMatched = 0
    for (const p of paths) {
      const hit = pickDeepestProject(projects, p)
      if (!hit) continue
      totalMatched++
      const cur = counts.get(hit.id)
      if (cur) cur.count++
      else counts.set(hit.id, { project: hit, count: 1 })
    }
    if (totalMatched === 0) return undefined
    const ranked = [...counts.values()].sort((a, b) => b.count - a.count)
    const top = ranked[0]!
    const second = ranked[1]
    if (second && second.count === top.count) return undefined
    if (top.count / totalMatched < 0.6) return undefined
    return { project: top.project, matchedCwd: top.project.root_path }
  }

  private async extractStoredEventFilePaths(sessionId: string): Promise<string[]> {
    const rows = (await this.db.query<{ kind: string; payload: unknown }>(
      `SELECT kind, payload
         FROM session_events
        WHERE session_id=$1 AND kind IN ('tool_call_started', 'tool_call_ended')
        ORDER BY seq DESC
        LIMIT 200`,
      [sessionId],
    )).rows
    return extractEventFilePaths(rows, 200)
  }

  private async deviceDefaultCwd(deviceId: string): Promise<string | undefined> {
    const dev = await this.auth.getDevice(deviceId)
    const hello = dev?.node_hello as NodeHello | undefined
    const raw = hello?.workspaceDefaults?.cwd ?? hello?.paths?.workspace?.path
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
  }

  /**
   * True when an external (`started_by = 'device'`) session is still running/waiting in Hub and its last
   * committed event came from `import:<engineRef>` (fast synchronous hint; pair with `hasOnlyImportEvents`
   * when metadata events like `commands_updated` / `mode_changed` may have updated `last_source`).
   */
  isWedgedExternalImportRow(
    row: Pick<SessionRow, 'started_by' | 'engine_ref' | 'state' | 'last_source'> | undefined,
  ): boolean {
    if (!row || row.started_by !== 'device' || !row.engine_ref) return false
    if (row.state !== 'running' && row.state !== 'waiting_user') return false
    const streamId = row.last_source && typeof row.last_source === 'object' ? row.last_source.streamId : undefined
    return streamId === `import:${row.engine_ref}`
  }

  /**
   * True when every conversation-bearing event in `session_events` came from `import:<engineRef>`.
   * Ignores pure session-probe / metadata / lifecycle events (`commands_updated`, `mode_changed`, `usage`,
   * `notice`, Hub-originated `turn_ended`, etc.) so opening an external session in the UI (which probes
   * slash commands) never permanently disables incremental external transcript syncing!
   */
  private async hasOnlyImportEvents(sessionId: string, engineRef: string): Promise<boolean> {
    // Only REAL non-import live conversation events disqualify external transcript sync.
    // Hub-synthesized reconciliation closures (`source_stream IS NULL` with `tool_call_ended` / `text_delta` /
    // `text_end` / `turn_ended` / `notice` / `app_request_cancelled`) MUST NOT poison an external session and
    // prevent it from catching up its remaining native transcript pages!
    //
    // Events are append-only between timeline rewrites (reset, fork copy), so the answer is cached per session:
    // `false` stays false, and a `true` only needs the events appended since the last check.
    const epoch = this.store.timelineEpoch(sessionId)
    const cached = this.importOnlyCache.get(sessionId)
    const usable = cached !== undefined && cached.engineRef === engineRef && cached.epoch === epoch ? cached : undefined
    if (usable && !usable.result) return false
    const lastSeq = Number((await this.db.query<{ last_seq: string | number }>(`SELECT last_seq FROM sessions WHERE id=$1`, [sessionId])).rows[0]?.last_seq ?? 0)
    if (usable && usable.through >= lastSeq) return true
    const from = usable ? usable.through : 0
    const nonImport = await this.db.query<{ n: number }>(
      `SELECT 1 AS n
         FROM session_events
        WHERE session_id=$1 AND seq > $3 AND seq <= $4
          AND (
            (source_stream IS NOT NULL AND source_stream <> $2 AND kind IN (
              'user_message', 'turn_started', 'turn_active',
              'text_delta', 'text_end', 'reasoning',
              'tool_call_started', 'tool_call_ended',
              'message', 'app_request'
            ))
            OR (source_stream IS NULL AND kind IN (
              'user_message', 'turn_started', 'turn_active',
              'tool_call_started', 'message', 'app_request'
            ))
          )
        LIMIT 1`,
      [sessionId, `import:${engineRef}`, from, lastSeq],
    ).then((r) => r.rows.length > 0, () => undefined)
    if (nonImport === undefined) return false
    if (this.store.timelineEpoch(sessionId) === epoch) {
      if (this.importOnlyCache.size >= 4_096 && !this.importOnlyCache.has(sessionId)) this.importOnlyCache.clear()
      this.importOnlyCache.set(sessionId, { engineRef, epoch, through: lastSeq, result: !nonImport })
    }
    return !nonImport
  }

  private async appendImportChunks(
    deviceId: string,
    sessionId: string,
    drafts: SessionEventDraft[],
  ): Promise<{ accepted: number; duplicates: number }> {
    let accepted = 0
    let duplicates = 0
    const step = Math.min(LIMITS.maxBatchEvents, 300)
    for (let offset = 0; offset < drafts.length; offset += step) {
      const slice = drafts.slice(offset, offset + step)
      if (slice.length === 0) continue
      const res = await this.store.append(deviceId, sessionId, slice)
      accepted += res.accepted
      duplicates += res.duplicates
    }
    return { accepted, duplicates }
  }

  /**
   * Inspect Postgres for any open root `tool_call_started` or active turn on a purely-imported external session.
   * Returns open tool calls, whether the last root turn is unclosed, the max `source_seq` on `importStream`,
   * and the latest historical `received_at` so synthetic closing events carry real timestamps and non-colliding
   * `source: { streamId, seq: maxSourceSeq, index: 1..k }`.
   */
  private async inspectOpenImportState(
    sessionId: string,
    importStream: string,
    fallbackAt: number,
  ): Promise<{
    openCalls: Array<{ callId: string; startedAt: number }>
    openTurn: boolean
    maxSourceSeq: number
    maxSourceIndexAtMaxSeq: number
    lastReceivedAt: number
  }> {
    // Only the events after the last root `turn_ended` can leave a turn or tool call open, so only that tail is
    // loaded; the import-stream cursor and the latest timestamp are aggregated in SQL instead of shipping every row.
    const head = (await this.db.query<{ last_end: string | number; prefix_at: string | number | null; max_sq: string | number | null; max_ix: string | number | null }>(
      `WITH le AS (SELECT COALESCE(MAX(seq), 0) AS s FROM session_events WHERE session_id=$1 AND kind='turn_ended' AND agent_path='[]'::jsonb),
            ms AS (SELECT MAX(source_seq) AS sq FROM session_events WHERE session_id=$1 AND source_stream=$2 AND source_seq IS NOT NULL)
       SELECT le.s AS last_end,
              (SELECT MAX(received_at) FROM session_events WHERE session_id=$1 AND seq <= le.s AND received_at > 0) AS prefix_at,
              ms.sq AS max_sq,
              (SELECT MAX(COALESCE(source_index, 0)) FROM session_events WHERE session_id=$1 AND source_stream=$2 AND source_seq = ms.sq) AS max_ix
         FROM le, ms`,
      [sessionId, importStream],
    )).rows[0]
    const lastRootEnd = Number(head?.last_end ?? 0)
    const rows = (await this.db.query<{
      kind: string
      agent_path: unknown
      call_id: string | null
      received_at: string | number
    }>(
      `SELECT kind, agent_path, payload->>'callId' AS call_id, received_at
         FROM session_events
        WHERE session_id=$1 AND seq > $2
        ORDER BY seq ASC`,
      [sessionId, lastRootEnd],
    )).rows
    const openCallMap = new Map<string, number>()
    let openTurn = false
    // Same result as a running maximum over every import-stream row starting from (-1, 0).
    const rawMaxSq = head?.max_sq !== null && head?.max_sq !== undefined ? Number(head.max_sq) : null
    const rawMaxIx = head?.max_ix !== null && head?.max_ix !== undefined ? Number(head.max_ix) : 0
    let maxSourceSeq = -1
    let maxSourceIndexAtMaxSeq = 0
    if (rawMaxSq !== null && rawMaxSq > -1) { maxSourceSeq = rawMaxSq; maxSourceIndexAtMaxSeq = rawMaxIx }
    else if (rawMaxSq === -1) maxSourceIndexAtMaxSeq = Math.max(0, rawMaxIx)
    let lastEventAt = head?.prefix_at !== null && head?.prefix_at !== undefined ? Number(head.prefix_at) : 0
    for (const r of rows) {
      const at = Number(r.received_at)
      if (Number.isFinite(at) && at > 0) lastEventAt = Math.max(lastEventAt, at)
      const isRoot = !Array.isArray(r.agent_path) || r.agent_path.length === 0
      if (!isRoot) continue
      if (r.kind === 'turn_started') {
        openTurn = true
      } else if (r.kind === 'turn_ended') {
        openCallMap.clear()
        openTurn = false
      } else if (r.kind === 'tool_call_started' && r.call_id) {
        openCallMap.set(r.call_id, Number.isFinite(at) && at > 0 ? at : (lastEventAt || fallbackAt))
      } else if (r.kind === 'tool_call_ended' && r.call_id) {
        openCallMap.delete(r.call_id)
      }
    }
    return {
      openCalls: [...openCallMap.entries()].map(([callId, startedAt]) => ({ callId, startedAt })),
      openTurn,
      maxSourceSeq,
      maxSourceIndexAtMaxSeq,
      lastReceivedAt: lastEventAt > 0 ? lastEventAt : fallbackAt,
    }
  }

  /**
   * Close any dangling root `tool_call_started` or `turn_started` remaining in an EOF tail buffer before appending
   * to `SessionStore`. Protects against older device nodes, remote relays, or 400-page truncation ceilings.
   */
  private closeTailImportBuffer(
    sessionId: string,
    importStream: string,
    events: SessionEventDraft[],
    fallbackAt: number,
  ): SessionEventDraft[] {
    if (events.length === 0) return events
    const openCallMap = new Map<string, number>()
    let openTurn = false
    let lastEventAt = 0
    let lastSourceSeq = 0
    let maxIdxAtLastSeq = 0
    for (const ev of events) {
      if (typeof ev.receivedAt === 'number' && Number.isFinite(ev.receivedAt) && ev.receivedAt > 0) {
        lastEventAt = Math.max(lastEventAt, ev.receivedAt)
      }
      if (ev.source?.seq !== undefined) {
        if (ev.source.seq > lastSourceSeq) {
          lastSourceSeq = ev.source.seq
          maxIdxAtLastSeq = ev.source.index ?? 0
        } else if (ev.source.seq === lastSourceSeq) {
          maxIdxAtLastSeq = Math.max(maxIdxAtLastSeq, ev.source.index ?? 0)
        }
      }
      const isRoot = !Array.isArray(ev.agentPath) || ev.agentPath.length === 0
      if (!isRoot) continue
      if (ev.kind === 'turn_started' || ev.kind === 'turn_yielded') {
        openTurn = true
      } else if (ev.kind === 'turn_ended') {
        openCallMap.clear()
        openTurn = false
      } else if (ev.kind === 'tool_call_started') {
        const cid = (ev as { callId?: unknown }).callId
        if (typeof cid === 'string' && cid) openCallMap.set(cid, ev.receivedAt ?? (lastEventAt || fallbackAt))
      } else if (ev.kind === 'tool_call_ended') {
        const cid = (ev as { callId?: unknown }).callId
        if (typeof cid === 'string' && cid) openCallMap.delete(cid)
      }
    }
    if (openCallMap.size === 0 && !openTurn) return events
    const lastAt = lastEventAt > 0 ? lastEventAt : fallbackAt
    const out = events.slice()
    let syntheticIdx = maxIdxAtLastSeq + 1
    for (const [callId, startedAt] of openCallMap) {
      out.push({
        kind: 'tool_call_ended',
        callId,
        result: 'ok',
        sessionId,
        agentPath: [],
        receivedAt: Math.max(lastAt, startedAt),
        source: { streamId: importStream, seq: lastSourceSeq, index: syntheticIdx++ },
      } as unknown as SessionEventDraft)
    }
    if (openTurn) {
      out.push({
        kind: 'turn_ended',
        outcome: { kind: 'completed' },
        sessionId,
        agentPath: [],
        receivedAt: lastAt,
        source: { streamId: importStream, seq: lastSourceSeq, index: syntheticIdx++ },
      } as unknown as SessionEventDraft)
    }
    return out
  }

  /**
   * Self-heal an already-wedged imported external session in Postgres whose conversation events came solely
   * from `import:<engineRef>` and left `turn_active = true` / `state = 'running'`. Uses `source.index` strictly
   * above `maxSourceIndexAtMaxSeq` on `maxSourceSeq` so it never collides with existing or future events.
   */
  private async healOpenImportTurnIfNeeded(
    deviceId: string,
    sessionId: string,
    importStream: string,
    opts: { outcome?: 'completed' | 'aborted' | 'failed'; reason?: string; replyText?: string; endedAt?: number } = {},
  ): Promise<number> {
    const row = await this.store.getRow(sessionId)
    if (!row || row.started_by !== 'device' || !row.engine_ref || row.state === 'archived') return 0
    if (!row.turn_active && row.state !== 'running') return 0
    if (!(await this.hasOnlyImportEvents(sessionId, row.engine_ref))) return 0
    const state = await this.inspectOpenImportState(sessionId, importStream, row.last_at)
    if (!state.openTurn && state.openCalls.length === 0 && !row.turn_active) return 0
    const baseSeq = Math.max(0, state.maxSourceSeq)
    const closing: SessionEventDraft[] = []
    let idx = Math.max(1, state.maxSourceIndexAtMaxSeq + 1)
    const isAbnormal = opts.outcome === 'aborted' || opts.outcome === 'failed'
    const callResult: 'ok' | 'failed' = isAbnormal ? 'failed' : 'ok'
    const effectiveEndedAt = opts.endedAt !== undefined && opts.endedAt > 0
      ? Math.max(opts.endedAt, state.lastReceivedAt)
      : state.lastReceivedAt
    for (const oc of state.openCalls) {
      closing.push({
        kind: 'tool_call_ended',
        callId: oc.callId,
        result: callResult,
        sessionId,
        agentPath: [],
        receivedAt: Math.max(effectiveEndedAt, oc.startedAt),
        source: { streamId: importStream, seq: baseSeq, index: idx++ },
      } as unknown as SessionEventDraft)
    }
    if (!isAbnormal && opts.replyText && opts.replyText.trim() !== '') {
      closing.push({
        kind: 'text_delta',
        text: opts.replyText.trim(),
        sessionId,
        agentPath: [],
        receivedAt: effectiveEndedAt,
        source: { streamId: importStream, seq: baseSeq, index: idx++ },
      } as unknown as SessionEventDraft)
    }
    if (state.openTurn || row.turn_active) {
      const outcome = opts.outcome === 'failed'
        ? { kind: 'failed' as const, failure: 'runtime_exited' as const, reason: opts.reason ?? 'external runtime exited' }
        : opts.outcome === 'aborted'
          ? { kind: 'aborted' as const }
          : { kind: 'completed' as const }
      closing.push({
        kind: 'turn_ended',
        outcome,
        sessionId,
        agentPath: [],
        receivedAt: effectiveEndedAt,
        source: { streamId: importStream, seq: baseSeq, index: idx++ },
      } as unknown as SessionEventDraft)
      if (isAbnormal) {
        closing.push({
          kind: 'notice',
          tone: 'warn',
          code: opts.outcome === 'failed' ? 'E_RUNTIME_EXITED' : 'E_SESSION_RECONCILED',
          ...(opts.reason ? { text: opts.reason } : {}),
          sessionId,
          agentPath: [],
          receivedAt: effectiveEndedAt,
          source: { streamId: importStream, seq: baseSeq, index: idx++ },
        } as unknown as SessionEventDraft)
      }
    }
    if (closing.length === 0) return 0
    const appended = await this.appendImportChunks(deviceId, sessionId, closing)
    return appended.accepted
  }

  /**
   * Apply authoritative imported metadata (`cwd`, `title`) and auto-match the session to a Project on `deviceId`.
   * Checks fresh imported cwds BEFORE any stale `defaultCwd` stored by `openSession`, and falls back to matching
   * touched file paths from imported tool calls when `cwd` is missing, generic, or a parent directory.
   */
  private async applyImportedMetaAndProject(opts: {
    deviceId: string
    sessionId: string
    agentId: string
    latestCwd?: string | undefined
    inputCwd?: string | undefined
    latestTitle?: string | undefined
    touchedPaths?: readonly string[] | undefined
  }): Promise<SessionMeta | undefined> {
    const row = await this.store.getRow(opts.sessionId)
    if (!row || row.state === 'archived') return undefined
    const defaultCwd = await this.deviceDefaultCwd(opts.deviceId)
    const curCwdIsGeneric = !row.cwd || isRootPathStr(row.cwd) || (defaultCwd !== undefined && row.cwd === defaultCwd)
    const freshCwds = [opts.latestCwd, opts.inputCwd]
      .map((c) => c?.trim())
      .filter((c): c is string => Boolean(c) && !isRootPathStr(c))
    const bestNonDefaultFreshCwd = freshCwds.find((c) => c !== defaultCwd) ?? freshCwds[0]
    const needsTitle = Boolean(
      opts.latestTitle
      && opts.latestTitle.trim()
      && opts.latestTitle.trim() !== '(untitled)'
      && (
        row.title_source === 'default'
        || row.title_source === 'auto'
        || (row.title_source === 'engine' && (!row.title || row.title === '(untitled)'))
      ),
    )
    const canAutoProject = (row.project_id ?? null) === null
      && (row.project_pin ?? 'auto') === 'auto'
      && row.no_project !== true

    let matched: { project: { id: string; name: string; root_path: string }; matchedCwd: string } | undefined
    let matchedViaPaths = false
    if (canAutoProject) {
      // Try fresh authoritative cwds BEFORE stale DB cwd so a defaultCwd never shadows a real workspace dir.
      matched = await this.matchProjectOnDevice(opts.deviceId, opts.agentId, [...freshCwds, row.cwd])
      if (!matched) {
        const paths = opts.touchedPaths && opts.touchedPaths.length > 0
          ? opts.touchedPaths
          : await this.extractStoredEventFilePaths(opts.sessionId)
        if (paths.length > 0) {
          matched = await this.matchProjectFromPaths(opts.deviceId, opts.agentId, paths)
          if (matched) matchedViaPaths = true
        }
      }
    }

    let nextCwd: string | undefined
    let projectOverride: { projectId: string | null; pin: 'auto' | 'manual' | 'detached' } | undefined
    if (matched) {
      const currentMatches = row.cwd ? Boolean(pickDeepestProject([matched.project], row.cwd)) : false
      if (!currentMatches) {
        if (!matchedViaPaths || curCwdIsGeneric) {
          nextCwd = matched.matchedCwd
        } else {
          // Keep the session's genuine parent cwd while pinning it to the matched sub-project.
          projectOverride = { projectId: matched.project.id, pin: 'manual' }
        }
      }
    } else if (curCwdIsGeneric && bestNonDefaultFreshCwd && bestNonDefaultFreshCwd !== row.cwd) {
      nextCwd = bestNonDefaultFreshCwd
    }

    const willChangeCwd = Boolean(nextCwd && nextCwd !== row.cwd)
    const willMatchProject = Boolean(matched)
    if (!willChangeCwd && !needsTitle && !willMatchProject) {
      return this.store.getMeta(opts.sessionId)
    }

    const curMeta = (await this.store.getMeta(opts.sessionId))!
    return this.store.upsertSession(
      opts.deviceId,
      {
        ...curMeta,
        ...(willChangeCwd && nextCwd ? { cwd: nextCwd } : {}),
        ...(needsTitle && opts.latestTitle ? { title: opts.latestTitle.trim().slice(0, 500), titleSource: 'engine' as const } : {}),
      },
      undefined,
      undefined,
      projectOverride,
    )
  }

  /**
   * Background self-heal pass executed on device connect (`core.hello`):
   * 1. Resumes & un-wedges any imported external sessions stuck in `state = 'running'` from earlier interrupted imports.
   * 2. Links already-imported unassigned external sessions (`project_id IS NULL, project_pin = 'auto'`) to matching
   *    active projects on the device using their stored `cwd`, on-disk `node.session.discover` cwds, or touched file paths.
   */
  async reconcileExternalSessionsOnConnect(deviceId: string): Promise<void> {
    if (this.shuttingDown || !this.isOnline(deviceId)) return
    try {
      // Pass A: resume & reconcile any external imported sessions left running/waiting
      // (including ones whose `last_source` was updated by `commands_updated`/`mode_changed` probes).
      const wedged = (await this.db.query<{ id: string }>(
        `SELECT id
           FROM sessions
          WHERE device_id=$1
            AND started_by='device'
            AND engine_ref IS NOT NULL
            AND state IN ('running', 'waiting_user')
          ORDER BY last_at DESC
          LIMIT 50`,
        [deviceId],
      )).rows
      for (const w of wedged) {
        this.enqueueExternalAutoImport(w.id, deviceId)
      }

      // Pass A2: catch up already-imported (`last_seq > 0`) external sessions that settled as `cancelled`/`error`
      // or ended with 0 reply text after their last tool call (e.g. truncated mid-turn before the full tail arrived).
      const incompleteExternal = (await this.db.query<{ id: string }>(
        `SELECT s.id
           FROM sessions s
          WHERE s.device_id=$1
            AND s.started_by='device'
            AND s.engine_ref IS NOT NULL
            AND s.state='idle'
            AND s.last_seq > 0
            AND (
              s.last_turn_reason IN ('cancelled', 'error')
              OR NOT EXISTS (
                SELECT 1 FROM session_events e
                 WHERE e.session_id = s.id
                   AND e.kind = 'text_delta'
                   AND e.agent_path = '[]'::jsonb
                   AND e.seq > COALESCE((
                     SELECT MAX(t.seq) FROM session_events t
                      WHERE t.session_id = s.id
                        AND t.kind = 'tool_call_started'
                        AND t.agent_path = '[]'::jsonb
                   ), 0)
              )
            )
          ORDER BY s.last_at DESC
          LIMIT 30`,
        [deviceId],
      )).rows
      for (const item of incompleteExternal) {
        this.enqueueExternalAutoImport(item.id, deviceId)
      }

      // Pass B: auto-match unassigned external sessions when the device has active projects
      const projects = (await this.db.query<{ id: string; name: string; root_path: string }>(
        `SELECT id, name, root_path FROM projects WHERE device_id=$1 AND status <> 'archived' ORDER BY id`,
        [deviceId],
      )).rows
      if (projects.length === 0) return

      const unassigned = (await this.db.query<SessionRow>(
        `SELECT id, agent_id, device_id, title, title_source, model, effort, cwd, engine_ref, state, started_by, writes, task_id,
                queued_count, privacy, kind, parent_session_id, no_project, permission_mode, worker, turn_count, turn_active,
                last_seq, reset_seq, last_source, pending_requests, queue, queue_revision, created_at, last_at,
                last_turn_reason, last_preview, plan_mode, mode_id, available_modes, commands, project_id, project_pin
           FROM sessions
          WHERE device_id=$1
            AND started_by='device'
            AND kind='normal'
            AND worker=false
            AND state <> 'archived'
            AND project_id IS NULL
            AND project_pin='auto'
            AND no_project=false
          ORDER BY last_at DESC
          LIMIT 200`,
        [deviceId],
      )).rows
      if (unassigned.length === 0) return

      const touchedProjects = new Set<string>()
      const stillUnmatched: SessionRow[] = []

      for (const row of unassigned) {
        if (row.cwd && pickDeepestProject(projects, row.cwd)) {
          const updated = await this.applyImportedMetaAndProject({
            deviceId,
            sessionId: row.id,
            agentId: row.agent_id,
            latestCwd: row.cwd,
          }).catch(() => undefined)
          if (updated?.projectId) {
            touchedProjects.add(updated.projectId)
            this.fanout.publish(updated.id, { type: 'meta', session: updated })
            continue
          }
        }
        stillUnmatched.push(row)
      }

      if (stillUnmatched.length > 0 && !this.shuttingDown && this.isOnline(deviceId)) {
        const discoveredByRef = new Map<string, { cwd?: string; title?: string }>()
        const disc = await this.callDevice(deviceId, 'node.session.discover', { limit: 200 }, 20_000).catch(() => undefined)
        for (const item of disc?.sessions ?? []) {
          if (item.cwd || item.title) {
            discoveredByRef.set(`${item.agentId}\u0000${item.engineRef}`, {
              ...(item.cwd ? { cwd: item.cwd } : {}),
              ...(item.title ? { title: item.title } : {}),
            })
          }
        }
        for (const row of stillUnmatched) {
          if (this.shuttingDown) break
          const found = row.engine_ref ? discoveredByRef.get(`${row.agent_id}\u0000${row.engine_ref}`) : undefined
          const updated = await this.applyImportedMetaAndProject({
            deviceId,
            sessionId: row.id,
            agentId: row.agent_id,
            ...(found?.cwd ? { latestCwd: found.cwd } : {}),
            ...(found?.title ? { latestTitle: found.title } : {}),
          }).catch(() => undefined)
          if (updated?.projectId) {
            touchedProjects.add(updated.projectId)
            this.fanout.publish(updated.id, { type: 'meta', session: updated })
          }
        }
      }

      if (touchedProjects.size > 0) {
        const at = Date.now()
        for (const projectId of touchedProjects) {
          this.fanout.publishGlobal({ type: 'project_updated', projectId, at })
        }
      }
    } catch (err) {
      this.log.warn({ deviceId, err: err instanceof Error ? err.message : String(err) }, 'external session reconnect reconciliation failed')
    }
  }

  async discoverExternalSessions(
    deviceId: string,
    query: { agentId?: string; cwd?: string; query?: string; limit?: number } = {},
  ): Promise<ResultOf<'node.session.discover'>> {
    const dev = await this.auth.getDevice(deviceId)
    if (!dev || dev.revoked_at !== null) throw new ProtocolError('E_NOT_FOUND', 'device not found')
    if (!this.isOnline(deviceId)) throw new ProtocolError('E_DEVICE_OFFLINE', 'device is not connected', { deviceId })
    const res = await this.callDevice(
      deviceId,
      'node.session.discover',
      {
        ...(query.agentId ? { agentId: query.agentId } : {}),
        ...(query.cwd ? { cwd: query.cwd } : {}),
        ...(query.query ? { query: query.query } : {}),
        limit: query.limit ?? 100,
      },
      30_000,
    )
    const [rows, archivedRows, projects] = await Promise.all([
      this.db.query<{ id: string; agent_id: string; engine_ref: string; project_id: string | null }>(
        `SELECT id, agent_id, engine_ref, project_id FROM sessions WHERE device_id=$1 AND engine_ref IS NOT NULL AND state <> 'archived'`,
        [deviceId],
      ).then((r) => r.rows),
      this.db.query<{ id: string }>(
        `SELECT id FROM sessions WHERE device_id=$1 AND state = 'archived'`,
        [deviceId],
      ).then((r) => r.rows),
      this.db.query<{ id: string; name: string; root_path: string }>(
        `SELECT id, name, root_path FROM projects WHERE device_id=$1 AND status <> 'archived' ORDER BY id`,
        [deviceId],
      ).then((r) => r.rows),
    ])
    const existingByRef = new Map<string, { id: string; projectId: string | null }>()
    for (const r of rows) existingByRef.set(`${r.agent_id}\u0000${r.engine_ref}`, { id: r.id, projectId: r.project_id })
    const archivedIds = new Set(archivedRows.map((r) => r.id))
    const projectById = new Map(projects.map((p) => [p.id, p]))
    return {
      sessions: res.sessions.map((s) => {
        const linked = existingByRef.get(`${s.agentId}\u0000${s.engineRef}`)
        const rawImportedId = s.importedSessionId && !archivedIds.has(s.importedSessionId) ? s.importedSessionId : undefined
        const linkedId = linked?.id ?? rawImportedId
        const { importedSessionId: _drop, ...rest } = s
        const matchedProj = (linked?.projectId ? projectById.get(linked.projectId) : undefined)
          ?? (s.cwd ? pickDeepestProject(projects, s.cwd) : undefined)
        return {
          ...rest,
          ...(linkedId ? { importedSessionId: linkedId } : {}),
          ...(matchedProj ? { matchedProjectId: matchedProj.id, matchedProjectName: matchedProj.name } : {}),
        }
      }),
      ...(res.total !== undefined ? { total: res.total } : {}),
    }
  }

  async importExternalSession(input: {
    deviceId: string
    agentId: string
    engineRef: string
    cwd?: string
    title?: string
    permissionMode?: 'read' | 'write' | 'full'
    sourceStore?: string
  }): Promise<{
    session: SessionMeta
    importedEvents: number
    duplicates: number
    truncated: boolean
    alreadyImported: boolean
    project: { id: string; name: string } | null
    digest?: { entries: number; newEntries: number; rollingSummary: string | null; topics: string[] | null }
  }> {
    return this.openLanes.run(`import:${input.deviceId}:${input.agentId}:${input.engineRef}`, async () => {
      return this.importExternalSessionOnce(input)
    })
  }

  private async importExternalSessionOnce(input: {
    deviceId: string
    agentId: string
    engineRef: string
    cwd?: string
    title?: string
    permissionMode?: 'read' | 'write' | 'full'
    sourceStore?: string
  }): Promise<{
    session: SessionMeta
    importedEvents: number
    duplicates: number
    truncated: boolean
    alreadyImported: boolean
    project: { id: string; name: string } | null
    digest?: { entries: number; newEntries: number; rollingSummary: string | null; topics: string[] | null }
  }> {
    const dev = await this.auth.getDevice(input.deviceId)
    if (!dev || dev.revoked_at !== null) throw new ProtocolError('E_NOT_FOUND', 'device not found')
    await this.ensureDeviceOnline(input.deviceId)

    // If this (deviceId, agentId, engineRef) is already imported and unarchived, perform incremental sync instead of duplicating.
    const existing = (await this.db.query<{ id: string }>(
      `SELECT id FROM sessions WHERE device_id=$1 AND agent_id=$2 AND engine_ref=$3 AND state <> 'archived' ORDER BY last_at DESC LIMIT 1`,
      [input.deviceId, input.agentId, input.engineRef],
    )).rows[0]
    if (existing) {
      const synced = await this.syncExternalSession(existing.id, {
        ...(input.sourceStore ? { sourceStore: input.sourceStore } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
      })
      return { ...synced, alreadyImported: true }
    }

    const sessionId = newId('ses')
    const importStream = `import:${input.engineRef}`
    const maxBytes = Math.min(550_000, Math.max(16_384, Math.floor(this.cfg.AA_MAX_FRAME_BYTES * 0.6)))
    // Pull page 1 FIRST so we obtain authoritative cwd/title/model AND let Codex Desktop mirror copy the thread
    // into the CLI's active CODEX_HOME before `openSession` attaches the session.
    const firstPage = await this.callDevice(
      input.deviceId,
      'node.session.import_history',
      {
        agentId: input.agentId,
        engineRef: input.engineRef,
        sessionId,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.sourceStore ? { sourceStore: input.sourceStore } : {}),
        maxEvents: 300,
        maxBytes,
      },
      IMPORT_RPC_TIMEOUT_MS,
    )

    const permissionMode = input.permissionMode ?? 'full'
    const firstPageCwd = firstPage.cwd?.trim() || undefined
    const inputCwd = input.cwd?.trim() || undefined
    const firstPagePaths = extractEventFilePaths(firstPage.events as SessionEventDraft[], 200)
    const preMatch = (await this.matchProjectOnDevice(input.deviceId, input.agentId, [firstPageCwd, inputCwd]))
      ?? (await this.matchProjectFromPaths(input.deviceId, input.agentId, firstPagePaths))
    const openCwd = preMatch?.matchedCwd ?? firstPageCwd ?? inputCwd
    let opened: { session: SessionMeta }
    try {
      opened = await this.openSession({
        deviceId: input.deviceId,
        agentId: input.agentId,
        mode: 'attach',
        engineRef: input.engineRef,
        sessionId,
        ...(openCwd ? { cwd: openCwd } : {}),
        ...(preMatch ? { projectId: preMatch.project.id } : {}),
        ...(input.title || firstPage.title ? { title: input.title ?? firstPage.title } : {}),
        ...(firstPage.model ? { model: firstPage.model } : {}),
        startedBy: 'device',
        permissionMode,
        writes: permissionMode !== 'read',
      })
    } catch (err) {
      // Historical external sessions may reference a deleted/moved directory on disk (`E_VALIDATION` from
      // `node.lease.acquire` / `node.session.open`). Retry once without the stale `cwd` so the device falls
      // back to its default workspace and full conversation history still imports cleanly.
      if (openCwd && err instanceof ProtocolError && err.code === 'E_VALIDATION') {
        opened = await this.openSession({
          deviceId: input.deviceId,
          agentId: input.agentId,
          mode: 'attach',
          engineRef: input.engineRef,
          sessionId,
          ...(input.title || firstPage.title ? { title: input.title ?? firstPage.title } : {}),
          ...(firstPage.model ? { model: firstPage.model } : {}),
          startedBy: 'device',
          permissionMode,
          writes: permissionMode !== 'read',
        })
      } else {
        throw err
      }
    }

    let importedEvents = 0
    let duplicates = 0
    let truncated = firstPage.truncated
    let page = firstPage
    let prevAfterSeq: number | undefined
    let latestCwd: string | undefined = firstPageCwd
    let latestTitle: string | undefined = firstPage.title?.trim() || undefined
    const collectedPaths = new Set<string>(firstPagePaths)
    // Turn-boundary-atomic buffer: never commit an unclosed mid-turn slice while more pages are pending,
    // so a transient page failure or slow RPC can never wedge the imported session in `state = 'running'`.
    // At EOF, if the device reports `inProgress: true`, preserve the open root turn so live running state renders.
    let pending: SessionEventDraft[] = []
    let reachedEof = false
    let inProgress = false

    for (let i = 0; i < IMPORT_MAX_PAGES; i++) {
      if (page.cwd?.trim() && !isRootPathStr(page.cwd)) latestCwd = page.cwd.trim()
      if (page.title?.trim() && page.title.trim() !== '(untitled)') latestTitle = page.title.trim()
      if (page.events.length > 0) {
        const drafts = page.events as SessionEventDraft[]
        if (collectedPaths.size < 200) {
          for (const p of extractEventFilePaths(drafts, 200 - collectedPaths.size)) collectedPaths.add(p)
        }
        pending.push(...drafts)
      }
      if (!page.hasMore) {
        truncated = page.truncated
        reachedEof = true
        inProgress = page.inProgress === true || page.workingMode === 'monitoring'
        break
      }
      if (prevAfterSeq !== undefined && page.nextSourceSeq <= prevAfterSeq && page.events.length === 0) {
        truncated = page.truncated
        reachedEof = true
        inProgress = page.inProgress === true || page.workingMode === 'monitoring'
        break
      }
      // Flush only completed turns (up through the latest root `turn_ended`).
      let lastTurnEnd = -1
      for (let j = pending.length - 1; j >= 0; j--) {
        const ev = pending[j]!
        if (ev.kind === 'turn_ended' && (!Array.isArray(ev.agentPath) || ev.agentPath.length === 0)) {
          lastTurnEnd = j
          break
        }
      }
      if (lastTurnEnd >= 0) {
        const toFlush = pending.slice(0, lastTurnEnd + 1)
        pending = pending.slice(lastTurnEnd + 1)
        const appended = await this.appendImportChunks(input.deviceId, opened.session.id, toFlush)
        importedEvents += appended.accepted
        duplicates += appended.duplicates
      }
      truncated = true
      prevAfterSeq = page.nextSourceSeq
      page = await this.callDevice(
        input.deviceId,
        'node.session.import_history',
        {
          agentId: input.agentId,
          engineRef: input.engineRef,
          sessionId: opened.session.id,
          ...(openCwd ? { cwd: openCwd } : {}),
          ...(input.sourceStore ? { sourceStore: input.sourceStore } : {}),
          afterSourceSeq: page.nextSourceSeq,
          maxEvents: 300,
          maxBytes,
        },
        IMPORT_RPC_TIMEOUT_MS,
      )
    }

    const keepOpen = reachedEof && inProgress
    if (pending.length > 0) {
      const finalBatch = keepOpen
        ? pending
        : this.closeTailImportBuffer(opened.session.id, importStream, pending, Date.now())
      const appended = await this.appendImportChunks(input.deviceId, opened.session.id, finalBatch)
      importedEvents += appended.accepted
      duplicates += appended.duplicates
    }
    if (!keepOpen && (!reachedEof || importedEvents > 0)) {
      importedEvents += await this.healOpenImportTurnIfNeeded(input.deviceId, opened.session.id, importStream)
    }

    // Repair cwd (e.g. if openSession fell back to defaultCwd) and auto-match project from cwd or touched paths.
    const currentMeta = (await this.applyImportedMetaAndProject({
      deviceId: input.deviceId,
      sessionId: opened.session.id,
      agentId: input.agentId,
      latestCwd,
      inputCwd,
      latestTitle,
      touchedPaths: [...collectedPaths],
    })) ?? (await this.store.getMeta(opened.session.id)) ?? opened.session

    // Extract complete per-turn digests, rolling summary, topics, and FTS index for Super Agent / Project Board before returning.
    const digest = this.digest?.extractImportedSession
      ? await this.digest.extractImportedSession(opened.session.id, { truncated: truncated || keepOpen })
      : undefined

    const meta = (await this.store.getMeta(opened.session.id)) ?? currentMeta
    const project = meta.projectId ? await this.projectSummaryById(meta.projectId) : null
    this.fanout.publish(meta.id, { type: 'meta', session: meta })
    if (meta.projectId) {
      this.fanout.publishGlobal({ type: 'project_updated', projectId: meta.projectId, at: Date.now() })
    }
    this.analytics?.recordSessionLifecycle({
      eventType: 'session.imported',
      actorKind: 'user',
      sessionId: meta.id,
      deviceId: input.deviceId,
      agentId: input.agentId,
      payload: {
        importedEvents,
        sourceStore: input.sourceStore ?? null,
        projectId: meta.projectId ?? null,
        digestEntries: digest?.entries ?? 0,
      },
    })
    return {
      session: meta,
      importedEvents,
      duplicates,
      truncated,
      alreadyImported: false,
      project,
      ...(digest ? { digest } : {}),
    }
  }

  /**
   * Queue a proactive background full/incremental history import for an auto-synced external session
   * (triggered when `core.sessions.sync` announces a newly created post-import session or an
   * already-synced/imported session whose external store advanced).
   * Coalesces with `snapshotSession()` via `externalCatchupInFlight` and serializes per device.
   */
  enqueueExternalAutoImport(sessionId: string, deviceId: string): void {
    if (this.shuttingDown || this.externalAutoImportQueued.has(sessionId)) return
    this.externalAutoImportQueued.add(sessionId)
    void this.externalAutoImportLanes.run(deviceId, async () => {
      try {
        if (this.shuttingDown || !this.isOnline(deviceId)) return
        const row = await this.store.getRow(sessionId)
        if (!row || row.started_by !== 'device' || !row.engine_ref || row.device_id !== deviceId || row.state === 'archived') return
        if (row.last_seq > 0) {
          if (!(await this.hasOnlyImportEvents(sessionId, row.engine_ref))) return
        }
        if (row.state !== 'idle' && row.state !== 'running' && row.state !== 'waiting_user') return
        let task = this.externalCatchupInFlight.get(sessionId)
        if (!task) {
          this.externalCatchupAt.set(sessionId, Date.now())
          task = this.syncExternalSession(sessionId)
            .then((res) => {
              if (res.importedEvents > 0) this.externalCatchupAt.set(sessionId, Date.now())
            })
            .catch((err: unknown) => {
              this.log.warn({ sessionId, deviceId, err: err instanceof Error ? err.message : String(err) }, 'proactive external session auto-import failed')
            })
            .finally(() => { this.externalCatchupInFlight.delete(sessionId) })
          this.externalCatchupInFlight.set(sessionId, task)
        }
        await task
      } finally {
        this.externalAutoImportQueued.delete(sessionId)
      }
    }).catch(() => undefined)
  }

  /**
   * Read a session snapshot, lazily importing/catching up history for external (`startedBy === 'device'`) sessions
   * on first open or when all existing events come from `import:<engineRef>` (guaranteed duplicate-free).
   * Skips heavy catch-up during background sidebar prefetches (`opts.prefetch`), and coalesces per session.
   */
  async snapshotSession(
    sessionId: string,
    limit?: number,
    opts: { prefetch?: boolean } = {},
  ): Promise<Awaited<ReturnType<SessionStore['snapshot']>>> {
    const snap = await this.store.snapshot(sessionId, limit)
    const meta = snap.session
    if (opts.prefetch) return snap

    const now = Date.now()
    const isActiveSession = meta.state === 'running' || meta.state === 'waiting_user'
    const canLazyExternalSync = meta.startedBy === 'device'
      && Boolean(meta.engineRef)
      && Boolean(meta.deviceId)
      && this.isOnline(meta.deviceId!)
      && (meta.state === 'idle' || isActiveSession)
      && (snap.events.length === 0 || (await this.hasOnlyImportEvents(sessionId, meta.engineRef!)))

    if (!canLazyExternalSync) {
      // Self-heal stale running/waiting live, mixed, or long-offline sessions when opened in the UI (cooldown 15s).
      if (isActiveSession && now - (meta.lastAt ?? 0) >= 2 * 60_000) {
        const lastTry = this.externalCatchupAt.get(sessionId) ?? 0
        if (now - lastTry >= 15_000) {
          this.externalCatchupAt.set(sessionId, now)
          const settled = await this.reconcileStaleSession(sessionId, { now }).catch(() => false)
          if (settled) return this.store.snapshot(sessionId, limit)
        }
      }
      return snap
    }

    const lastTry = this.externalCatchupAt.get(sessionId) ?? 0
    const isEmpty = snap.events.length === 0
    const cooldownMs = isActiveSession ? 2_500 : isEmpty ? 3_000 : 30_000
    if (cooldownMs > 0 && now - lastTry < cooldownMs) return snap

    let task = this.externalCatchupInFlight.get(sessionId)
    if (!task) {
      this.externalCatchupAt.set(sessionId, now)
      task = this.syncExternalSession(sessionId)
        .then((res) => {
          if (res.importedEvents > 0) this.externalCatchupAt.set(sessionId, Date.now())
        })
        .catch((err: unknown) => {
          this.log.warn({ sessionId, agentId: meta.agentId, err: err instanceof Error ? err.message : String(err) }, 'lazy external session catch-up failed')
        })
        .finally(() => { this.externalCatchupInFlight.delete(sessionId) })
      this.externalCatchupInFlight.set(sessionId, task)
    }

    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      task,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 20_000)
        timer.unref()
      }),
    ]).finally(() => { if (timer) clearTimeout(timer) })

    return this.store.snapshot(sessionId, limit)
  }

  async syncExternalSession(
    sessionId: string,
    opts: { sourceStore?: string; cwd?: string } = {},
  ): Promise<{
    session: SessionMeta
    importedEvents: number
    duplicates: number
    truncated: boolean
    project: { id: string; name: string } | null
    digest?: { entries: number; newEntries: number; rollingSummary: string | null; topics: string[] | null }
  }> {
    const s = await this.store.require(sessionId)
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    await this.ensureDeviceOnline(s.device_id)
    if (!s.engine_ref) throw new ProtocolError('E_NO_ENGINE_REF', 'session has no engineRef to sync')

    const prevProjectId = s.project_id ?? null
    const importStream = `import:${s.engine_ref}`
    const isPureImport = s.last_seq === 0 || (await this.hasOnlyImportEvents(sessionId, s.engine_ref))
    const wasOpenImport = isPureImport && s.started_by === 'device' && (s.state === 'running' || s.state === 'waiting_user' || s.turn_active)
    const wedgedPreState = wasOpenImport
      ? await this.inspectOpenImportState(sessionId, importStream, s.last_at)
      : undefined
    const maxRow = (await this.db.query<{ max_seq: string | number | null }>(
      `SELECT MAX(source_seq) AS max_seq FROM session_events WHERE session_id=$1 AND source_stream=$2`,
      [sessionId, importStream],
    )).rows[0]
    const initialMaxSourceSeq = maxRow?.max_seq !== null && maxRow?.max_seq !== undefined ? Number(maxRow.max_seq) : undefined
    let afterSourceSeq = initialMaxSourceSeq
    let importedEvents = 0
    let duplicates = 0
    let truncated = false
    let latestTitle: string | undefined
    let latestCwd: string | undefined
    const collectedPaths = new Set<string>()
    let pending: SessionEventDraft[] = []
    let reachedEof = false
    let inProgress = false
    let checkedLeadingReopen = false
    let dbTurnActive = s.turn_active === true

    const MID_TURN_KINDS = new Set([
      'reasoning', 'text_delta', 'text_end', 'turn_yielded',
      'tool_call_started', 'tool_call_input', 'tool_call_input_delta', 'tool_call_progress', 'tool_call_ended',
    ])
    const maybePrependReopenTurn = async (batch: SessionEventDraft[]): Promise<SessionEventDraft[]> => {
      if (checkedLeadingReopen || batch.length === 0) return batch
      let firstMidIdx = -1
      for (let idx = 0; idx < batch.length; idx++) {
        const ev = batch[idx]!
        if (Array.isArray(ev.agentPath) && ev.agentPath.length > 0) continue
        // Already-imported range: on every page request the device re-delivers synthetic closing events attached to
        // `afterSourceSeq` (`seq <= initialMaxSourceSeq, index > 0`, see node `paginateDrafts`). They are stored
        // duplicates, not a new transcript continuation, so skip them before checking whether the turn continued.
        if (
          initialMaxSourceSeq !== undefined
          && ev.source?.streamId === importStream
          && typeof ev.source.seq === 'number'
          && ev.source.seq <= initialMaxSourceSeq
        ) {
          continue
        }
        if (ev.kind === 'user_message' || ev.kind === 'turn_started' || ev.kind === 'turn_active') {
          checkedLeadingReopen = true
          return batch
        }
        if (MID_TURN_KINDS.has(ev.kind)) {
          firstMidIdx = idx
          break
        }
      }
      if (firstMidIdx < 0) return batch
      const firstMidEv = batch[firstMidIdx]!
      checkedLeadingReopen = true
      if (dbTurnActive || initialMaxSourceSeq === undefined) return batch
      // Postgres closed the previous turn prematurely (e.g. during a tool wait or app restart), and the
      // external transcript continued the same turn without a new `user_message`. Re-open the root turn
      // with a non-colliding `(importStream, initialMaxSourceSeq, maxIndex + 1)` marker so state derives
      // `running` accurately and UI TurnHeaders stay intact!
      const idxRow = (await this.db.query<{ max_idx: string | number | null }>(
        `SELECT MAX(source_index) AS max_idx FROM session_events WHERE session_id=$1 AND source_stream=$2 AND source_seq=$3`,
        [sessionId, importStream, initialMaxSourceSeq],
      )).rows[0]
      let maxBatchIdx = 0
      for (const ev of batch) {
        if (ev.source?.streamId === importStream && ev.source.seq === initialMaxSourceSeq) {
          maxBatchIdx = Math.max(maxBatchIdx, ev.source.index ?? 0)
        }
      }
      const dbMaxIdx = idxRow?.max_idx !== null && idxRow?.max_idx !== undefined ? Number(idxRow.max_idx) : 0
      const nextIdx = Math.max(1, dbMaxIdx + 1, maxBatchIdx + 1)
      dbTurnActive = true
      const reopenEv = {
        kind: 'turn_started',
        sessionId,
        agentPath: [],
        receivedAt: firstMidEv.receivedAt,
        source: { streamId: importStream, seq: initialMaxSourceSeq, index: nextIdx },
      } as unknown as SessionEventDraft
      return [...batch.slice(0, firstMidIdx), reopenEv, ...batch.slice(firstMidIdx)]
    }

    for (let i = 0; i < IMPORT_MAX_PAGES; i++) {
      const page = await this.callDevice(
        s.device_id,
        'node.session.import_history',
        {
          agentId: s.agent_id,
          engineRef: s.engine_ref,
          sessionId,
          ...(opts.cwd || s.cwd ? { cwd: opts.cwd ?? s.cwd ?? undefined } : {}),
          ...(opts.sourceStore ? { sourceStore: opts.sourceStore } : {}),
          ...(afterSourceSeq !== undefined ? { afterSourceSeq } : {}),
          maxEvents: 300,
          maxBytes: Math.min(550_000, Math.max(16_384, Math.floor(this.cfg.AA_MAX_FRAME_BYTES * 0.6))),
        },
        IMPORT_RPC_TIMEOUT_MS,
      )
      if (page.title?.trim() && page.title.trim() !== '(untitled)') latestTitle = page.title.trim()
      if (page.cwd?.trim() && !isRootPathStr(page.cwd)) latestCwd = page.cwd.trim()
      if (page.events.length > 0) {
        const drafts = page.events as SessionEventDraft[]
        if (collectedPaths.size < 200) {
          for (const p of extractEventFilePaths(drafts, 200 - collectedPaths.size)) collectedPaths.add(p)
        }
        pending.push(...drafts)
      }
      if (!page.hasMore) {
        truncated = page.truncated
        reachedEof = true
        inProgress = page.inProgress === true || page.workingMode === 'monitoring'
        break
      }
      if (afterSourceSeq !== undefined && page.nextSourceSeq <= afterSourceSeq && page.events.length === 0) {
        truncated = page.truncated
        reachedEof = true
        inProgress = page.inProgress === true || page.workingMode === 'monitoring'
        break
      }
      // Flush only up through the latest completed root `turn_ended` while more pages remain.
      let lastTurnEnd = -1
      for (let j = pending.length - 1; j >= 0; j--) {
        const ev = pending[j]!
        if (ev.kind === 'turn_ended' && (!Array.isArray(ev.agentPath) || ev.agentPath.length === 0)) {
          lastTurnEnd = j
          break
        }
      }
      if (lastTurnEnd >= 0) {
        const toFlush = await maybePrependReopenTurn(pending.slice(0, lastTurnEnd + 1))
        pending = pending.slice(lastTurnEnd + 1)
        const appended = await this.appendImportChunks(s.device_id, sessionId, toFlush)
        importedEvents += appended.accepted
        duplicates += appended.duplicates
      }
      truncated = true
      afterSourceSeq = page.nextSourceSeq
    }

    const keepOpen = reachedEof && inProgress

    // If this session was previously wedged mid-turn (and is NO LONGER actively running in the external app),
    // close any previously-open DB tool calls that aren't closed by the incoming batch BEFORE appending the rest.
    if (!keepOpen && wedgedPreState && wedgedPreState.openCalls.length > 0 && pending.length > 0) {
      const closedInPending = new Set<string>()
      for (const ev of pending) {
        if (ev.kind === 'tool_call_ended') {
          const cid = (ev as { callId?: unknown }).callId
          if (typeof cid === 'string' && cid) closedInPending.add(cid)
        }
      }
      const unclosedPre = wedgedPreState.openCalls.filter((c) => !closedInPending.has(c.callId))
      if (unclosedPre.length > 0) {
        const baseSeq = Math.max(0, wedgedPreState.maxSourceSeq)
        const startIdx = Math.max(1, wedgedPreState.maxSourceIndexAtMaxSeq + 1)
        const repairDrafts: SessionEventDraft[] = unclosedPre.map((c, idx) => ({
          kind: 'tool_call_ended',
          callId: c.callId,
          result: 'ok',
          sessionId,
          agentPath: [],
          receivedAt: Math.max(wedgedPreState.lastReceivedAt, c.startedAt),
          source: { streamId: importStream, seq: baseSeq, index: startIdx + idx },
        } as unknown as SessionEventDraft))
        const repaired = await this.appendImportChunks(s.device_id, sessionId, repairDrafts)
        importedEvents += repaired.accepted
        duplicates += repaired.duplicates
      }
    }

    if (pending.length > 0) {
      const prepared = await maybePrependReopenTurn(pending)
      const finalBatch = keepOpen
        ? prepared
        : this.closeTailImportBuffer(sessionId, importStream, prepared, s.last_at)
      const appended = await this.appendImportChunks(s.device_id, sessionId, finalBatch)
      importedEvents += appended.accepted
      duplicates += appended.duplicates
    }

    // When the external session is finished/idle (or hit page limit), guarantee it never stays wedged in `running`.
    if (!keepOpen) {
      importedEvents += await this.healOpenImportTurnIfNeeded(s.device_id, sessionId, importStream)
    }

    await this.applyImportedMetaAndProject({
      deviceId: s.device_id,
      sessionId,
      agentId: s.agent_id,
      latestCwd,
      inputCwd: opts.cwd,
      latestTitle,
      touchedPaths: [...collectedPaths],
    })

    // Ensure Super Agent digest entries, rolling_summary, topics, and head.project_id are up to date after sync.
    const digest = this.digest?.extractImportedSession
      ? await this.digest.extractImportedSession(sessionId, { truncated: truncated || keepOpen })
      : undefined

    const meta = (await this.store.getMeta(sessionId))!
    const project = meta.projectId ? await this.projectSummaryById(meta.projectId) : null
    this.fanout.publish(meta.id, { type: 'meta', session: meta })
    if (meta.projectId && (meta.projectId !== prevProjectId || importedEvents > 0)) {
      this.fanout.publishGlobal({ type: 'project_updated', projectId: meta.projectId, at: Date.now() })
    }
    return {
      session: meta,
      importedEvents,
      duplicates,
      truncated,
      project,
      ...(digest ? { digest } : {}),
    }
  }

  // ── user-facing native session fork ──────────────────────────────────────────────────────────────────────────
  /**
   * Fork one conversation natively: the DEVICE forks its engine session (Claude JSONL fork, codex thread/fork, DSH
   * session fork, ACP session/fork) and the hub opens a NEW platform session bound to the fork (`engineRef`). Read-only
   * by default: the source may hold the cwd's write lease and a fork must never silently steal it. `E_FORK_UNSUPPORTED`
   * (with `details.hint`) when the agent cannot fork.
   */
  async forkSession(sourceId: string, upToAt?: number, upToSeq?: number): Promise<{ session: SessionMeta }> {
    const s = await this.store.require(sourceId)
    if (s.state === 'archived') {
      throw new ProtocolError('E_CONFLICT', 'archived session cannot be forked')
    }
    if (upToAt !== undefined && (!Number.isFinite(upToAt) || upToAt < 0)) {
      throw new ProtocolError('E_VALIDATION', 'upToAt must be a non-negative finite timestamp')
    }
    if (upToSeq !== undefined && (!Number.isSafeInteger(upToSeq) || upToSeq < 1)) {
      throw new ProtocolError('E_VALIDATION', 'upToSeq must be a positive integer sequence number')
    }
    const deviceId = s.device_id
    if (!deviceId) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    await this.ensureDeviceOnline(deviceId)
    const dev = await this.auth.getDevice(deviceId)
    const decl = (dev?.node_hello as NodeHello | undefined)?.agents?.find((a) => a.id === s.agent_id)
    if (decl && isSingleSessionKind(decl.kind)) {
      throw new ProtocolError('E_FORK_UNSUPPORTED', 'single-session agents cannot be forked', {
        hint: 'single-session agents have one permanent conversation',
        fork: 'none',
      } as never)
    }
    const fork = decl?.capabilities?.fork ?? 'none'
    if (fork === 'none') throw new ProtocolError('E_FORK_UNSUPPORTED', 'this agent cannot fork', { hint: 'the engine has no native fork; use a snapshot/ask instead', fork } as never)
    const preview = await this.store.previewForkCut(sourceId, { upToAt, upToSeq })
    const hasOpenTurn = s.state === 'running' || s.state === 'waiting_user' || s.turn_active === true || preview.hasOpenTurn
    const hasExplicitCut = upToAt !== undefined || upToSeq !== undefined
    let effectiveCopyUpToAt = upToAt
    let effectiveCopyUpToSeq = preview.rows.length > 0 ? preview.cutSeq : 0
    if (hasOpenTurn) {
      if (upToSeq !== undefined) {
        if (preview.lastEndSeq <= 0 || upToSeq > preview.lastEndSeq) {
          throw new ProtocolError('E_CONFLICT', 'cannot fork inside an incomplete running turn; choose a completed turn or wait for the current turn to finish')
        }
      } else if (upToAt !== undefined) {
        if (preview.lastEndAt === undefined || upToAt > preview.lastEndAt) {
          throw new ProtocolError('E_CONFLICT', 'cannot fork inside an incomplete running turn; choose a completed turn or wait for the current turn to finish')
        }
      } else {
        effectiveCopyUpToAt = preview.lastEndAt ?? 0
        effectiveCopyUpToSeq = preview.lastEndSeq > 0 ? preview.lastEndSeq : 0
      }
    }
    const cutUpToAt = upToAt ?? preview.cutAt
    const forkParams = {
      sessionId: sourceId,
      boundary: 'last_turn_end' as const,
      writes: false as const,
      ...(hasExplicitCut
        ? {
          ...(cutUpToAt !== undefined ? { upToAt: cutUpToAt } : {}),
          ...(preview.cutCompletedTurns > 0 ? { upToTurn: preview.cutCompletedTurns } : {}),
          totalCompletedTurns: preview.totalCompletedTurns,
          historicalCut: preview.historicalCut,
        }
        : {}),
    }
    let forkRef: string
    try {
      const res = await this.callDevice(deviceId, 'node.session.fork', forkParams, 20_000)
      forkRef = res.forkRef
    } catch (e) {
      if (e instanceof ProtocolError && e.code === 'E_SESSION_NOT_FOUND' && s.engine_ref) {
        await this.ensureDeviceSession(sourceId, { forceOpen: true })
        const res = await this.callDevice(deviceId, 'node.session.fork', forkParams, 20_000)
        forkRef = res.forkRef
      } else {
        throw e
      }
    }
    let forkProjectId: string | undefined
    if (s.project_id) {
      const proj = (await this.db.query<{ id: string; status: string; device_id: string; root_path: string }>(
        `SELECT id, status, device_id, root_path FROM projects WHERE id=$1`,
        [s.project_id],
      )).rows[0]
      if (
        proj
        && proj.status !== 'archived'
        && proj.device_id === deviceId
        && (!s.cwd || isPathWithinRoot(normalizeProjectPath(s.cwd), proj.root_path))
      ) {
        forkProjectId = proj.id
      }
    }
    const opened = await this.openSession({
      deviceId, agentId: s.agent_id, mode: 'resume', engineRef: forkRef, sessionId: newId('ses'),
      ...(s.title ? { title: `${s.title} (fork)` } : {}), startedBy: 'you', permissionMode: 'read', writes: false,
      ...(s.cwd ? { cwd: s.cwd } : {}),
      ...(forkProjectId ? { projectId: forkProjectId } : s.no_project ? { noProject: true } : {}),
      ...(s.model ? { model: s.model } : {}),
      ...(s.effort ? { effort: s.effort } : {}),
    })
    if (opened.session.id === sourceId) {
      throw new ProtocolError('E_FORK_UNSUPPORTED', 'fork cannot target the source session')
    }
    // A native engine fork keeps the model context, but its platform timeline starts empty. Clone the visible source
    // history (strictly locked to the previewed cut seq) into the new session inside the session lane so early resume
    // metadata events never collide with copied sequence numbers and subsequent or active turns never leak.
    await this.store.copyForkTimeline(sourceId, opened.session.id, effectiveCopyUpToAt, effectiveCopyUpToSeq)
    // Derive per-turn digest & rolling summary strictly from the forked session's truncated events (never from source).
    if (this.digest?.extractImportedSession) {
      await this.digest.extractImportedSession(opened.session.id, { truncated: false }).catch(() => undefined)
    }
    const meta = (await this.store.getMeta(opened.session.id))!
    this.fanout.publish(meta.id, { type: 'meta', session: meta })
    this.analytics?.recordSessionLifecycle({
      eventType: 'session.forked',
      actorKind: 'user',
      sessionId: meta.id,
      deviceId,
      agentId: s.agent_id,
      payload: { sourceSessionId: sourceId, upToAt: upToAt ?? null, upToSeq: upToSeq ?? null },
    })
    return { session: meta }
  }

  /**
   * Inspect root events after the latest root `turn_ended` so Hub reconciliation can close dangling open tool calls
   * and avoid duplicating final assistant reply text if already present in the timeline.
   */
  private async inspectOpenRootTurn(
    sessionId: string,
    fallbackAt: number,
  ): Promise<{
    openCalls: Array<{ callId: string; startedAt: number }>
    hasReplyAfterLastTool: boolean
    lastEventAt: number
  }> {
    const prevEnd = (await this.db.query<{ seq: string | number | null }>(
      `SELECT MAX(seq) AS seq FROM session_events WHERE session_id=$1 AND kind='turn_ended' AND agent_path='[]'::jsonb`,
      [sessionId],
    )).rows[0]?.seq
    const afterSeq = prevEnd !== null && prevEnd !== undefined ? Number(prevEnd) : 0
    const rows = (await this.db.query<{
      kind: string
      call_id: string | null
      text_val: string | null
      role_val: string | null
      received_at: string | number
    }>(
      `SELECT kind, payload->>'callId' AS call_id, payload->>'text' AS text_val, payload->>'role' AS role_val, received_at
         FROM session_events
        WHERE session_id=$1 AND seq > $2 AND agent_path='[]'::jsonb
        ORDER BY seq ASC
        LIMIT 5000`,
      [sessionId, afterSeq],
    )).rows
    const openCallMap = new Map<string, number>()
    let hasReplyAfterLastTool = false
    let lastEventAt = 0
    for (const r of rows) {
      const at = Number(r.received_at)
      if (Number.isFinite(at) && at > 0) lastEventAt = Math.max(lastEventAt, at)
      if (r.kind === 'tool_call_started' && r.call_id) {
        openCallMap.set(r.call_id, Number.isFinite(at) && at > 0 ? at : (lastEventAt || fallbackAt))
        hasReplyAfterLastTool = false
      } else if (r.kind === 'tool_call_ended' && r.call_id) {
        openCallMap.delete(r.call_id)
      } else if (r.kind === 'turn_started' || r.kind === 'user_message') {
        hasReplyAfterLastTool = false
      } else if (r.kind === 'text_delta' && r.text_val && r.text_val.trim() !== '') {
        hasReplyAfterLastTool = true
      } else if (r.kind === 'message' && r.role_val === 'agent' && r.text_val && r.text_val.trim() !== '') {
        hasReplyAfterLastTool = true
      }
    }
    return {
      openCalls: [...openCallMap.entries()].map(([callId, startedAt]) => ({ callId, startedAt })),
      hasReplyAfterLastTool,
      lastEventAt: lastEventAt > 0 ? lastEventAt : fallbackAt,
    }
  }

  /**
   * A device runtime process restarted (new node bootId): in-flight turns died with it. Finalize every running/waiting
   * session of that device with an `aborted` turn_ended (and cancel its pending app_requests) so the UI stops and the
   * owner can send the next message. Hub-originated events are appended with `deviceId: null` (no device ownership).
   */
  async finalizeInterruptedSessions(
    deviceId: string,
    reason: 'runtime_restarted' | 'device_offline' = 'runtime_restarted',
    opts: { skipSessionIds?: ReadonlySet<string> } = {},
  ): Promise<number> {
    const rows = (await this.db.query<{
      id: string; started_by: string; engine_ref: string | null; state: string; working_mode: string | null; background_tasks: Array<{ taskId: string }> | null; pending_requests: string[]; last_at: number; bot_id: string | null; executor_kind: string | null
    }>(
      `SELECT id, started_by, engine_ref, state, working_mode, background_tasks, pending_requests, last_at, bot_id, executor_kind
         FROM sessions
        WHERE device_id=$1
          AND (state IN ('running','waiting_user') OR working_mode IS NOT NULL OR jsonb_array_length(background_tasks) > 0)`,
      [deviceId],
    )).rows
    let finalized = 0
    for (const row of rows) {
      if (opts.skipSessionIds?.has(row.id)) continue
      // Purely-external imported sessions (e.g. running inside Antigravity Desktop / Claude Code / Codex Desktop)
      // survive an AnywhereAI runtime restart and are reconciled immediately by `reconcileDeviceSessionsOnConnect`.
      if (reason === 'runtime_restarted' && row.started_by === 'device' && row.engine_ref) {
        if (await this.hasOnlyImportEvents(row.id, row.engine_ref)) continue
      }
      const isTurnRunning = row.state === 'running' || row.state === 'waiting_user'
      const bgTasks = Array.isArray(row.background_tasks) ? row.background_tasks : []
      const open = isTurnRunning
        ? await this.inspectOpenRootTurn(row.id, Number(row.last_at) || Date.now()).catch(() => ({
            openCalls: [] as Array<{ callId: string; startedAt: number }>,
            hasReplyAfterLastTool: false,
            lastEventAt: Number(row.last_at) || Date.now(),
          }))
        : { openCalls: [] as Array<{ callId: string; startedAt: number }>, hasReplyAfterLastTool: false, lastEventAt: Number(row.last_at) || Date.now() }
      // Anchor synthetic interruption timestamps to the last real activity of the open turn rather than wall-clock
      // `Date.now()`, so an overnight disconnect/restart never inflates turn duration to hours.
      const endedAt = open.lastEventAt > 0 ? open.lastEventAt : (Number(row.last_at) || Date.now())
      const drafts: SessionEventDraft[] = [
        ...bgTasks.map((t) => ({
          sessionId: row.id,
          agentPath: [],
          kind: 'task_ended' as const,
          taskId: t.taskId,
          status: 'stopped' as const,
          receivedAt: endedAt,
        })),
      ] as SessionEventDraft[]
      if (isTurnRunning) {
        drafts.push(
          ...open.openCalls.map((c) => ({
            sessionId: row.id,
            agentPath: [],
            kind: 'tool_call_ended' as const,
            callId: c.callId,
            result: 'failed' as const,
            receivedAt: Math.max(endedAt, c.startedAt),
          })),
          { sessionId: row.id, agentPath: [], kind: 'turn_ended', outcome: { kind: 'aborted' }, receivedAt: endedAt },
          ...row.pending_requests.map((requestId) => ({ sessionId: row.id, agentPath: [], kind: 'app_request_cancelled' as const, requestId, receivedAt: endedAt })),
          { sessionId: row.id, agentPath: [], kind: 'notice', tone: 'warn' as const, code: reason === 'runtime_restarted' ? 'E_RUNTIME_RESTARTED' : 'E_DEVICE_OFFLINE', receivedAt: endedAt },
        )
      } else if (bgTasks.length === 0 && row.working_mode) {
        drafts.push({ sessionId: row.id, agentPath: [], kind: 'state_changed', state: 'idle', receivedAt: endedAt } as SessionEventDraft)
      }
      if (drafts.length === 0) continue
      try {
        await this.store.append(null, row.id, drafts)
        finalized++
        this.log.info({ sessionId: row.id, deviceId, reason }, 'finalized an interrupted turn after a runtime restart')
        if (isTurnRunning && row.bot_id && (row.executor_kind === 'local-cli' || row.executor_kind === 'acp')) {
          await this.tripBotCircuitBreakerForRuntimeFailure(
            row.bot_id,
            row.id,
            reason === 'runtime_restarted' ? 'E_RUNTIME_RESTARTED' : 'E_DEVICE_OFFLINE',
            reason === 'runtime_restarted'
              ? `host device ${deviceId} runtime restarted mid-turn`
              : `host device ${deviceId} disconnected mid-turn`,
          ).catch(() => undefined)
        }
      } catch (e) {
        this.log.warn({ sessionId: row.id, err: (e as Error).message }, 'could not finalize an interrupted turn')
      }
    }
    return finalized
  }

  /**
   * Apply an authoritative device status report (or offline staleness decision) to one running/waiting session,
   * serialized per session via `reconcileInFlight`. Distinguishes normal completion (recovering missed reply text
   * from native transcript or device digest) from abnormal interruption (closing dangling tools + warning notice).
   */
  private applySessionReconciliation(
    sessionId: string,
    deviceId: string | null,
    status: SessionStatusReport,
    trigger: string,
  ): Promise<boolean> {
    const existing = this.reconcileInFlight.get(sessionId)
    if (existing) return existing
    const run = (async (): Promise<boolean> => {
      const row = await this.store.getRow(sessionId)
      const hasStaleBg = (row?.working_mode ?? null) !== null || (Array.isArray(row?.background_tasks) && row.background_tasks.length > 0)
      if (!row || (row.state !== 'running' && row.state !== 'waiting_user' && !hasStaleBg)) return false
      if (
        status.state === 'running'
        || status.state === 'waiting_user'
        || status.state === 'flushing'
        || status.workingMode === 'monitoring'
        || (typeof status.activeTasks === 'number' && status.activeTasks > 0)
      ) {
        if (status.source === 'external' && row.started_by === 'device' && row.engine_ref && deviceId) {
          this.enqueueExternalAutoImport(row.id, deviceId)
        }
        return false
      }

      // 1. Pure external imported sessions: sync remaining transcript tail first so real final reply text and
      //    deterministic `import:<engineRef>` events are imported before falling back to Hub synthetic closure.
      if (
        deviceId
        && this.isOnline(deviceId)
        && row.started_by === 'device'
        && row.engine_ref
        && (await this.hasOnlyImportEvents(row.id, row.engine_ref))
      ) {
        await this.syncExternalSession(row.id).catch((err: unknown) => {
          this.log.warn({ sessionId: row.id, deviceId, err: err instanceof Error ? err.message : String(err) }, 'external session sync during reconciliation failed')
        })
        const afterSync = await this.store.getRow(row.id)
        const afterSyncBg = (afterSync?.working_mode ?? null) !== null || (Array.isArray(afterSync?.background_tasks) && afterSync.background_tasks.length > 0)
        if (!afterSync || (afterSync.state !== 'running' && afterSync.state !== 'waiting_user' && !afterSyncBg)) {
          this.log.info({ sessionId: row.id, deviceId, trigger, source: status.source }, 'reconciled external running session via transcript sync')
          return true
        }
        // Still running/waiting after sync (e.g. transcript file pruned/missing or import failed): heal with explicit outcome.
        if (afterSync.state === 'running' || afterSync.state === 'waiting_user') {
          const outcome = status.outcome === 'failed' ? 'failed' : status.outcome === 'completed' ? 'completed' : 'aborted'
          await this.healOpenImportTurnIfNeeded(deviceId, row.id, `import:${row.engine_ref}`, {
            outcome,
            ...(status.reason ? { reason: status.reason } : {}),
            ...(status.replyText ? { replyText: status.replyText } : {}),
            ...(status.endedAt !== undefined ? { endedAt: status.endedAt } : {}),
          }).catch(() => undefined)
          const afterHeal = await this.store.getRow(row.id)
          const afterHealBg = (afterHeal?.working_mode ?? null) !== null || (Array.isArray(afterHeal?.background_tasks) && afterHeal.background_tasks.length > 0)
          if (!afterHeal || (afterHeal.state !== 'running' && afterHeal.state !== 'waiting_user' && !afterHealBg)) {
            if (this.digest?.extractImportedSession) {
              await this.digest.extractImportedSession(row.id).catch(() => undefined)
            }
            this.log.info({ sessionId: row.id, deviceId, trigger, outcome }, 'reconciled wedged external session via synthetic import closure')
            return true
          }
        }
      }

      // 2. Re-read fresh row right before writing Hub-originated terminal events (guard against races with live append).
      const fresh = await this.store.getRow(sessionId)
      if (!fresh) return false
      const isTurnRunning = fresh.state === 'running' || fresh.state === 'waiting_user'
      const bgTasks = Array.isArray(fresh.background_tasks) ? fresh.background_tasks : []
      if (!isTurnRunning && !fresh.working_mode && bgTasks.length === 0) return false
      const open = isTurnRunning
        ? await this.inspectOpenRootTurn(fresh.id, Number(fresh.last_at) || Date.now()).catch(() => ({
            openCalls: [] as Array<{ callId: string; startedAt: number }>,
            hasReplyAfterLastTool: false,
            lastEventAt: Number(fresh.last_at) || Date.now(),
          }))
        : { openCalls: [] as Array<{ callId: string; startedAt: number }>, hasReplyAfterLastTool: false, lastEventAt: Number(fresh.last_at) || Date.now() }

      const isNormalComplete = status.outcome === 'completed'
      // Prefer the device's authoritative turn end time (from native transcript or digest); if unavailable
      // (crash/offline reconciliation), anchor to the turn's last real event rather than wall-clock `Date.now()`
      // so overnight stuck sessions never fabricate multi-hour durations.
      const endedAt = status.endedAt !== undefined && status.endedAt > 0
        ? Math.max(status.endedAt, open.lastEventAt)
        : (open.lastEventAt > 0 ? open.lastEventAt : (Number(fresh.last_at) || Date.now()))
      const drafts: SessionEventDraft[] = []
      for (const task of bgTasks) {
        drafts.push({
          sessionId: fresh.id,
          agentPath: [],
          kind: 'task_ended',
          taskId: task.taskId,
          status: isNormalComplete ? 'completed' : 'stopped',
          receivedAt: endedAt,
        } as SessionEventDraft)
      }
      if (isTurnRunning) {
        for (const oc of open.openCalls) {
          drafts.push({
            sessionId: fresh.id,
            agentPath: [],
            kind: 'tool_call_ended',
            callId: oc.callId,
            result: isNormalComplete ? 'ok' : 'failed',
            receivedAt: Math.max(endedAt, oc.startedAt),
          } as SessionEventDraft)
        }
        if (isNormalComplete && !open.hasReplyAfterLastTool && status.replyText && status.replyText.trim() !== '') {
          drafts.push({
            sessionId: fresh.id,
            agentPath: [],
            kind: 'text_delta',
            text: status.replyText.trim(),
            receivedAt: endedAt,
          } as SessionEventDraft)
        }
        drafts.push({
          sessionId: fresh.id,
          agentPath: [],
          kind: 'turn_ended',
          outcome: isNormalComplete
            ? { kind: 'completed' }
            : status.outcome === 'failed'
              ? { kind: 'failed', failure: 'runtime_exited', reason: status.reason ?? 'device runtime exited unexpectedly' }
              : { kind: 'aborted' },
          receivedAt: endedAt,
        } as SessionEventDraft)
        for (const requestId of fresh.pending_requests) {
          drafts.push({
            sessionId: fresh.id,
            agentPath: [],
            kind: 'app_request_cancelled',
            requestId,
            receivedAt: endedAt,
          } as SessionEventDraft)
        }
        if (!isNormalComplete) {
          const noticeCode = status.reason === 'device_offline_stale'
            ? 'E_DEVICE_OFFLINE'
            : status.outcome === 'failed'
              ? 'E_RUNTIME_EXITED'
              : 'E_SESSION_RECONCILED'
          drafts.push({
            sessionId: fresh.id,
            agentPath: [],
            kind: 'notice',
            tone: 'warn',
            code: noticeCode,
            ...(status.reason ? { text: status.reason } : {}),
            receivedAt: endedAt,
          } as SessionEventDraft)
        }
      } else if (bgTasks.length === 0 && fresh.working_mode) {
        drafts.push({
          sessionId: fresh.id,
          agentPath: [],
          kind: 'state_changed',
          state: 'idle',
          receivedAt: endedAt,
        } as SessionEventDraft)
      }

      await this.store.append(null, fresh.id, drafts)
      if (deviceId && this.isOnline(deviceId) && this.digest?.pullFromDevice) {
        void this.digest.pullFromDevice(fresh.id).catch(() => undefined)
      }
      this.log.info(
        { sessionId: fresh.id, deviceId, trigger, source: status.source, outcome: status.outcome ?? 'aborted', recoveredReply: Boolean(isNormalComplete && !open.hasReplyAfterLastTool && status.replyText) },
        'reconciled stuck running/waiting session to idle',
      )
      return true
    })().finally(() => {
      if (this.reconcileInFlight.get(sessionId) === run) this.reconcileInFlight.delete(sessionId)
    })
    this.reconcileInFlight.set(sessionId, run)
    return run
  }

  /**
   * Ask an online device (`node.sessions.status`) for the real runtime/transcript status of its running/waiting
   * sessions and reconcile any that have already completed or died. Gracefully degrades on older nodes lacking the RPC.
   */
  async reconcileRunningSessionsForDevice(
    deviceId: string,
    opts: {
      trigger?: string
      sessionIds?: readonly string[]
      skipSessionIds?: ReadonlySet<string>
      minSilentMs?: number
      staleFallbackMs?: number
      now?: number
    } = {},
  ): Promise<number> {
    if (this.shuttingDown || !this.isOnline(deviceId)) return 0
    const now = opts.now ?? Date.now()
    const trigger = opts.trigger ?? 'reconcile'
    const filterIds = opts.sessionIds && opts.sessionIds.length > 0 ? new Set(opts.sessionIds) : undefined
    const rows = (await this.db.query<{
      id: string; agent_id: string; engine_ref: string | null; cwd: string | null; started_by: string; turn_count: number; last_at: number; state: string
    }>(
      `SELECT id, agent_id, engine_ref, cwd, started_by, turn_count, last_at, state
         FROM sessions
        WHERE device_id=$1
          AND (state IN ('running','waiting_user') OR working_mode IS NOT NULL OR jsonb_array_length(background_tasks) > 0)
        ORDER BY last_at DESC
        LIMIT 200`,
      [deviceId],
    )).rows.filter((r) => {
      if (filterIds && !filterIds.has(r.id)) return false
      if (opts.skipSessionIds?.has(r.id)) return false
      if (opts.minSilentMs !== undefined && now - Number(r.last_at) < opts.minSilentMs) return false
      return true
    })
    if (rows.length === 0) return 0

    let statuses: SessionStatusReport[] | undefined
    try {
      const res = await this.callDevice(
        deviceId,
        'node.sessions.status',
        {
          sessions: rows.map((r) => ({
            sessionId: r.id,
            agentId: r.agent_id,
            ...(r.engine_ref ? { engineRef: r.engine_ref } : {}),
            ...(r.cwd ? { cwd: r.cwd } : {}),
            startedBy: (r.started_by === 'you' || r.started_by === 'chief' || r.started_by === 'device') ? r.started_by : undefined,
            turnCount: Number(r.turn_count) || 0,
            lastAt: Number(r.last_at) || undefined,
          })),
        },
        20_000,
      )
      statuses = res.statuses
    } catch (err) {
      const code = err instanceof ProtocolError ? err.code : undefined
      if (code === 'E_UNSUPPORTED_METHOD') {
        // Older node without `node.sessions.status`: still reconcile external imported sessions via `syncExternalSession`,
        // and only force-close live sessions if they exceed the explicit long staleness fallback.
        let fixed = 0
        for (const r of rows) {
          if (r.started_by === 'device' && r.engine_ref && (await this.hasOnlyImportEvents(r.id, r.engine_ref))) {
            await this.syncExternalSession(r.id).catch(() => undefined)
            const after = await this.store.getRow(r.id)
            if (after && after.state !== 'running' && after.state !== 'waiting_user') fixed++
          } else if (opts.staleFallbackMs !== undefined && now - Number(r.last_at) >= opts.staleFallbackMs) {
            const ok = await this.applySessionReconciliation(
              r.id,
              deviceId,
              { sessionId: r.id, state: 'idle', source: 'none', outcome: 'aborted', reason: 'stale_session_no_activity' },
              `${trigger}:legacy_stale`,
            )
            if (ok) fixed++
          }
        }
        return fixed
      }
      this.log.warn({ deviceId, trigger, code, err: err instanceof Error ? err.message : String(err) }, 'node.sessions.status probe failed')
      return 0
    }

    const byId = new Map((statuses ?? []).map((s) => [s.sessionId, s]))
    let reconciled = 0
    for (const r of rows) {
      if (this.shuttingDown) break
      const st = byId.get(r.id)
      if (!st) continue
      const changed = await this.applySessionReconciliation(r.id, deviceId, st, trigger).catch((err: unknown) => {
        this.log.warn({ sessionId: r.id, deviceId, err: err instanceof Error ? err.message : String(err) }, 'session reconciliation failed')
        return false
      })
      if (changed) reconciled++
    }
    return reconciled
  }

  /**
   * Full connect/reconnect reconciliation triggered right after `core.hello`:
   * 1. Immediately queries `node.sessions.status` for all running/waiting sessions NOT currently draining outbox.
   * 2. If `pendingOutboxSessions` were reported in `core.hello`, schedules a bounded follow-up pass in case
   *    `core.outbox.drained` does not arrive (e.g. outbox events were pruned or dropped).
   * 3. Runs external session project auto-matching (`reconcileExternalSessionsOnConnect`).
   */
  async reconcileDeviceSessionsOnConnect(
    deviceId: string,
    opts: {
      bootChanged?: boolean
      activeSessions?: readonly LiveSessionReport[] | undefined
      pendingOutboxSessions?: readonly string[] | undefined
    } = {},
  ): Promise<void> {
    if (this.shuttingDown || !this.isOnline(deviceId)) return
    const pendingSet = new Set(opts.pendingOutboxSessions ?? [])
    const prevTimer = this.connectReconcileTimers.get(deviceId)
    if (prevTimer) {
      clearTimeout(prevTimer)
      this.connectReconcileTimers.delete(deviceId)
    }
    if (pendingSet.size > 0) {
      // Track deferred post-reconnect outbox sessions BEFORE awaiting the immediate probe so an early
      // `core.outbox.drained` notification reconciles them cleanly without opening the door to live-stream probes.
      this.pendingOutboxReconcile.set(deviceId, new Set(pendingSet))
    } else {
      this.pendingOutboxReconcile.delete(deviceId)
    }
    await this.reconcileRunningSessionsForDevice(deviceId, {
      trigger: opts.bootChanged ? 'connect_new_boot' : 'connect_reconnect',
      ...(pendingSet.size > 0 ? { skipSessionIds: pendingSet } : {}),
    }).catch(() => 0)

    const remainingPending = this.pendingOutboxReconcile.get(deviceId)
    if (remainingPending && remainingPending.size > 0 && !this.shuttingDown && this.isOnline(deviceId)) {
      const timer = setTimeout(() => {
        this.connectReconcileTimers.delete(deviceId)
        const leftover = this.pendingOutboxReconcile.get(deviceId)
        this.pendingOutboxReconcile.delete(deviceId)
        if (!leftover || leftover.size === 0) return
        void this.reconcileRunningSessionsForDevice(deviceId, {
          trigger: 'connect_outbox_followup',
          sessionIds: [...leftover],
        }).catch(() => 0)
      }, 3_500)
      timer.unref?.()
      this.connectReconcileTimers.set(deviceId, timer)
    }

    await this.reconcileExternalSessionsOnConnect(deviceId)
  }

  /**
   * Handle `core.outbox.drained` notifications from a device: only reconcile sessions that were actually
   * deferred on connect (`pendingOutboxSessions`), ignoring normal online live-streaming outbox flushes
   * (including from older nodes that emit `core.outbox.drained` on every batch).
   */
  async handleOutboxDrained(deviceId: string, sessionIds?: readonly string[]): Promise<number> {
    if (this.shuttingDown || !this.isOnline(deviceId)) return 0
    const pending = this.pendingOutboxReconcile.get(deviceId)
    if (!pending || pending.size === 0) return 0
    const matched = Array.isArray(sessionIds) && sessionIds.length > 0
      ? [...new Set(sessionIds)].filter((id) => pending.has(id))
      : [...pending]
    if (matched.length === 0) return 0
    for (const id of matched) pending.delete(id)
    if (pending.size === 0) {
      this.pendingOutboxReconcile.delete(deviceId)
      const timer = this.connectReconcileTimers.get(deviceId)
      if (timer) {
        clearTimeout(timer)
        this.connectReconcileTimers.delete(deviceId)
      }
    }
    return this.reconcileRunningSessionsForDevice(deviceId, {
      trigger: 'outbox_drained',
      sessionIds: matched,
    })
  }

  /**
   * Targeted single-session reconciliation (used by `ChiefService.scanStuck` right before firing `agent_stuck`).
   * Returns `true` if the session is no longer running/waiting (already settled or reconciled just now).
   */
  async reconcileStaleSession(
    sessionId: string,
    opts: { offlineStaleMs?: number; legacyOnlineStaleMs?: number; finalizeOfflineDevices?: boolean; now?: number } = {},
  ): Promise<boolean> {
    if (this.shuttingDown) return false
    const now = opts.now ?? Date.now()
    const offlineStaleMs = opts.offlineStaleMs ?? 60 * 60_000
    const legacyOnlineStaleMs = opts.legacyOnlineStaleMs ?? 4 * 60 * 60_000
    const row = await this.store.getRow(sessionId)
    if (!row || (row.state !== 'running' && row.state !== 'waiting_user')) return true
    if (row.device_id && this.isOnline(row.device_id)) {
      await this.reconcileRunningSessionsForDevice(row.device_id, {
        trigger: 'stuck_probe',
        sessionIds: [sessionId],
        staleFallbackMs: legacyOnlineStaleMs,
        now,
      })
      const after = await this.store.getRow(sessionId)
      return !after || (after.state !== 'running' && after.state !== 'waiting_user')
    }
    if (row.device_id !== null && opts.finalizeOfflineDevices !== true) {
      const dev = (await this.db.query<{ revoked_at: number | string | null }>(
        `SELECT revoked_at FROM devices WHERE id=$1`,
        [row.device_id],
      )).rows[0]
      // A healthy paired device that is merely offline may still be running the turn locally or holding its
      // completion in `outbox.jsonl`. Preserve Hub state until reconnect unless the device is revoked/missing.
      if (dev && dev.revoked_at === null) return false
    }
    const offSince = row.device_id ? this.offlineSinceOf(row.device_id) : undefined
    const staleThreshold = row.device_id === null ? 15 * 60_000 : offlineStaleMs
    if (
      now - Number(row.last_at) >= staleThreshold
      && (row.device_id === null || (offSince !== undefined && now - offSince >= offlineStaleMs))
    ) {
      return this.applySessionReconciliation(
        row.id,
        row.device_id,
        {
          sessionId: row.id,
          state: 'missing',
          source: 'none',
          outcome: 'failed',
          reason: row.device_id === null ? 'orphan_session_no_device' : 'device_offline_stale',
          endedAt: Number(row.last_at) || now,
        },
        'stuck_offline_stale',
      )
    }
    return false
  }

  /**
   * Periodic & startup self-healing sweep across ALL stuck `running`/`waiting_user` sessions in Postgres:
   * - Online devices (silent >= `onlineIdleMs`, default 2 min): queries `node.sessions.status` to recover completions or mark crashes.
   * - Orphan sessions (`device_id IS NULL`) or revoked devices (silent & offline >= `offlineStaleMs`, default 60 min): heals historical stuck sessions cleanly.
   * - Active paired devices that are merely offline are preserved so running turns can finish locally and resync on reconnect (unless `finalizeOfflineDevices: true` is explicitly passed).
   */
  async reconcileStaleSessions(opts: {
    onlineIdleMs?: number
    offlineStaleMs?: number
    legacyOnlineStaleMs?: number
    startupOnlyOffline?: boolean
    finalizeOfflineDevices?: boolean
    now?: number
  } = {}): Promise<number> {
    if (this.shuttingDown) return 0
    const now = opts.now ?? Date.now()
    const onlineIdleMs = opts.onlineIdleMs ?? 2 * 60_000
    const offlineStaleMs = opts.offlineStaleMs ?? 60 * 60_000
    const legacyOnlineStaleMs = opts.legacyOnlineStaleMs ?? 4 * 60 * 60_000
    const rows = (await this.db.query<{
      id: string; device_id: string | null; last_at: number; state: string; dev_exists: boolean; device_revoked_at: number | string | null
    }>(
      `SELECT s.id, s.device_id, s.last_at, s.state,
              (d.id IS NOT NULL) AS dev_exists,
              d.revoked_at AS device_revoked_at
         FROM sessions s
         LEFT JOIN devices d ON d.id = s.device_id
        WHERE s.state IN ('running','waiting_user') AND s.state <> 'archived'
        ORDER BY s.last_at ASC
        LIMIT 200`,
    )).rows
    if (rows.length === 0) return 0

    let reconciled = 0
    const onlineByDevice = new Map<string, string[]>()
    for (const r of rows) {
      if (this.shuttingDown) break
      if (r.device_id && this.isOnline(r.device_id)) {
        if (opts.startupOnlyOffline) continue
        if (now - Number(r.last_at) >= onlineIdleMs) {
          const list = onlineByDevice.get(r.device_id) ?? []
          list.push(r.id)
          onlineByDevice.set(r.device_id, list)
        }
        continue
      }
      // Preserve sessions belonging to healthy (non-revoked) offline paired devices so unstable networks never
      // prematurely abort work that is still running or awaiting outbox flush on the device.
      const isRevokedOrMissingDevice = r.device_id === null || !r.dev_exists || r.device_revoked_at !== null
      if (!isRevokedOrMissingDevice && opts.finalizeOfflineDevices !== true) continue
      // Orphan session or revoked device: reconcile once both inactivity and offline duration exceed threshold.
      const staleThreshold = r.device_id === null ? 15 * 60_000 : offlineStaleMs
      const offSince = r.device_id ? this.offlineSince.get(r.device_id) : undefined
      const offlineLongEnough = r.device_id === null
        ? true
        : (offSince !== undefined
          ? now - offSince >= offlineStaleMs
          : (!opts.startupOnlyOffline && now - this.startedAt >= offlineStaleMs))
      if (now - Number(r.last_at) >= staleThreshold && offlineLongEnough) {
        const ok = await this.applySessionReconciliation(
          r.id,
          r.device_id,
          {
            sessionId: r.id,
            state: 'missing',
            source: 'none',
            outcome: 'failed',
            reason: r.device_id === null ? 'orphan_session_no_device' : 'device_offline_stale',
            endedAt: Number(r.last_at) || now,
          },
          opts.startupOnlyOffline ? 'startup_offline_stale' : 'periodic_offline_stale',
        ).catch(() => false)
        if (ok) reconciled++
      }
    }

    for (const [devId, sids] of onlineByDevice) {
      if (this.shuttingDown) break
      reconciled += await this.reconcileRunningSessionsForDevice(devId, {
        trigger: 'periodic',
        sessionIds: sids,
        staleFallbackMs: legacyOnlineStaleMs,
        now,
      }).catch(() => 0)
    }
    return reconciled
  }

  // ── read-only file access for the inspector panel ─────────────────────────────────────────────────────────────
  /**
   * Resolve which online device should serve read-only inspector file requests for `sessionId`.
   * Normal sessions always read from `s.device_id`; Managed Project Bot sessions route project paths
   * to the project's bound `device_id` (while paths explicitly under the bot host's own cwd stay local to it).
   */
  private async resolveFileTarget(sessionId: string, rawPath: string): Promise<{ deviceId: string; path: string }> {
    const s = await this.store.require(sessionId)
    const proj = (await this.db.query<{ device_id: string; root_path: string }>(
      `SELECT device_id, root_path FROM projects WHERE bot_session_id = $1 AND status <> 'archived' LIMIT 1`,
      [sessionId],
    )).rows[0]
    if (proj && proj.device_id && proj.device_id !== s.device_id) {
      const resolvedPath = rawPath.trim() === '.' ? proj.root_path : rawPath
      const botCwd = s.cwd?.replace(/[\\/]+$/, '')
      const onBotHost = Boolean(
        botCwd && (resolvedPath === botCwd || resolvedPath.startsWith(`${botCwd}/`) || resolvedPath.startsWith(`${botCwd}\\`)),
      )
      if (!onBotHost) {
        const targetId = await this.resolveDeviceForRead(proj.device_id)
        return { deviceId: targetId, path: resolvedPath }
      }
    }
    const deviceId = s.device_id
    if (!deviceId) {
      throw new ProtocolError('E_NOT_FOUND', 'session has no paired device', { reason: 'device_not_found' })
    }
    const targetId = await this.resolveDeviceForRead(deviceId)
    return { deviceId: targetId, path: rawPath }
  }
  /** Validate lexical path rules before forwarding a read-only device file call (the device node re-validates + enforces OS/SSH permissions). */
  private assertDeviceReadPath(rawPath: string): string {
    const trimmed = rawPath.trim()
    if (!trimmed || trimmed.length > 4_000 || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) {
      throw new ProtocolError('E_VALIDATION', 'path must be a non-empty device path', { field: 'path' })
    }
    if (trimmed.split(/[\\/]+/).includes('..')) {
      throw new ProtocolError('E_VALIDATION', "path must not contain '..'", { field: 'path' })
    }
    const isAbsOrTilde =
      trimmed.startsWith('/') ||
      trimmed === '~' ||
      trimmed.startsWith('~/') ||
      trimmed.startsWith('~\\') ||
      /^[A-Za-z]:[\\/]/.test(trimmed)
    if (!isAbsOrTilde) {
      throw new ProtocolError('E_VALIDATION', 'path must be an absolute device path or start with ~/', { field: 'path' })
    }
    return trimmed
  }

  /**
   * Verify a paired device exists, is not revoked (transparently following an already-superseded ID ONLY to an active
   * non-revoked device with the exact same strong identity), and is currently online for read-only file preview.
   */
  private async resolveDeviceForRead(deviceId: string): Promise<string> {
    const row = (await this.db.query<{ id: string; revoked_at: number | string | null; node_hello: NodeHello | null }>(
      `SELECT id, revoked_at, node_hello FROM devices WHERE id = $1`,
      [deviceId],
    )).rows[0]
    if (!row) {
      throw new ProtocolError('E_NOT_FOUND', 'device not found', { deviceId, reason: 'device_not_found' })
    }
    let targetId = row.id
    if (row.revoked_at !== null) {
      const successor = await this.resolveSupersededDeviceId(row.id, row.node_hello)
      if (!successor) {
        throw new ProtocolError('E_FORBIDDEN', 'device is revoked', { deviceId, reason: 'device_revoked' })
      }
      targetId = successor
    }
    await this.ensureDeviceOnline(targetId)
    return targetId
  }

  /** Read one file directly from a paired device (read-only; subject to existing device path permissions). */
  async readDeviceFile(deviceId: string, path: string, maxBytes?: number): Promise<ResultOf<'node.file.read'>> {
    const devId = await this.resolveDeviceForRead(deviceId)
    const cleanPath = this.assertDeviceReadPath(path)
    return this.callDevice(devId, 'node.file.read', { path: cleanPath, ...(maxBytes !== undefined ? { maxBytes } : {}) }, 25_000)
  }

  /** Stat one file or directory directly on a paired device (read-only; subject to existing device path permissions). */
  async statDeviceFile(deviceId: string, path: string): Promise<ResultOf<'node.file.stat'>> {
    const devId = await this.resolveDeviceForRead(deviceId)
    const cleanPath = this.assertDeviceReadPath(path)
    return this.callDevice(devId, 'node.file.stat', { path: cleanPath }, 25_000)
  }

  /** Read one binary range `[offset, offset+length)` directly from a paired device as base64 (read-only). */
  async readDeviceFileChunk(deviceId: string, path: string, offset: number, length: number): Promise<ResultOf<'node.file.read_chunk'>> {
    const devId = await this.resolveDeviceForRead(deviceId)
    const cleanPath = this.assertDeviceReadPath(path)
    return this.callDevice(devId, 'node.file.read_chunk', { path: cleanPath, offset, length }, 30_000)
  }

  /** List one directory directly on a paired device for the right-hand file explorer (read-only). */
  async listDeviceFiles(deviceId: string, path: string): Promise<ResultOf<'node.file.list'>> {
    const devId = await this.resolveDeviceForRead(deviceId)
    const cleanPath = path.trim() === '.' ? '~' : this.assertDeviceReadPath(path)
    return this.callDevice(devId, 'node.file.list', { path: cleanPath }, 25_000)
  }

  /** Read one file from the session's device (the device's workspace/home scopes apply). No retry ledger: read-only. */
  async readFile(sessionId: string, path: string, maxBytes?: number): Promise<ResultOf<'node.file.read'>> {
    const target = await this.resolveFileTarget(sessionId, path)
    return this.callDevice(target.deviceId, 'node.file.read', { path: target.path, ...(maxBytes !== undefined ? { maxBytes } : {}) }, 25_000)
  }
  /** Stat one file or directory on the session's device (size, mtime, kind, MIME). Read-only. */
  async statFile(sessionId: string, path: string): Promise<ResultOf<'node.file.stat'>> {
    const target = await this.resolveFileTarget(sessionId, path)
    return this.callDevice(target.deviceId, 'node.file.stat', { path: target.path }, 25_000)
  }
  /** Read one binary range `[offset, offset+length)` from the session's device as base64. Read-only. */
  async readFileChunk(sessionId: string, path: string, offset: number, length: number): Promise<ResultOf<'node.file.read_chunk'>> {
    const target = await this.resolveFileTarget(sessionId, path)
    return this.callDevice(target.deviceId, 'node.file.read_chunk', { path: target.path, offset, length }, 30_000)
  }
  /** List one directory for the inspector's file picker. */
  async listFiles(sessionId: string, path: string): Promise<ResultOf<'node.file.list'>> {
    const target = await this.resolveFileTarget(sessionId, path)
    return this.callDevice(target.deviceId, 'node.file.list', { path: target.path }, 25_000)
  }

  // ── subagents (right-hand inspector panel, 2026-11-22 contract §1) ────────────────────────────────────────────
  /**
   * Child-session catalog of one platform session (`node.subagent.list`). A device that exists but cannot answer
   * (`E_AGENT_UNAVAILABLE` / `E_SUBAGENT_UNAVAILABLE`, or an older node that does not know the method) degrades to
   * `{supported:false, subagents:[]}` so the UI can fall back to an event-derived list; an offline device or an unknown
   * session stays a real error. Read-only: no retry ledger, no side effect.
   */
  async listSubagents(sessionId: string): Promise<ResultOf<'node.subagent.list'>> {
    const s = await this.store.require(sessionId)
    const deviceId = s.device_id
    if (!deviceId) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    await this.ensureDeviceOnline(deviceId)
    try {
      // Bounded read: opening a cold engine can take a moment, but a catalog must not hang the panel.
      return await this.callDevice(deviceId, 'node.subagent.list', { sessionId }, 15_000)
    } catch (e) {
      if (e instanceof ProtocolError && (e.code === 'E_AGENT_UNAVAILABLE' || e.code === 'E_SUBAGENT_UNAVAILABLE' || e.code === 'E_UNSUPPORTED_METHOD')) {
        this.log.debug({ sessionId, deviceId, code: e.code }, 'device cannot list subagents; degrading to unsupported')
        return { supported: false, subagents: [] }
      }
      throw e
    }
  }

  /**
   * Continue one `continuable` child (`node.subagent.prompt`). This is a side effect: the route never auto-retries, and the
   * device's own code (E_SUBAGENT_NOT_RESUMABLE / E_SUBAGENT_UNAVAILABLE) travels through untouched; a lost connection
   * already surfaces as E_OUTCOME_UNKNOWN from the device link.
   */
  async promptSubagent(sessionId: string, childId: string, input: { text: string; delivery: 'queue' | 'steer'; requestId?: string | undefined }): Promise<ResultOf<'node.subagent.prompt'>> {
    const s = await this.store.require(sessionId)
    const deviceId = s.device_id
    if (!deviceId) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    await this.ensureDeviceOnline(deviceId)
    return this.callDevice(deviceId, 'node.subagent.prompt', { sessionId, childId, text: input.text, delivery: input.delivery, ...(input.requestId !== undefined ? { requestId: input.requestId } : {}) })
  }

  // ── bots (2026-11-22 bot round) ──────────────────────────────────────────────────────────────────────────────
  /** The unarchived conversation of a single-session agent (chief / Bot), when it has one. */
  private async singleSessionRow(deviceId: string, agentId: string): Promise<string | undefined> {
    // A worker session is an extra conversation, never the single-session agent's permanent one.
    return (await this.db.query<{ id: string }>(
      `SELECT id FROM sessions WHERE device_id=$1 AND agent_id=$2 AND kind='normal' AND worker=false AND state<>'archived' ORDER BY created_at, id LIMIT 1`,
      [deviceId, agentId])).rows[0]?.id
  }

  clearSessionInjectionState(sessionId: string): void {
    this.hubInjectionState.delete(sessionId)
  }

  /** Trip a non-DSH Bot's circuit breaker idempotently on mid-run disconnect, process crash, or auth expiration. */
  private async tripBotCircuitBreakerForRuntimeFailure(
    botId: string,
    sessionId: string | null,
    causeCode: string,
    reason: string,
  ): Promise<void> {
    if (!this.botRegistry || this.shuttingDown) return
    const bot = await this.botRegistry.getBot(botId).catch(() => undefined)
    if (!bot || bot.status === 'deleted') return
    if (bot.executorKind !== 'local-cli' && bot.executorKind !== 'acp') return
    if (bot.runtimeHealth === 'circuit_open' || bot.circuitBreaker?.open === true) return

    const fullReason = `${causeCode}: ${reason}`.slice(0, 900)
    await this.botRegistry.tripCircuitBreaker(botId, {
      code: 'E_BOT_CIRCUIT_OPEN',
      reason: fullReason,
    })
    if (sessionId) {
      const isAuth = causeCode === 'E_UNAUTHENTICATED'
      const text = isAuth
        ? `执行器认证已失效或过期（${fullReason}），已触发熔断并停止执行，防止静默降级。请重新完成登录/更新独立凭据，或点击「一键切回服务端默认执行器」无损恢复。`
        : `执行器运行中断连或异常退出（${fullReason}），已触发熔断并停止执行。请点击「一键切回服务端默认执行器」无损恢复。`
      await this.store.append(null, sessionId, [{
        sessionId,
        agentPath: [],
        kind: 'notice',
        tone: 'error',
        code: 'E_BOT_CIRCUIT_OPEN',
        text,
        receivedAt: Date.now(),
      }]).catch(() => undefined)
    }
  }

  private async handleBotSessionRuntimeEventFailure(sessionId: string, causeCode: string, reason: string): Promise<void> {
    const row = (await this.db.query<{ bot_id: string | null; executor_kind: string | null }>(
      `SELECT bot_id, executor_kind FROM sessions WHERE id = $1 LIMIT 1`,
      [sessionId],
    )).rows[0]
    if (!row?.bot_id) return
    if (row.executor_kind !== 'local-cli' && row.executor_kind !== 'acp') return
    await this.tripBotCircuitBreakerForRuntimeFailure(row.bot_id, sessionId, causeCode, reason)
  }

  /**
   * When a DeviceNode hosting active non-DSH (`local-cli` / `acp`) Bot sessions disconnects past grace,
   * finalize the interrupted turns cleanly and trip each affected Bot's circuit breaker immediately so the user
   * sees the one-click fallback banner instead of an infinite spinner or silent downgrade.
   */
  private async handleDeviceOfflineForRunningBots(deviceId: string): Promise<void> {
    if (this.isOnline(deviceId) || this.shuttingDown) return
    const rows = (await this.db.query<{
      id: string
      bot_id: string
      executor_kind: string
      state: string
      pending_requests: string[]
      last_at: number
    }>(
      `SELECT id, bot_id, executor_kind, state, pending_requests, last_at
         FROM sessions
        WHERE device_id = $1
          AND bot_id IS NOT NULL
          AND executor_kind IN ('local-cli', 'acp')
          AND state IN ('running', 'waiting_user')`,
      [deviceId],
    )).rows
    for (const row of rows) {
      const open = await this.inspectOpenRootTurn(row.id, Number(row.last_at) || Date.now()).catch(() => ({
        openCalls: [] as Array<{ callId: string; startedAt: number }>,
        hasReplyAfterLastTool: false,
        lastEventAt: Number(row.last_at) || Date.now(),
      }))
      const endedAt = open.lastEventAt > 0 ? open.lastEventAt : (Number(row.last_at) || Date.now())
      const drafts: SessionEventDraft[] = [
        ...open.openCalls.map((c) => ({
          sessionId: row.id,
          agentPath: [],
          kind: 'tool_call_ended' as const,
          callId: c.callId,
          result: 'failed' as const,
          receivedAt: Math.max(endedAt, c.startedAt),
        })),
        { sessionId: row.id, agentPath: [], kind: 'turn_ended' as const, outcome: { kind: 'aborted' as const }, receivedAt: endedAt },
        ...row.pending_requests.map((requestId) => ({
          sessionId: row.id,
          agentPath: [],
          kind: 'app_request_cancelled' as const,
          requestId,
          receivedAt: endedAt,
        })),
      ]
      await this.store.append(null, row.id, drafts).catch(() => undefined)
      await this.tripBotCircuitBreakerForRuntimeFailure(
        row.bot_id,
        row.id,
        'E_DEVICE_OFFLINE',
        `host device ${deviceId} disconnected mid-turn`,
      )
    }
  }

  /** Mint or reuse this Bot's own independent revocable bearer token for isolated `claude`/`codex`/`antigravity` execution. */
  async ensureExecutorBotToken(botId: string, deviceId: string, engine: 'claude' | 'codex' | 'antigravity'): Promise<string> {
    const cached = this.executorBotTokens.get(botId)
    if (cached && cached.deviceId === deviceId && cached.engine === engine) {
      return cached.token
    }
    const bot = await this.botRegistry?.getBot(botId)
    if (!bot || bot.status === 'deleted') {
      throw new ProtocolError('E_NOT_FOUND', 'bot not found for executor token provisioning', { botId })
    }
    let previousTokenId = cached?.tokenId
    if (!previousTokenId) {
      const prevRow = (await this.db.query<{ active_executor_token_id: string | null }>(
        `SELECT active_executor_token_id FROM bots WHERE id = $1`,
        [botId],
      ).catch(() => ({ rows: [] as Array<{ active_executor_token_id: string | null }> }))).rows[0]
      if (prevRow?.active_executor_token_id) previousTokenId = prevRow.active_executor_token_id
    }
    const issued = await this.auth.issueExecutorBotToken({
      botId: bot.id,
      botKind: bot.kind,
      deviceId,
      projectId: bot.projectId,
      ...(previousTokenId ? { previousTokenId } : {}),
    })
    await this.db.query(
      `UPDATE bots SET active_executor_token_id = $2 WHERE id = $1`,
      [botId, issued.tokenId],
    ).catch(() => undefined)
    this.executorBotTokens.set(botId, { token: issued.token, tokenId: issued.tokenId, deviceId, engine })
    return issued.token
  }

  /** Revoke any cached or DB-persisted isolated executor token for `botId` (survives Core restarts). */
  async revokeExecutorBotToken(botId: string, reason = 'executor_switched'): Promise<void> {
    const cached = this.executorBotTokens.get(botId)
    this.executorBotTokens.delete(botId)
    const tokenIds = new Set<string>()
    if (cached?.tokenId) tokenIds.add(cached.tokenId)
    const dbRow = (await this.db.query<{ active_executor_token_id: string | null }>(
      `SELECT active_executor_token_id FROM bots WHERE id = $1`,
      [botId],
    ).catch(() => ({ rows: [] as Array<{ active_executor_token_id: string | null }> }))).rows[0]
    if (dbRow?.active_executor_token_id) tokenIds.add(dbRow.active_executor_token_id)
    for (const tokenId of tokenIds) {
      await this.auth.revokeTokenById(tokenId, reason).catch(() => undefined)
    }
    if (dbRow?.active_executor_token_id) {
      await this.db.query(`UPDATE bots SET active_executor_token_id = NULL WHERE id = $1`, [botId]).catch(() => undefined)
    }
  }

  /** Build isolated per-Bot `botRuntime` config for `node.session.open` on `claude` / `codex` / verified ACP (`antigravity`) executors. */
  private async buildBotRuntimeOpenConfig(
    botId: string,
    deviceId: string,
  ): Promise<NonNullable<ParamsOf<'node.session.open'>['botRuntime']> | undefined> {
    if (!this.botRegistry) return undefined
    const bot = await this.botRegistry.getBot(botId)
    if (!bot || bot.status === 'deleted') return undefined
    if (bot.runtimeHealth === 'circuit_open' || bot.circuitBreaker?.open === true) {
      throw new ProtocolError('E_BOT_CIRCUIT_OPEN', bot.circuitBreaker?.reason ?? 'Bot executor circuit breaker is open', {
        botId: bot.id,
        circuitBreaker: (bot.circuitBreaker ?? { open: true, code: 'E_BOT_CIRCUIT_OPEN', reason: 'runtime capability loss', triggeredAt: Date.now(), fallbackAvailable: true }) as unknown as JsonValue,
      })
    }
    const engine = bot.executorEngine
    const isSupportedCli = bot.executorKind === 'local-cli' && (engine === 'claude' || engine === 'codex')
    const isSupportedAcp = bot.executorKind === 'acp' && engine === 'antigravity'
    if (!isSupportedCli && !isSupportedAcp) return undefined

    const botToken = await this.ensureExecutorBotToken(bot.id, deviceId, engine)
    const externalMcpServers: Array<{ slug: string; relayPath: string }> = []
    if (bot.permissionProfile.canAccessMcpRelay) {
      const rows = (await this.db.query<{ server_id: string; slug: string }>(
        `SELECT s.id AS server_id, s.slug
           FROM mcp_agent_bindings b
           JOIN mcp_servers s ON s.id = b.server_id
          WHERE b.agent_id = $1 AND b.enabled = true AND s.enabled = true
          ORDER BY s.slug ASC, s.id ASC`,
        [bot.id],
      )).rows
      for (const r of rows) {
        externalMcpServers.push({ slug: r.slug, relayPath: `/api/v1/mcp/relay/${r.server_id}` })
      }
    }
    const providerAuthRaw = await this.botRegistry.getDecryptedExecutorAuth(bot.id).catch(() => undefined)
    const providerAuth = providerAuthRaw && providerAuthRaw.engine === engine
      ? {
          ...(providerAuthRaw.apiKey ? { apiKey: providerAuthRaw.apiKey } : {}),
          ...(providerAuthRaw.authToken ? { authToken: providerAuthRaw.authToken } : {}),
          ...(providerAuthRaw.baseUrl ? { baseUrl: providerAuthRaw.baseUrl } : {}),
          ...(providerAuthRaw.model ? { model: providerAuthRaw.model } : {}),
        }
      : undefined

    const expectedMemoryTools = [...expectedMemoryToolsForKind(bot.kind)]
    const systemContract = [
      `你是 AnywhereAI 受控 Bot "${bot.name}" (bot_id=${bot.id}, kind=${bot.kind})，当前运行在隔离执行器 (${engine}) 中。`,
      bot.role ? `职责：${bot.role}` : '',
      bot.instructions ? `附加说明：${bot.instructions.slice(0, 1500)}` : '',
      `你只能通过挂载的 MCP 工具完成协作与记忆操作：Hub 工具在 anywhere MCP，长期记忆与受控文档在 anywhere-memory MCP (memory_read/memory_write/doc_list/doc_read/doc_write)。`,
      `严禁访问宿主机本地文件或执行本地命令；派发实质执行任务前先 todo_add 再传 todo_id 调 agent_send；严禁直接把待办标为完成（必须完工后调用 review_request 发验收卡，未完工禁提前发卡）；已有未结卡必须传原 card="acc_xxx" 原地更新、严禁另开新卡；刚派单/处理中严禁向原卡发「收到/已派发/处理中」纯进度回复（会误翻成「已回复」）；无实质内容需回复用户时仅输出 [NO_REPLY]。`,
    ].filter(Boolean).join('\n')

    return {
      botId: bot.id,
      botKind: bot.kind,
      executorEngine: engine,
      botToken,
      mcpPath: '/api/v1/mcp',
      memoryMcpPath: `/api/v1/bots/${encodeURIComponent(bot.id)}/mcp`,
      ...(externalMcpServers.length > 0 ? { externalMcpServers } : {}),
      expectedTools: [...bot.permissionProfile.allowedTools],
      expectedMemoryTools,
      isolated: true,
      strictMcp: true,
      systemContract,
      ...(providerAuth && Object.keys(providerAuth).length > 0 ? { providerAuth } : {}),
    }
  }

  /** Losslessly switch a Bot's execution mode (`server` <-> `local`) or rebind its executor/device. */
  async switchBotExecutionMode(
    botId: string,
    req: BotSwitchModeRequest,
    switchedBy?: string | null,
  ): Promise<BotSwitchModeResult> {
    return this.openLanes.run(`bot-switch:${botId}`, () => executeBotModeSwitch(this, botId, req, switchedBy))
  }

  /**
   * Synchronize authoritative Bot Registry edits (`PATCH /api/v1/bots/:agentId` or Project Keeper rename) into:
   *  - `devices.node_hello` (so legacy readers & device agent lists reflect the new name/role/model immediately),
   *  - primary session (`title`, `model`, `effort`),
   *  - durable `agent_preferences` + catalog cache invalidation,
   *  - live online session (`node.session.configure` best-effort when idle),
   *  - hub-side pre-turn injection cache (so updated name/role/instructions apply on the very next turn).
   */
  async syncBotRuntimeAfterUpdate(
    bot: BotRegistryRecord,
    patch: {
      name?: string | undefined
      role?: string | null | undefined
      instructions?: string | null | undefined
      color?: string | null | undefined
      model?: string | null | undefined
      effort?: string | null | undefined
      status?: string | undefined
    },
  ): Promise<void> {
    // 1. Update cached `devices.node_hello` declarations on any non-revoked device advertising this Bot
    if (patch.name !== undefined || patch.role !== undefined || patch.model !== undefined) {
      const devRows = (await this.db.query<{ id: string; node_hello: NodeHello | null }>(
        `SELECT id, node_hello FROM devices WHERE revoked_at IS NULL AND node_hello IS NOT NULL`,
      )).rows
      for (const row of devRows) {
        const hello = row.node_hello
        if (!hello || !Array.isArray(hello.agents)) continue
        let changed = false
        const nextAgents = hello.agents.map((a) => {
          const match = bot.kind === 'chief'
            ? a.kind === 'super'
            : (a.kind === 'server-bot' && (a.id === bot.id || (bot.executorKind === 'dsh-builtin' && a.id === bot.hostAgentId)))
          if (!match) return a
          changed = true
          const next: AgentDecl = {
            ...a,
            ...(patch.name !== undefined ? { name: bot.name } : {}),
          }
          if (patch.role !== undefined) {
            if (bot.role && bot.role.trim() !== '') next.role = bot.role.trim()
            else delete next.role
          }
          if (patch.model !== undefined && next.engine) {
            if (bot.model) next.engine = { ...next.engine, model: bot.model }
            else {
              const { model: _drop, ...restEng } = next.engine
              next.engine = restEng
            }
          }
          return next
        })
        if (changed) {
          await this.saveNodeHello(row.id, { ...hello, agents: nextAgents, revision: Math.max(hello.revision + 1, 1) }, { force: true }).catch(() => undefined)
        }
      }
    }

    // 2. Locate primary session (if any) and sync title / model / effort / injection cache
    let primarySessionId = bot.primarySessionId ?? null
    if (!primarySessionId) {
      const found = (await this.db.query<{ id: string }>(
        `SELECT id FROM sessions
          WHERE (bot_id = $1 OR agent_id = $1 OR ($2::text IS NOT NULL AND agent_id = $2))
            AND kind = 'normal' AND worker = false AND state <> 'archived'
          ORDER BY created_at ASC, id ASC LIMIT 1`,
        [bot.id, bot.hostAgentId ?? null],
      )).rows[0]
      primarySessionId = found?.id ?? null
    }

    if (patch.name !== undefined && primarySessionId) {
      await this.store.patchTitle(primarySessionId, bot.name.slice(0, 80)).catch(() => undefined)
    }

    if (patch.name !== undefined || patch.role !== undefined || patch.instructions !== undefined) {
      if (primarySessionId) this.clearSessionInjectionState(primarySessionId)
    }

    if (patch.model !== undefined || patch.effort !== undefined) {
      const prefDeviceId = bot.hostDeviceId ?? null
      const prefAgentId = bot.hostAgentId ?? bot.id
      if (prefDeviceId) {
        const prefPatch: AgentPreferencePatch = {
          ...(patch.model !== undefined ? { model: bot.model ?? null } : {}),
          ...(patch.effort !== undefined ? { effort: bot.effort ?? null } : {}),
        }
        await this.persistAgentPreferences(prefDeviceId, prefAgentId, prefPatch).catch(() => undefined)
        this.catalogs.delete(`${prefDeviceId}\u0000${prefAgentId}`)
        if (prefAgentId !== bot.id) this.catalogs.delete(`${prefDeviceId}\u0000${bot.id}`)
      }
      if (primarySessionId) {
        await this.store.applyConfigure(primarySessionId, {
          ...(patch.model !== undefined ? { model: bot.model ?? null } : {}),
          ...(patch.effort !== undefined ? { effort: bot.effort ?? null } : {}),
        }).catch(() => undefined)
        const sRow = await this.store.getRow(primarySessionId).catch(() => undefined)
        if (sRow?.device_id && sRow.state === 'idle' && this.isOnline(sRow.device_id)) {
          await this.callDevice(sRow.device_id, 'node.session.configure', {
            sessionId: primarySessionId,
            ...(patch.model !== undefined ? { model: bot.model ?? null } : {}),
            ...(patch.effort !== undefined ? { effort: bot.effort ?? null } : {}),
          }).catch(() => undefined)
        }
      }
    }
  }

  /** One-click lossless fallback back to the server default executor (`server` / `dsh-builtin`). */
  async fallbackBotToDefault(
    botId: string,
    switchedBy?: string | null,
    reason?: string,
  ): Promise<BotSwitchModeResult> {
    return this.openLanes.run(`bot-switch:${botId}`, () => executeBotFallbackToDefault(this, botId, switchedBy, reason))
  }

  /**
   * Select an online Bot host device honoring the requested `executionMode` (`server` default | `local`).
   * Coexists cleanly when both a `server-bot-host` and a `local-bot-host` are online simultaneously.
   */
  private async botHostDevice(opts: { executionMode?: BotExecutionMode } = {}): Promise<string> {
    const rows = (await this.db.query<{ id: string; name: string; platform: string; node_hello: NodeHello | null }>(
      `SELECT id, name, platform, node_hello FROM devices WHERE revoked_at IS NULL ORDER BY created_at, id`)).rows
    const candidates = rows.filter((r) => this.isOnline(r.id) && (r.node_hello?.agents ?? []).some((a) => a.kind === 'super'))
    if (candidates.length === 0) throw new ProtocolError('E_NO_AGENT', 'no online device can create Bots', { reason: 'no_bot_host' })
    if (candidates.length === 1) return candidates[0]!.id
    const wantMode = opts.executionMode ?? 'server'
    const tagged = candidates.filter((c) => {
      const rawCaps = (c.node_hello?.meta as Record<string, unknown> | undefined)?.['capabilities']
      const caps = new Set(Array.isArray(rawCaps) ? rawCaps.filter((x): x is string => typeof x === 'string') : [])
      return wantMode === 'server' ? caps.has('server-bot-host') : caps.has('local-bot-host')
    })
    if (tagged.length === 1) return tagged[0]!.id
    throw new ProtocolError('E_DEVICE_AMBIGUOUS', 'several online devices can create Bots', { candidates: candidates.map((c) => ({ deviceId: c.id, deviceName: c.name })) })
  }

  /**
   * Register the created Bot in the hub's copy of the device declaration. A node normally pushes its own
   * `core.node.update` before answering, but the hub must not depend on that to open the Bot's conversation: it knows the
   * exact declaration it just asked the device to mint. Revision-ordered (a later node revision replaces this row).
   */
  private async rememberBotAgent(deviceId: string, agent: AgentDecl): Promise<void> {
    const dev = await this.auth.getDevice(deviceId)
    const hello = dev?.node_hello as NodeHello | undefined
    if (!hello || hello.agents.some((a) => a.id === agent.id)) return
    // Force the merge: the agent was just returned by this device, and the device's own revision counter may already be
    // below the hub's durable `node_rev` watermark (a restarted node/rebuilt runtime). The normal revision gate would
    // drop this hello, and the immediately following `openSession` would then report E_NO_AGENT for a Bot that exists.
    const next: NodeHello = { ...hello, agents: [...hello.agents, agent], revision: Math.max(hello.revision + 1, 1) }
    await this.saveNodeHello(deviceId, next, { force: true })
  }

  /**
   * `POST /api/v1/bots` (bot-feature contract §4.1): create the Bot on the runtime of the single online Bot host, then
   * open its one permanent conversation. Read-only on purpose: a Bot has no CLI cwd/write lease, it works through the
   * platform's own tools (`writes:false, permissionMode:'read'` never triggers `node.lease.acquire`).
   */
  async createBot(
    params: ParamsOf<'node.bot.create'>,
    opts?: { onBeforeOpen?: (created: { agent: AgentDecl; deviceId: string }) => Promise<void> },
  ): Promise<{ agent: AgentDecl; session: SessionMeta }> {
    const trimmed = params.name.trim()
    if (isBuiltinMonitorBotName(trimmed)) throw new ProtocolError('E_CONFLICT', 'reserved monitor bot name')
    if (isBuiltinReporterBotName(trimmed)) throw new ProtocolError('E_CONFLICT', 'reserved reporter bot name')
    const defaultMode = await this.botRegistry?.getDefaultExecutionMode().catch(() => 'server' as const) ?? 'server'
    const deviceId = await this.botHostDevice({ executionMode: defaultMode })
    const created = await this.callDevice(deviceId, 'node.bot.create', params)
    const declaredRole = typeof params.role === 'string' && params.role.trim() !== '' ? params.role.trim() : undefined
    const declaredAgent: AgentDecl = !created.agent.role && declaredRole
      ? { ...created.agent, role: declaredRole }
      : created.agent
    await this.rememberBotAgent(deviceId, declaredAgent)
    if (opts?.onBeforeOpen) {
      await opts.onBeforeOpen({ agent: declaredAgent, deviceId })
    }
    if (this.botRegistry) {
      const hostDev = await this.auth.getDevice(deviceId)
      const rawHostCaps = ((hostDev?.node_hello as NodeHello | null)?.meta as Record<string, unknown> | undefined)?.['capabilities']
      const hostCaps = new Set(Array.isArray(rawHostCaps) ? rawHostCaps.filter((x): x is string => typeof x === 'string') : [])
      const effectiveMode: BotExecutionMode = hostCaps.has('local-bot-host') ? 'local' : (hostCaps.has('server-bot-host') ? 'server' : defaultMode)
      await this.botRegistry.upsertBot({
        id: declaredAgent.id,
        kind: params.projectMeta ? 'project' : 'custom',
        name: params.name,
        role: declaredRole ?? null,
        instructions: params.instructions ?? null,
        color: params.color ?? null,
        projectId: params.projectMeta?.projectId ?? null,
        executionMode: effectiveMode,
        executorKind: 'dsh-builtin',
        hostDeviceId: deviceId,
        hostAgentId: declaredAgent.id,
        model: params.model ?? declaredAgent.engine?.model ?? null,
        effort: params.effort ?? null,
        legacyMirrorSource: 'node.bot.create',
      }).catch((err: unknown) => {
        this.log.warn({ agentId: declaredAgent.id, err: err instanceof Error ? err.message : String(err) }, 'botRegistry.upsertBot failed')
      })
    }
    if (this.botOrg) {
      await this.botOrg.ensureBot({
        id: declaredAgent.id,
        name: params.name,
        kind: params.projectMeta ? 'project-bot' : 'custom',
        ...(declaredRole ? { role: declaredRole } : {}),
        ...(params.projectMeta?.slug ? { projectSlug: params.projectMeta.slug } : {}),
        ...(params.projectMeta?.name ? { projectName: params.projectMeta.name } : {}),
      }).catch((err: unknown) => {
        this.log.warn({ agentId: declaredAgent.id, err: err instanceof Error ? err.message : String(err) }, 'botOrg.ensureBot failed')
      })
    }
    // `engineRef` = the Bot id: the runtime binds this platform session to that exact Bot (never creates another one).
    const hasExplicitModelConfig = params.model !== undefined || params.effort !== undefined
    const { session } = await this.openSession({
      deviceId,
      agentId: created.agent.id,
      engineRef: created.agent.id,
      mode: 'new',
      title: params.name,
      startedBy: 'you',
      writes: false,
      permissionMode: 'read',
      ...(params.model !== undefined ? { model: params.model } : {}),
      ...(params.effort !== undefined ? { effort: params.effort } : {}),
      ...(hasExplicitModelConfig ? { persistPreferences: true } : {}),
    })
    if (this.botRegistry) {
      await this.botRegistry.bindPrimarySession(declaredAgent.id, session.id, deviceId, declaredAgent.id).catch(() => undefined)
    }
    return { agent: declaredAgent, session }
  }


  /**
   * `DELETE /api/v1/bots/:agentId` (2026-11-23 bot deletion round): remove one Bot. The hub archives the Bot's
   * conversation first (the device still owns the running process/lease), then asks the device runtime to delete the
   * object (the device drops the declaration before answering), then removes the agent from its own hello copy so the
   * list is correct even before the device's next revision arrives. The built-in Chief is never deletable.
   */
  async deleteBot(
    params: { agentId: string; deviceId?: string },
    opts: { allowProjectBot?: boolean; ignoreOfflineDevice?: boolean } = {},
  ): Promise<{ deleted: boolean }> {
    let deviceId = params.deviceId
    if (deviceId === undefined) {
      const rows = (await this.db.query<{ id: string; node_hello: NodeHello | null }>(
        `SELECT id, node_hello FROM devices WHERE revoked_at IS NULL`)).rows
      const matches = rows.filter((r) => (r.node_hello?.agents ?? []).some((a) => a.id === params.agentId))
      if (matches.length === 0) {
        // Handle server-registry-only / external bots that have no runtime `node_hello` declaration
        const regBot = await this.botRegistry?.getBot(params.agentId)
        if (regBot && regBot.status !== 'deleted') {
          if (regBot.kind === 'chief') throw new ProtocolError('E_CONFLICT', 'the built-in chief cannot be deleted')
          if (regBot.kind === 'monitor') throw new ProtocolError('E_CONFLICT', 'the built-in monitor bot cannot be deleted')
          if (regBot.kind === 'reporter') throw new ProtocolError('E_CONFLICT', 'the built-in reporter bot cannot be deleted')
          const regSessions = (await this.db.query<{ id: string }>(
            `SELECT id FROM sessions WHERE (bot_id = $1 OR agent_id = $1) AND state <> 'archived'`,
            [params.agentId],
          )).rows
          for (const row of regSessions) await this.store.archive(row.id).catch(() => undefined)
          await this.mcp?.cleanupAgentBindings(params.agentId)
          await this.externalBots?.onBotDeleted(params.agentId).catch(() => undefined)
          await this.auth.revokeAgentTokens(params.agentId, 'bot_deleted')
          await this.db.query(`DELETE FROM agent_tool_policies WHERE agent_id=$1`, [params.agentId]).catch(() => undefined)
          if (this.botOrg) await this.botOrg.removeBot(params.agentId).catch(() => undefined)
          await this.botRegistry!.markDeleted(params.agentId)
          return { deleted: true }
        }
        throw new ProtocolError('E_NOT_FOUND', 'unknown bot', { reason: 'bot_not_found', agentId: params.agentId })
      }
      if (matches.length > 1) throw new ProtocolError('E_DEVICE_AMBIGUOUS', 'several devices declare this bot', { candidates: matches.map((m) => m.id) })
      deviceId = matches[0]!.id
    }
    const dev = await this.auth.getDevice(deviceId)
    const hello = dev?.node_hello as NodeHello | undefined
    const agent = hello?.agents.find((a) => a.id === params.agentId)
    if (agent === undefined) throw new ProtocolError('E_NOT_FOUND', 'unknown bot', { reason: 'bot_not_found', agentId: params.agentId })
    if (agent.kind === 'super') throw new ProtocolError('E_CONFLICT', 'the built-in chief cannot be deleted')
    const monitorBot = await resolveMonitorBot(this.db, this, this.cfg)
    if (params.agentId === monitorBot?.agentId || (agent.kind === 'server-bot' && isBuiltinMonitorBotName(agent.name))) {
      throw new ProtocolError('E_CONFLICT', 'the built-in monitor bot cannot be deleted')
    }
    const reporterBot = await resolveReporterBot(this.db, this, this.cfg)
    if (params.agentId === reporterBot?.agentId || (agent.kind === 'server-bot' && isBuiltinReporterBotName(agent.name))) {
      throw new ProtocolError('E_CONFLICT', 'the built-in reporter bot cannot be deleted')
    }
    if (opts.allowProjectBot !== true) {
      const projBot = (await this.db.query<{ id: string }>(
        `SELECT id FROM projects WHERE bot_agent_id=$1 AND status <> 'archived' LIMIT 1`,
        [params.agentId],
      )).rows[0]
      if (projBot) {
        throw new ProtocolError('E_CONFLICT', 'project bot must be disabled through the project API', {
          agentId: params.agentId,
          projectId: projBot.id,
        })
      }
    }
    if (agent.kind !== 'server-bot') throw new ProtocolError('E_VALIDATION', 'only a Bot can be deleted this way', { kind: agent.kind })
    const rows = (await this.db.query<{ id: string }>(
      `SELECT id FROM sessions WHERE device_id=$1 AND agent_id=$2 AND state<>'archived'`, [deviceId, params.agentId])).rows
    // The normal archive route refuses a Bot's permanent conversation; deletion is the one path that must close it.
    for (const row of rows) await this.store.archive(row.id).catch(() => undefined)
    if (opts.ignoreOfflineDevice === true && !this.isOnline(deviceId)) {
      this.log.warn({ deviceId, agentId: params.agentId }, 'skipping node.bot.delete because bot host is offline; cleaning up DB state')
    } else {
      await this.callDevice(deviceId, 'node.bot.delete', { agentId: params.agentId })
    }
    await this.mcp?.cleanupAgentBindings(params.agentId)
    await this.externalBots?.onBotDeleted(params.agentId).catch(() => undefined)
    await this.revokeExecutorBotToken(params.agentId, 'bot_deleted').catch(() => undefined)
    await this.auth.revokeAgentTokens(params.agentId, 'bot_deleted')
    await this.db.query(`DELETE FROM agent_tool_policies WHERE agent_id=$1`, [params.agentId]).catch(() => undefined)
    await this.saveNodeHello(deviceId, { ...hello!, agents: hello!.agents.filter((a) => a.id !== params.agentId), revision: Math.max(hello!.revision + 1, 1) }, { force: true })
    if (this.botOrg) {
      await this.botOrg.removeBot(params.agentId).catch((err: unknown) => {
        this.log.warn({ agentId: params.agentId, err: err instanceof Error ? err.message : String(err) }, 'botOrg.removeBot failed')
      })
    }
    if (this.botRegistry) {
      await this.botRegistry.markDeleted(params.agentId).catch((err: unknown) => {
        this.log.warn({ agentId: params.agentId, err: err instanceof Error ? err.message : String(err) }, 'botRegistry.markDeleted failed')
      })
    }
    return { deleted: true }
  }

  /**
   * `GET /api/v1/bots` (bot-feature contract §4.2): every chief/Bot agent plus its one unarchived conversation id. The
   * device fields mirror `/devices` so a client can address the agent without a second lookup.
   */
  async listBots(): Promise<Array<{ agent: AgentDecl & { deviceId: string; deviceName: string; deviceOnline: boolean; projectId?: string }; sessionId?: string; projectId?: string }>> {
    const projectByBot = new Map<string, string>()
    for (const pr of (await this.db.query<{ id: string; bot_agent_id: string }>(
      `SELECT id, bot_agent_id FROM projects WHERE bot_agent_id IS NOT NULL AND status <> 'archived'`,
    )).rows) {
      projectByBot.set(pr.bot_agent_id, pr.id)
    }
    const conversations = new Map<string, string>()
    const activeSessionIds = new Set<string>()
    for (const s of (await this.db.query<{ device_id: string | null; agent_id: string; id: string }>(
      `SELECT device_id, agent_id, id FROM sessions WHERE kind='normal' AND worker=false AND state<>'archived' ORDER BY created_at, id`)).rows) {
      activeSessionIds.add(s.id)
      if (s.device_id) {
        const key = `${s.device_id}\u0000${s.agent_id}`
        if (!conversations.has(key)) conversations.set(key, s.id)
      }
    }
    const regBots = this.botRegistry ? await this.botRegistry.listBots({ includeDeleted: false }).catch(() => []) : []
    const regById = new Map(regBots.map((b) => [b.id, b]))
    const out: Array<{
      agent: AgentDecl & {
        deviceId: string
        deviceName: string
        deviceOnline: boolean
        projectId?: string
        executionMode?: BotExecutionMode
        executorKind?: string
        executorEngine?: string | undefined
        capabilityStatus?: string
        runtimeHealth?: string | undefined
        circuitBreaker?: unknown
        memoryPath?: string
        reportsTo?: string | null
      }
      sessionId?: string
      projectId?: string
      executionMode?: BotExecutionMode
      executorKind?: string
      executorEngine?: string | undefined
      capabilityStatus?: string
      runtimeHealth?: string | undefined
      circuitBreaker?: unknown
    }> = []
    const allDevices = (await this.db.query<{ id: string; name: string; node_hello: NodeHello | null }>(
      `SELECT id, name, node_hello FROM devices WHERE revoked_at IS NULL ORDER BY created_at, id`)).rows
    const devRowById = new Map(allDevices.map((d) => [d.id, d]))
    const seenIds = new Set<string>()
    for (const row of allDevices) {
      for (const agent of row.node_hello?.agents ?? []) {
        if (!isSingleSessionKind(agent.kind)) continue
        const regId = agent.kind === 'super' ? 'chief' : agent.id
        if (seenIds.has(regId)) continue
        const reg = regById.get(regId)
        const regSid = reg?.primarySessionId && activeSessionIds.has(reg.primarySessionId) ? reg.primarySessionId : undefined
        const sessionId = regSid ?? conversations.get(`${row.id}\u0000${agent.id}`)
        // A Bot without a conversation is a half-created runtime object (e.g. a failed create); it is not a platform Bot yet.
        if (sessionId === undefined && agent.kind !== 'super') continue
        const projectId = reg?.projectId ?? projectByBot.get(agent.id) ?? undefined
        seenIds.add(regId)
        const isExternal = reg?.executorKind === 'external-mcp'
        const effDeviceId = isExternal ? '' : (reg?.hostDeviceId ?? row.id)
        const effDevRow = effDeviceId ? devRowById.get(effDeviceId) : undefined
        const effDeviceName = isExternal
          ? '外部 Bot (Routine Webhook)'
          : (effDevRow?.name ?? row.name)
        const extReady = isExternal
          && Boolean(reg?.externalConnector?.mcpToken?.active)
          && reg?.externalConnector?.lastWakeState !== 'revoked'
          && reg?.runtimeHealth !== 'circuit_open'
          && reg?.status === 'active'
        const effOnline = isExternal ? extReady : this.isOnline(effDeviceId)
        const effDecl = !isExternal && reg && reg.executorKind !== 'dsh-builtin'
          ? effDevRow?.node_hello?.agents?.find((a) => a.id === (reg.hostAgentId ?? agent.id))
          : undefined
        const effCaps = isExternal
          ? { fork: 'none' as const, ask: ['digest' as const], steer: false, queue: { supported: true, durable: true }, withdraw: false, discover: false, mcpServers: true }
          : (effDecl?.capabilities ?? agent.capabilities)
        const effState = reg?.status === 'disabled'
          ? 'offline'
          : (reg?.runtimeHealth === 'circuit_open' || reg?.circuitBreaker?.open === true)
            ? 'unavailable'
            : !effOnline
              ? 'offline'
              : effDecl
                ? (effDecl.state === 'needs_login' && reg?.executorAuth?.configured === true ? 'ready' : effDecl.state)
                : (isExternal ? 'ready' : agent.state)
        const effEngine = reg
          ? {
              ...(agent.engine ?? { runtime: reg.executorEngine ?? (isExternal ? 'external' : 'dsh') }),
              ...(reg.executorEngine ? { runtime: reg.executorEngine } : (isExternal ? { runtime: 'external' } : {})),
              ...(reg.model ? { model: reg.model } : {}),
            }
          : agent.engine
        out.push({
          agent: {
            ...agent,
            ...(reg ? {
              name: reg.name,
              ...(reg.role !== null && reg.role !== undefined ? { role: reg.role } : {}),
              engine: effEngine,
              capabilities: effCaps,
              state: effState,
            } : {}),
            deviceId: effDeviceId,
            deviceName: effDeviceName,
            deviceOnline: effOnline,
            ...(projectId ? { projectId } : {}),
            ...(reg ? {
              executionMode: reg.executionMode,
              executorKind: reg.executorKind,
              executorEngine: reg.executorEngine,
              capabilityStatus: reg.capabilityStatus,
              runtimeHealth: reg.runtimeHealth,
              circuitBreaker: reg.circuitBreaker,
              memoryPath: reg.memoryPath,
              reportsTo: reg.reportsTo,
            } : {}),
          },
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(projectId ? { projectId } : {}),
          ...(reg ? {
            executionMode: reg.executionMode,
            executorKind: reg.executorKind,
            executorEngine: reg.executorEngine,
            capabilityStatus: reg.capabilityStatus,
            runtimeHealth: reg.runtimeHealth,
            circuitBreaker: reg.circuitBreaker,
          } : {}),
        })
      }
    }
    for (const reg of regBots) {
      const isConfiguredExternal = reg.executorKind === 'external-mcp' && Boolean(reg.externalConnector)
      const regSid = reg.primarySessionId && activeSessionIds.has(reg.primarySessionId) ? reg.primarySessionId : undefined
      if (seenIds.has(reg.id) || (reg.kind === 'external' && !isConfiguredExternal) || !regSid) continue
      const devId = reg.hostDeviceId ?? ''
      const extReady = isConfiguredExternal
        && Boolean(reg.externalConnector?.mcpToken?.active)
        && reg.externalConnector?.lastWakeState !== 'revoked'
        && reg.runtimeHealth !== 'circuit_open'
      const devOnline = isConfiguredExternal ? extReady : (devId ? this.isOnline(devId) : false)
      const devRow = devId ? await this.auth.getDevice(devId) : undefined
      out.push({
        agent: {
          id: reg.id,
          name: reg.name,
          kind: reg.kind === 'chief' ? 'super' : 'server-bot',
          ...(reg.role ? { role: reg.role } : {}),
          state: reg.runtimeHealth === 'circuit_open' ? 'unavailable' : (devOnline ? 'ready' : 'offline'),
          engine: { runtime: reg.executorEngine ?? (isConfiguredExternal ? 'external' : 'dsh'), ...(reg.model ? { model: reg.model } : {}) },
          capabilities: { fork: 'none', ask: ['digest'], steer: !isConfiguredExternal, queue: { supported: true, durable: isConfiguredExternal }, withdraw: !isConfiguredExternal, discover: false, mcpServers: true },
          deviceId: devId,
          deviceName: devRow?.name ?? (isConfiguredExternal ? '外部 Bot (Routine Webhook)' : (reg.executionMode === 'server' ? 'Server' : 'Local')),
          deviceOnline: devOnline,
          ...(reg.projectId ? { projectId: reg.projectId } : {}),
          executionMode: reg.executionMode,
          executorKind: reg.executorKind,
          executorEngine: reg.executorEngine,
          capabilityStatus: reg.capabilityStatus,
          runtimeHealth: reg.runtimeHealth,
          circuitBreaker: reg.circuitBreaker,
          memoryPath: reg.memoryPath,
          reportsTo: reg.reportsTo,
        } as typeof out[number]['agent'],
        sessionId: regSid,
        ...(reg.projectId ? { projectId: reg.projectId } : {}),
        executionMode: reg.executionMode,
        executorKind: reg.executorKind,
        executorEngine: reg.executorEngine,
        capabilityStatus: reg.capabilityStatus,
        runtimeHealth: reg.runtimeHealth,
        circuitBreaker: reg.circuitBreaker,
      })
    }
    return out
  }

  async configureSession(sessionId: string, permissionMode: 'read' | 'write' | 'full'): Promise<{ session: SessionMeta }> {
    return this.openLanes.run(`configure:${sessionId}`, async () => {
      const session = await this.store.require(sessionId)
      if (!session.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
      if (session.state !== 'idle') throw new ProtocolError('E_CONFLICT', 'finish the active turn before changing permissions')
      let result: ResultOf<'node.session.configure'>
      try {
        result = await this.callDevice(session.device_id, 'node.session.configure', { sessionId, permissionMode })
      } catch (e) {
        if (e instanceof ProtocolError && e.code === 'E_SESSION_NOT_FOUND') {
          await this.ensureDeviceSession(sessionId, { forceOpen: true })
          result = await this.callDevice(session.device_id, 'node.session.configure', { sessionId, permissionMode })
        } else {
          throw e
        }
      }
      const mirror = { acquire: (c: Parameters<typeof leases.acquire>[0], d: string, cwd: string, sid: string, title: string) => leases.acquire(c, d, cwd, sid, title, Date.now(), true), release: leases.release }
      const saved = await this.store.upsertSession(session.device_id, result.session, mirror)
      if (session.worker !== true && session.kind !== 'ask-fork') {
        const dev = await this.auth.getDevice(session.device_id)
        const decl = (dev?.node_hello as NodeHello | undefined)?.agents?.find((a) => a.id === session.agent_id)
        if (decl?.kind !== 'super') {
          const engineId = engineIdOfAgentDecl(decl)
          const resMode = result.session.modeId
          const resTier = resMode ? tierForNativeMode(engineId, resMode) : undefined
          await this.persistAgentPreferences(session.device_id, session.agent_id, {
            permissionMode: saved.permissionMode ?? permissionMode,
            modeId: resMode && (resTier === permissionMode || resMode !== session.mode_id) ? resMode : null,
          })
        }
      }
      return { session: saved }
    })
  }

  /** Best-effort `node.lease.release`; never throws (the caller's primary operation already decided the outcome). */
  private async releaseOnDevice(deviceId: string, sessionId: string, reason: 'archived' | 'manual' | 'session_ended'): Promise<boolean> {
    try { return (await this.callDevice(deviceId, 'node.lease.release', { sessionId, reason })).released }
    catch (e) { this.log.warn({ deviceId, sessionId, code: (e as { code?: string }).code }, 'node.lease.release failed'); return false }
  }

  /** Stop the session's turn on the device; a write session also gives up its directory lease (device first, then the hub mirror). */
  async stopSession(sessionId: string, dropQueue: boolean, reason?: string, stopBackgroundTasks?: boolean): Promise<ResultOf<'node.session.stop'>> {
    const s = await this.store.require(sessionId)
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    const r = await this.callDevice(s.device_id, 'node.session.stop', {
      sessionId,
      dropQueue,
      ...(stopBackgroundTasks !== undefined ? { stopBackgroundTasks } : {}),
      ...(reason ? { reason } : {}),
    })
    if (s.writes) {
      if (await this.releaseOnDevice(s.device_id, sessionId, 'session_ended')) await this.store.releaseWrites(sessionId, 'session_ended')
    }
    this.analytics?.recordSessionLifecycle({
      eventType: 'session.stopped',
      actorKind: 'user',
      sessionId,
      deviceId: s.device_id,
      agentId: s.agent_id,
      payload: { dropQueue, reason: reason ?? null, stopped: r.stopped },
    })
    return r
  }

  /** Stop one specific live background task (monitor, shell, subagent, workflow) inside a session on its device. */
  async stopSessionTask(sessionId: string, taskId: string): Promise<ResultOf<'node.session.stop_task'>> {
    const s = await this.store.require(sessionId)
    if (s.state === 'archived') throw new ProtocolError('E_CONFLICT', 'session is archived')
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    await this.ensureDeviceOnline(s.device_id)
    try {
      return await this.callDevice(s.device_id, 'node.session.stop_task', { sessionId, taskId }, 15_000)
    } catch (err) {
      if (err instanceof ProtocolError && err.code === 'E_UNSUPPORTED_METHOD') {
        return { stopped: false, supported: false }
      }
      throw err
    }
  }

  /** Emergency stop across all active normal sessions and active tasks. */
  async stopAllSessions(opts: { dropQueue?: boolean; reason?: string } = {}): Promise<{ stoppedSessions: number; stoppedIds: string[]; failed: { sessionId: string; code: string }[]; droppedInputs: number }> {
    const dropQueue = opts.dropQueue ?? true
    const rows = (await this.db.query<{ id: string }>(
      `SELECT id FROM sessions WHERE kind='normal' AND state<>'archived' AND (state IN ('running','waiting_user','queued') OR queued_count > 0) ORDER BY last_at DESC`,
    )).rows
    const results = await Promise.allSettled(rows.map((r) => this.stopSession(r.id, dropQueue, opts.reason)))
    const stoppedIds: string[] = []
    const failed: { sessionId: string; code: string }[] = []
    let droppedInputs = 0
    results.forEach((res, idx) => {
      const sid = rows[idx]!.id
      if (res.status === 'fulfilled') {
        stoppedIds.push(sid)
        droppedInputs += res.value.droppedInputs
      } else {
        const code = res.reason instanceof ProtocolError ? res.reason.code : 'E_INTERNAL'
        failed.push({ sessionId: sid, code })
      }
    })
    await this.db.query(
      `UPDATE tasks SET state='paused', updated_at=$1 WHERE state IN ('running','queued','waiting_user','waiting_device')`,
      [Date.now()],
    )
    return { stoppedSessions: stoppedIds.length, stoppedIds, failed, droppedInputs }
  }

  /** Emergency stop for one agent (optionally scoped to one device) and its active tasks. */
  async stopAgentSessions(agentId: string, opts: { deviceId?: string; dropQueue?: boolean; reason?: string } = {}): Promise<{ stoppedSessions: number; stoppedIds: string[]; failed: { sessionId: string; code: string }[]; droppedInputs: number }> {
    const dropQueue = opts.dropQueue ?? true
    const args: unknown[] = [agentId]
    const where: string[] = [`kind='normal'`, `state<>'archived'`, `agent_id=$1`, `(state IN ('running','waiting_user','queued') OR queued_count > 0)`]
    if (opts.deviceId !== undefined) {
      args.push(opts.deviceId)
      where.push(`device_id=$${String(args.length)}`)
    }
    const rows = (await this.db.query<{ id: string }>(
      `SELECT id FROM sessions WHERE ${where.join(' AND ')} ORDER BY last_at DESC`,
      args,
    )).rows
    const results = await Promise.allSettled(rows.map((r) => this.stopSession(r.id, dropQueue, opts.reason)))
    const stoppedIds: string[] = []
    const failed: { sessionId: string; code: string }[] = []
    let droppedInputs = 0
    results.forEach((res, idx) => {
      const sid = rows[idx]!.id
      if (res.status === 'fulfilled') {
        stoppedIds.push(sid)
        droppedInputs += res.value.droppedInputs
      } else {
        const code = res.reason instanceof ProtocolError ? res.reason.code : 'E_INTERNAL'
        failed.push({ sessionId: sid, code })
      }
    })
    const allMatchingSessionIds = rows.map((r) => r.id)
    await this.db.query(
      `UPDATE tasks SET state='paused', updated_at=$1
        WHERE state IN ('running','queued','waiting_user','waiting_device')
          AND ((agent_id=$2 AND ($3::text IS NULL OR device_id=$3))
               OR (cardinality($4::text[]) > 0 AND session_ids ?| $4::text[]))`,
      [Date.now(), agentId, opts.deviceId ?? null, allMatchingSessionIds],
    )
    return { stoppedSessions: stoppedIds.length, stoppedIds, failed, droppedInputs }
  }

  /** Withdraw one queued input (user or automatic/system) without disturbing the running turn. */
  async withdrawQueuedInput(sessionId: string, inputId: string): Promise<{ ok: true; withdrawn: true; inputId: string; queue?: SessionQueueState }> {
    const s = await this.store.require(sessionId)
    if (s.state === 'archived') throw new ProtocolError('E_CONFLICT', 'session is archived')
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    await this.ensureDeviceOnline(s.device_id)
    const r = await this.callDevice(s.device_id, 'node.session.withdraw', { sessionId, inputId })
    const queue = (r as { queue?: SessionQueueState }).queue
    if (queue) await this.store.setQueue(s.device_id, queue).catch(() => false)
    if (!r.withdrawn) {
      if (r.code === 'not_cancellable') {
        throw new ProtocolError('E_FORBIDDEN', 'queued message cannot be cancelled on this device', { code: 'not_cancellable', inputId })
      }
      throw new ProtocolError('E_CONFLICT', 'queued message is no longer pending', { code: r.code ?? 'not_queued' })
    }
    return { ok: true, withdrawn: true, inputId, ...(queue ? { queue } : {}) }
  }

  /** Edit one still-queued input's text on the device. Only human user inputs may be edited. */
  async editQueuedInput(sessionId: string, inputId: string, text: string): Promise<{ ok: true; updated: true; inputId: string; queue?: SessionQueueState }> {
    const s = await this.store.require(sessionId)
    if (s.state === 'archived') throw new ProtocolError('E_CONFLICT', 'session is archived')
    const cachedItem = this.store.queueOf(s).items.find((x) => x.inputId === inputId)
    if (cachedItem && !isUserQueueOrigin(cachedItem.origin)) {
      throw new ProtocolError('E_FORBIDDEN', 'automatic queued messages cannot be edited', { code: 'not_cancellable', inputId })
    }
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    await this.ensureDeviceOnline(s.device_id)
    const r = await this.callDevice(s.device_id, 'node.session.queue_edit', { sessionId, inputId, text })
    if (r.queue) await this.store.setQueue(s.device_id, r.queue).catch(() => false)
    if (r.updated) {
      await this.db.query(
        `UPDATE deliveries
            SET payload = jsonb_set(COALESCE(payload, '{}'::jsonb), '{text}', to_jsonb($3::text), true),
                updated_at = $4
          WHERE session_id = $1 AND input_id = $2`,
        [sessionId, inputId, text, Date.now()],
      ).catch(() => undefined)
    }
    if (!r.updated) {
      if (r.code === 'not_cancellable') {
        throw new ProtocolError('E_FORBIDDEN', 'automatic queued messages cannot be edited', { code: 'not_cancellable', inputId })
      }
      throw new ProtocolError('E_CONFLICT', 'queued message is no longer pending', { code: r.code ?? 'not_queued' })
    }
    return { ok: true, updated: true, inputId, ...(r.queue ? { queue: r.queue } : {}) }
  }

  /** Promote one still-queued input (user or automatic/system) immediately via prompt (when idle), steer (when capable), or cancel+send (`stopIfUnsupported`). */
  async steerQueuedInput(
    sessionId: string,
    inputId: string,
    opts?: { stopIfUnsupported?: boolean },
  ): Promise<{ ok: true; steered: true; landed?: 'prompt' | 'steer' | 'stop_and_send'; interrupted?: boolean; stopAndSent?: boolean; inputId: string; queue?: SessionQueueState }> {
    const s = await this.store.require(sessionId)
    if (s.state === 'archived') throw new ProtocolError('E_CONFLICT', 'session is archived')
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    await this.ensureDeviceOnline(s.device_id)
    const r = await this.callDevice(s.device_id, 'node.session.queue_steer', {
      sessionId,
      inputId,
      ...(opts?.stopIfUnsupported === true ? { stopIfUnsupported: true } : {}),
    })
    if (r.queue) await this.store.setQueue(s.device_id, r.queue).catch(() => false)
    if (!r.steered) {
      if (r.code === 'not_cancellable') {
        throw new ProtocolError('E_FORBIDDEN', 'queued message cannot be promoted on this device', { code: 'not_cancellable', inputId })
      }
      throw new ProtocolError('E_CONFLICT', 'cannot steer queued message right now', { code: r.code ?? 'unsupported' })
    }
    return {
      ok: true,
      steered: true,
      ...(r.landed ? { landed: r.landed } : {}),
      ...(r.interrupted ? { interrupted: true } : {}),
      ...(r.stopAndSent ? { stopAndSent: true } : {}),
      inputId,
      ...(r.queue ? { queue: r.queue } : {}),
    }
  }

  /** Archive on the device first (it owns the process and the lease), then mark it archived in the hub. */
  async archiveSession(sessionId: string): Promise<{ archived: boolean }> {
    const s = await this.store.require(sessionId)
    const dev=s.device_id?await this.auth.getDevice(s.device_id):undefined
    const decl=(dev?.node_hello as NodeHello|undefined)?.agents.find(a=>a.id===s.agent_id)
    // A Bot (like the chief) has ONE permanent conversation: archiving it would strand the agent (bot-feature §4.3).
    // The one exception is a worker session: it is an extra conversation and MUST be archivable when its window ends.
    if(((decl!==undefined&&isSingleSessionKind(decl.kind))||Boolean(s.bot_id))&&s.worker!==true)throw new ProtocolError('E_FORBIDDEN','Bot has one permanent conversation')
    if (s.state === 'archived') return { archived: true }
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    let r: ResultOf<'node.session.archive'>
    let deviceOfflineFallback = false
    try {
      r = await this.callDevice(s.device_id, 'node.session.archive', { sessionId })
    } catch (e) {
      if (
        e instanceof ProtocolError
        && (e.code === 'E_SESSION_NOT_FOUND' || e.code === 'E_DEVICE_OFFLINE')
        && s.started_by === 'device'
      ) {
        r = { archived: true }
        deviceOfflineFallback = e.code === 'E_DEVICE_OFFLINE'
      } else {
        throw e
      }
    }
    if (r.archived) {
      if (s.writes && !deviceOfflineFallback) await this.releaseOnDevice(s.device_id, sessionId, 'archived').catch(() => undefined)
      await this.store.archive(sessionId)
      if (s.project_id) {
        this.fanout.publishGlobal({ type: 'project_updated', projectId: s.project_id, at: Date.now() })
      }
      this.analytics?.recordSessionLifecycle({
        eventType: 'session.archived',
        actorKind: s.worker === true ? 'system' : 'user',
        sessionId,
        deviceId: s.device_id,
        agentId: s.agent_id,
        payload: { worker: s.worker === true },
      })
    }
    return { archived: r.archived }
  }

  /** Restore an archived non-worker session back to `idle`. Device session re-opens lazily on next send. */
  async unarchiveSession(sessionId: string): Promise<{ session: SessionMeta }> {
    const s = await this.store.require(sessionId)
    if (s.worker === true || s.kind === 'ask-fork') {
      throw new ProtocolError('E_FORBIDDEN', 'internal worker or fork sessions cannot be unarchived')
    }
    const meta = await this.store.unarchive(sessionId)
    if (s.project_id) {
      this.fanout.publishGlobal({ type: 'project_updated', projectId: s.project_id, at: Date.now() })
    }
    return { session: meta }
  }

  /**
   * Answer a pending app_request by calling node.session.answer on the owning device.
   * Idempotent by idempotencyKey (same key+params replays first response; same key different params => E_CONFLICT).
   * Device offline => E_DEVICE_OFFLINE (never queued). Timeout/disconnect mid-call => E_OUTCOME_UNKNOWN
   * (side-effecting, no auto-retry; the client must wait for the app_resolved timeline event).
   * The requestId must be a currently pending request for the session (unknown/already-resolved => E_CONFLICT).
   */
  async answerRequest(sessionId: string, input: AnswerInput): Promise<{ accepted: boolean; reply?: AnswerReply }> {
    const s = await this.store.require(sessionId)
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')

    // API convenience: a single-choice question may be answered with only `optionId` (the Web UI uses the answers
    // map, but external scripts tend to send optionId). DSH/Claude native answers need `{questionId: label}`, so
    // normalize here from the durable app_request payload. Approvals keep optionId unchanged.
    let answers = input.answers
    if (!answers && input.optionId) {
      const detail = await this.store.pendingRequestDetail(sessionId, input.requestId)
      const questions = Array.isArray(detail?.['questions']) ? detail['questions'] as Array<Record<string, unknown>> : []
      const kind = typeof detail?.['requestKind'] === 'string' ? detail['requestKind'] : undefined
      if (kind === 'question') {
        if (questions.length !== 1 || typeof questions[0]?.['id'] !== 'string') throw new ProtocolError('E_VALIDATION', 'this question needs an answers map keyed by question id')
        const opts = Array.isArray(questions[0]?.['options']) ? questions[0]['options'] as Array<Record<string, unknown>> : []
        if (!opts.some((o) => o['id'] === input.optionId || o['label'] === input.optionId)) throw new ProtocolError('E_VALIDATION', 'optionId is not one of the question options')
        answers = { [String(questions[0]['id'])]: input.optionId }
      }
    }

    // Enforce answer text size limits (question answers: each value <= LIMITS.answerValueMaxBytes bytes UTF-8)
    if (answers) {
      for (const [k, v] of Object.entries(answers)) {
        if (utf8ByteLength(v) > LIMITS.answerValueMaxBytes) throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `answer value for "${k}" exceeds the size limit`)
      }
    }

    const params: ParamsOf<'node.session.answer'> = {
      sessionId, requestId: input.requestId, by: input.by,
      ...(input.decision ? { decision: input.decision } : {}),
      ...(input.optionId ? { optionId: input.optionId } : {}),
      ...(answers ? { answers } : {}),
      ...(input.message ? { message: input.message } : {}),
    }
    const ph = createHash('sha256').update(JSON.stringify({ r: input.requestId, by: input.by, d: input.decision ?? null, o: input.optionId ?? null, a: answers ?? null, ...(input.message ? { m: input.message } : {}) })).digest('hex')
    const now = Date.now()

    // Replay precedes mutable pending/online checks: the successful result is durable.
    if (input.idempotencyKey) {
      const ex = (await this.db.query<{ params_hash: string; status: string; result: { accepted: boolean; reply?: unknown } | null }>(
        'SELECT params_hash, status, result FROM answer_ledger WHERE session_id=$1 AND idempotency_key=$2', [sessionId, input.idempotencyKey])).rows[0]
      if (ex) {
        if (ex.params_hash !== ph) throw new ProtocolError('E_CONFLICT', 'idempotency key reused with different parameters')
        if (ex.status === 'acked' && ex.result) return { accepted: ex.result.accepted, ...replyOf(ex.result) }
        if (ex.status === 'unknown') throw new ProtocolError('E_OUTCOME_UNKNOWN', 'an earlier answer has an unknown outcome; verify app_resolved before using a new key')
        if (ex.status === 'sending') throw new ProtocolError('E_CONFLICT', 'an answer with this idempotency key is still in flight')
        // status === 'failed': allow clean retry with the same idempotencyKey + identical params below
      }
    }
    if (!s.pending_requests.includes(input.requestId)) throw new ProtocolError('E_CONFLICT', `requestId ${input.requestId} is not a pending app_request for this session (unknown or already resolved)`)
    await this.ensureDeviceOnline(s.device_id)

    // ledger: insert-or-reclaim-failed (idempotencyKey)
    if (input.idempotencyKey) {
      const ins = await this.db.query(
        `INSERT INTO answer_ledger(session_id, idempotency_key, request_id, params_hash, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'sending',$5,$5) ON CONFLICT DO NOTHING`,
        [sessionId, input.idempotencyKey, input.requestId, ph, now])
      if ((ins.rowCount ?? 0) === 0) {
        const reclaimed = await this.db.query(
          `UPDATE answer_ledger SET status='sending', updated_at=$4 WHERE session_id=$1 AND idempotency_key=$2 AND params_hash=$3 AND status='failed'`,
          [sessionId, input.idempotencyKey, ph, now])
        if ((reclaimed.rowCount ?? 0) === 0) {
          const ex = (await this.db.query<{ params_hash: string; status: string; result: { accepted: boolean; reply?: unknown } | null }>(
            `SELECT params_hash, status, result FROM answer_ledger WHERE session_id=$1 AND idempotency_key=$2`, [sessionId, input.idempotencyKey])).rows[0]
          if (!ex) throw new ProtocolError('E_INTERNAL', 'answer ledger race')
          if (ex.params_hash !== ph) throw new ProtocolError('E_CONFLICT', 'idempotency key reused with different parameters')
          if (ex.status === 'acked' && ex.result) return { accepted: ex.result.accepted, ...replyOf(ex.result) }
          if (ex.status === 'unknown') throw new ProtocolError('E_OUTCOME_UNKNOWN', 'an earlier attempt with this idempotency key has an unknown outcome; verify the app_resolved event, then retry with a new key')
          // status 'sending' => still in flight
          throw new ProtocolError('E_CONFLICT', 'an answer with this idempotency key is still in flight')
        }
      }
    }

    try {
      const res = await this.callDevice(s.device_id, 'node.session.answer', params)
      if (!res.accepted) throw new ProtocolError('E_CONFLICT','the request is no longer pending on the device')
      // The reply did not travel with the decision (engine has no reason field, or an older device): send it as the next
      // user message of the session. Idempotent per answer key; a failed follow-up never undoes the decision.
      let reply: AnswerReply | undefined
      if (input.message) {
        if (res.messageDelivered === true) reply = 'native'
        else {
          try {
            await this.deliver(sessionId, { text: input.message, when: 'after_turn', origin: { kind: 'user' }, clientMessageId: `cm_reply_${input.idempotencyKey ?? input.requestId}` })
            reply = 'message'
          } catch (e) {
            this.log.warn({ sessionId, requestId: input.requestId, code: (e as { code?: string }).code }, 'approval reply follow-up failed')
            reply = 'failed'
          }
        }
      }
      const result = { accepted: res.accepted, ...(reply ? { reply } : {}) }
      if (input.idempotencyKey) await this.db.query(`UPDATE answer_ledger SET status='acked', result=$3, updated_at=$4 WHERE session_id=$1 AND idempotency_key=$2`, [sessionId, input.idempotencyKey, JSON.stringify(result), Date.now()])
      this.analytics?.recordSessionAnswer({
        sessionId,
        requestId: input.requestId,
        by: input.by,
        decision: input.decision,
        optionId: input.optionId,
        answers,
        message: input.message,
        replyDelivery: reply,
        at: Date.now(),
      })
      return result
    } catch (e) {
      const unknown = e instanceof ProtocolError && e.code === 'E_OUTCOME_UNKNOWN'
      if (input.idempotencyKey) await this.db.query(`UPDATE answer_ledger SET status=$3, updated_at=$4 WHERE session_id=$1 AND idempotency_key=$2`, [sessionId, input.idempotencyKey, unknown ? 'unknown' : 'failed', Date.now()])
      throw e
    }
  }

  /**
   * Read-only side-channel question (`ask` mode) about an existing or running session.
   * NEVER calls `deliver()`, NEVER writes to `session_events`, NEVER queues, and NEVER takes a write lease.
   * Follows the capability ladder: `fork` -> `snapshot` -> `digest` (Hub always serves `digest`).
   */
  async askSession(sessionId: string, input: SessionAskInput, digest?: DigestService): Promise<SessionAskResult> {
    const s = await this.store.require(sessionId)
    if (s.worker === true) {
      throw new ProtocolError('E_FORBIDDEN', 'worker sessions do not accept side-channel ask', { sessionId: s.id })
    }
    if (s.kind === 'ask-fork') {
      throw new ProtocolError('E_FORBIDDEN', 'ask-fork sessions do not accept side-channel ask', { sessionId: s.id })
    }
    const mode = input.mode ?? 'auto'
    const timeoutMs = Math.max(1_000, Math.min(600_000, input.timeoutMs ?? 90_000))
    const maxReplyChars = Math.max(100, Math.min(20_000, input.maxReplyChars ?? 2_000))
    void input.forkPoint
    const { decl } = await this.resolveAgentDelivery(s.device_id, s.agent_id)
    const caps = decl?.capabilities
    const online = s.device_id !== null && this.isOnline(s.device_id)
    const supports = {
      fork: caps?.fork === 'native' && caps.ask.includes('fork'),
      snapshot: !!caps && (caps.ask.includes('snapshot') || caps.fork === 'snapshot'),
      digest: true,
      readonly_resume: caps?.resumeReadonlyVerified === true && caps.ask.includes('readonly_resume'),
    }
    const availableModes = (Object.keys(supports) as AskMode[]).filter((m) => supports[m])
    if (mode === 'fork' && !supports.fork) {
      throw new ProtocolError('E_FORK_UNSUPPORTED', 'this agent cannot fork', { available: availableModes, hint: 'use snapshot, digest or auto' })
    }
    if (mode === 'readonly_resume' && !supports.readonly_resume) {
      throw new ProtocolError('E_FORK_UNSUPPORTED', 'readonly_resume is disabled until verified (capabilities.resumeReadonlyVerified)', { available: availableModes })
    }
    if ((mode === 'fork' || mode === 'readonly_resume') && !online) {
      throw new ProtocolError('E_DEVICE_OFFLINE', 'device is not connected', { deviceId: s.device_id })
    }
    if (mode === 'snapshot' && supports.snapshot && !online) {
      throw new ProtocolError('E_DEVICE_OFFLINE', 'device is not connected', { deviceId: s.device_id })
    }

    const tried: Array<{ mode: string; code: string; message: string }> = []
    let deviceAttemptFailed = false
    const deadlineMs = Date.now() + timeoutMs
    const order: Array<'fork' | 'snapshot' | 'readonly_resume' | 'digest'> =
      mode === 'auto'
        ? ['fork', 'snapshot', 'digest']
        : mode === 'digest'
          ? ['digest']
          : mode === 'fork'
            ? ['fork']
            : mode === 'readonly_resume'
              ? ['readonly_resume']
              : ['snapshot', 'digest']

    const buildDegradation = (modeUsed: 'fork' | 'snapshot' | 'readonly_resume' | 'digest'): {
      modelAsked: boolean
      degraded: boolean
      degradationReason: AskDegradationReason | null
      degradationNotice: string | null
    } => {
      const modelAsked = modeUsed !== 'digest'
      const degraded = (!modelAsked && mode !== 'digest') || tried.length > 0
      const degradationReason: AskDegradationReason | null = !degraded
        ? null
        : tried.some((x) => x.code === 'E_DEVICE_OFFLINE')
          ? 'device_offline'
          : tried.some((x) => x.code === 'E_ASK_TIMEOUT')
            ? 'timeout'
            : !deviceAttemptFailed && tried.length > 0 && tried.every((x) => x.code === 'E_FORK_UNSUPPORTED')
              ? 'agent_unsupported'
              : tried.length > 0
                ? 'fork_failed'
                : 'agent_unsupported'
      const degradationNotice = !degraded
        ? null
        : !modelAsked
          ? (degradationReason === 'device_offline'
              ? '已降级为只读历史摘要（未向目标模型提问，原因：目标设备当前离线）。'
              : degradationReason === 'timeout'
                ? '已降级为只读历史摘要（未向目标模型提问，原因：实时旁路提问超时）。'
                : degradationReason === 'fork_failed'
                  ? '已降级为只读历史摘要（未向目标模型提问，原因：实时旁路调用失败）。'
                  : '已降级为只读历史摘要（未向目标模型提问，原因：该执行器不支持真旁路问答）。')
          : '原分叉旁路失败，已回退到无工具快照模式并向模型提问。'
      return { modelAsked, degraded, degradationReason, degradationNotice }
    }

    for (const m of order) {
      if (m === 'digest') {
        const res = await this.askSessionDigest(s, input.question, maxReplyChars, digest)
        return {
          ...res,
          ...buildDegradation('digest'),
          requestedMode: mode,
          availableModes,
          ...(tried.length > 0 ? { tried, downgradedFrom: tried[0]!.mode } : {}),
        }
      }
      if (!supports[m]) {
        if (mode === 'auto') continue
        tried.push({ mode: m, code: 'E_FORK_UNSUPPORTED', message: `${m} not supported by this agent` })
        continue
      }
      if (s.state === 'archived' && mode !== 'fork' && mode !== 'readonly_resume') {
        tried.push({ mode: m, code: 'E_SESSION_ARCHIVED', message: 'session is archived; using historical digest' })
        continue
      }
      if (!online || !s.device_id) {
        if (mode === 'auto') {
          tried.push({ mode: m, code: 'E_DEVICE_OFFLINE', message: 'device is not connected' })
          continue
        }
        throw new ProtocolError('E_DEVICE_OFFLINE', 'device is not connected', { deviceId: s.device_id })
      }
      const remainingMs = deadlineMs - Date.now()
      if (remainingMs < 1_000 && tried.length > 0 && order.includes('digest')) {
        if (!tried.some((x) => x.code === 'E_ASK_TIMEOUT')) {
          tried.push({ mode: m, code: 'E_ASK_TIMEOUT', message: 'the question timed out' })
        }
        continue
      }
      const attemptTimeoutMs = Math.max(1_000, Math.min(timeoutMs, remainingMs))
      try {
        // Delegate ephemeral fork / snapshot / readonly_resume creation & cleanup atomically to `node.session.ask`
        // so we never leak a persisted `node.session.fork` thread before `askSide()` creates its own ephemeral read-only fork.
        const r = await this.callDevice(s.device_id, 'node.session.ask', {
          sessionId: s.id,
          question: input.question,
          mode: m,
          timeoutMs: attemptTimeoutMs,
          maxReplyChars,
          allowTools: false,
        }, attemptTimeoutMs + 5_000)
        const modeUsed: 'fork' | 'snapshot' | 'readonly_resume' =
          r.modeUsed === 'fork'
            ? 'fork'
            : r.modeUsed === 'readonly_resume'
              ? 'readonly_resume'
              : 'snapshot'
        return {
          sessionId: s.id,
          modeUsed,
          requestedMode: mode,
          availableModes,
          answerKind: 'model_answer',
          ...buildDegradation(modeUsed),
          answer: truncateText(scrubText(r.answer).text, maxReplyChars),
          forkId: r.forkRef ?? null,
          question: input.question,
          basedOn: r.basedOn as unknown as Record<string, unknown>,
          disclaimer: modeUsed === 'fork'
            ? 'Answered by a read-only fork at the last completed turn boundary; in-flight work is not visible.'
            : modeUsed === 'readonly_resume'
              ? 'Answered by a verified read-only resume without tools; in-flight work is not visible.'
              : 'Answered via read-only side question without tools; claims of having executed actions are not trustworthy.',
          ...(tried.length > 0 ? { tried, downgradedFrom: tried[0]!.mode } : {}),
        }
      } catch (e) {
        const mapped = e instanceof ProtocolError && (e.code === 'E_TIMEOUT' || e.code === 'E_OUTCOME_UNKNOWN')
          ? new ProtocolError('E_ASK_TIMEOUT', 'the question timed out', { mode: m })
          : e
        const code = mapped instanceof ProtocolError ? mapped.code : 'E_INTERNAL'
        if (
          mode === 'fork' ||
          mode === 'readonly_resume' ||
          !(
            code === 'E_FORK_UNSUPPORTED' ||
            code === 'E_DEVICE_OFFLINE' ||
            code === 'E_ASK_TIMEOUT' ||
            code === 'E_UNSUPPORTED_METHOD' ||
            code === 'E_NO_ENGINE_REF' ||
            code === 'E_AGENT_UNAVAILABLE' ||
            code === 'E_SESSION_NOT_FOUND' ||
            code === 'E_SESSION_ARCHIVED'
          )
        ) {
          throw mapped
        }
        deviceAttemptFailed = true
        tried.push({ mode: m, code, message: mapped instanceof ProtocolError ? mapped.message : 'failed' })
      }
    }
    throw new ProtocolError('E_FORK_UNSUPPORTED', 'no ask mode available', { available: availableModes })
  }

  private async askSessionDigest(
    s: SessionRow,
    question: string,
    maxReplyChars: number,
    digest?: DigestService,
  ): Promise<Omit<SessionAskResult, 'requestedMode' | 'availableModes' | 'modelAsked' | 'degraded' | 'degradationReason' | 'degradationNotice' | 'tried' | 'downgradedFrom'>> {
    if (digest) {
      const r = await digest.forSession(s.id, { limit: 5 })
      const entries = r.entries
      const latest = entries[0]
      const live = r.head.freshness.live
      return {
        sessionId: s.id,
        modeUsed: 'digest',
        answerKind: 'retrieved_entries',
        answer: null,
        entries: entries.map((e) => ({
          turn: e.turn,
          queryOrigin: e.queryOrigin,
          querySummary: e.querySummary,
          replySummary: e.replySummary,
          replyExcerpt: truncateText(e.replyText ?? '', Math.min(700, maxReplyChars)),
          outcome: e.outcome,
          endedAt: e.endedAt,
          filesTouched: e.filesTouched,
        })),
        rollingSummary: r.head.rollingSummary,
        question,
        basedOn: {
          turn: latest?.turn ?? null,
          asOf: r.head.lastTurnAt,
          includesInflight: false,
          freshness: r.head.freshness.state,
          runningNow: live ? { query: live.query, sinceMs: live.sinceMs } : null,
        },
        disclaimer: 'No model was asked. These are the most recent read-only digest entries; the main turn was not interrupted or queued.'
          + (live ? ' (a turn is running right now)' : ''),
      }
    }
    // Read-only fallback when DigestService is not attached (e.g. minimal hub): read recent session_events without mutating anything.
    const evRows = (await this.db.query<{ kind: string; payload: Record<string, unknown>; received_at: number }>(
      `SELECT kind, payload, received_at FROM session_events
        WHERE session_id=$1 AND kind IN ('user_message','text_delta','turn_ended')
        ORDER BY seq DESC LIMIT 40`,
      [s.id],
    )).rows.reverse()
    let lastUserQuery: string | null = null
    let lastUserAt: number | null = null
    const replies: string[] = []
    for (const row of evRows) {
      if (row.kind === 'user_message' && typeof row.payload['input'] === 'string') {
        lastUserQuery = scrubText(row.payload['input']).text
        lastUserAt = Number(row.received_at)
      } else if (row.kind === 'text_delta' && typeof row.payload['text'] === 'string') {
        replies.push(row.payload['text'])
      }
    }
    const excerpt = truncateText(scrubText(replies.join('')).text, Math.min(700, maxReplyChars))
    const runningNow = s.state === 'running' && lastUserQuery
      ? { query: truncateText(lastUserQuery, 200), sinceMs: lastUserAt ?? Number(s.last_at) }
      : null
    return {
      sessionId: s.id,
      modeUsed: 'digest',
      answerKind: 'retrieved_entries',
      answer: null,
      entries: lastUserQuery || excerpt
        ? [{
            turn: s.turn_count,
            querySummary: lastUserQuery ? truncateText(lastUserQuery, 200) : null,
            replyExcerpt: excerpt,
            outcome: s.state === 'running' ? 'running' : 'done',
            endedAt: Number(s.last_at),
          }]
        : [],
      rollingSummary: s.last_preview ?? null,
      question,
      basedOn: {
        turn: s.turn_count,
        asOf: Number(s.last_at),
        includesInflight: false,
        freshness: s.state === 'running' ? 'running' : 'fresh',
        runningNow,
      },
      disclaimer: 'Read-only digest snapshot from hub records; the main turn was not interrupted or queued.',
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    for (const grace of this.offlineGrace.values()) {
      clearTimeout(grace.timer)
      for (const resolve of grace.waiters) { try { resolve(false) } catch { /* ignore */ } }
      grace.waiters.clear()
    }
    this.offlineGrace.clear()
    for (const t of this.connectReconcileTimers.values()) clearTimeout(t)
    this.connectReconcileTimers.clear()
    for (const l of this.links.values()) { l.notify('node.hub.closing', { reason: 'shutdown', reconnectAfterMs: 2000 }); l.close(CLOSE.shutdown, 'server shutdown') }
    this.onlineListeners.clear()
    this.fanout.closeAll('shutdown')
    await Promise.allSettled([...this.presenceJobs])
    await this.sseReplay?.flush()
  }
}

/**
 * Derive strong, deterministic identity keys from a device's `NodeHello` so the Hub can recognize
 * the exact same physical machine, SSH remote host, or singleton Super Agent when it reconnects
 * under a newly paired `deviceId` and seamlessly adopt its sessions, projects, and preferences.
 *
 * Returns `[]` when no strong identity signal is present (never matches by display name alone).
 */
export function deviceIdentityKeys(node: NodeHello | null | undefined): string[] {
  if (!node || typeof node !== 'object') return []
  const agents = Array.isArray(node.agents) ? node.agents : []
  const meta = (node.meta && typeof node.meta === 'object' ? node.meta : undefined) as Record<string, unknown> | undefined
  if (agents.some((a) => a && a.kind === 'super')) {
    const caps = Array.isArray(meta?.['capabilities']) ? new Set(meta['capabilities'] as string[]) : undefined
    if (caps?.has('server-bot-host')) return ['super-agent:server']
    if (caps?.has('local-bot-host')) return ['super-agent:local']
    return ['super-agent:singleton']
  }
  if (!meta) return []
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  if (meta['transport'] === 'ssh-relay') {
    const keys: string[] = []
    const remoteHostname = str(meta['remoteHostname']).toLowerCase()
    const remoteHome = str(meta['remoteHome'])
    if (remoteHostname && remoteHome) {
      keys.push(`ssh-host:${remoteHostname}::${remoteHome}`)
    }
    const sshHost = str(meta['sshHost']).toLowerCase()
    if (sshHost) {
      const userOrHome = (str(meta['sshUser']) || remoteHome).toLowerCase()
      keys.push(`ssh-target:${sshHost}::${userOrHome}`)
    }
    return [...new Set(keys)]
  }
  const fp = str(meta['machineFingerprint']).toLowerCase()
  if (fp.length >= 16) {
    const platform = str(node.device?.platform).toLowerCase() || 'unknown'
    return [`machine:${platform}::${fp}`]
  }
  return []
}
