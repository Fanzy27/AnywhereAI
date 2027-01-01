/** Shared wiring for `main.ts` (production) and `dev.ts`: migrations, admin/setup, hub, HTTP server, maintenance timers, and one `stop()` that undoes all of it. Own work. */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import { PROTOCOL_VERSION, normalizePairingPublicUrl } from '@anywhereai/protocol'
import type { Config } from './config.ts'
import type { Log } from './util/logger.ts'
import { Db, runMigrations } from './db/pool.ts'
import { AuthService } from './auth/service.ts'
import { SessionStore } from './store/sessions.ts'
import { Fanout } from './hub/fanout.ts'
import { Hub } from './hub/hub.ts'
import { SseReplayStore } from './hub/sse-replay.ts'
import { buildServer } from './http/server.ts'
import { Maintenance } from './maint/timers.ts'
import { loadDefaultTokenizer, type Tokenizer } from './docs/tokenize.ts'
import { DocEmbedder, embeddingClientFromConfig, type EmbeddingClient } from './docs/embeddings.ts'
import { ChiefService } from './chief/service.ts'
import { onDocCommitted } from './docs/commit.ts'
import { MarkdownVault } from './docs/vault.ts'
import { DocAssetStore } from './docs/assets.ts'
import { MemoryAtlasMaintainer } from './docs/memory.ts'
import type { Summarizer } from './digest/summarize.ts'
import { ExtractionWorker, llmFromConfig } from './extract/worker.ts'
import { timelineSink } from './docs/timeline.ts'
import { Reminders } from './reminders/service.ts'
import { DailyDigest } from './digest/daily.ts'
import { NightlyMemoryDistiller } from './digest/memory-distill.ts'
import { ProactiveScheduler } from './chief/proactive.ts'
import { WatchersService, type SafeFetchImpl } from './chief/watchers.ts'
import { Notifications } from './notifications/service.ts'
import { SourceConnectorManager } from './sources/manager.ts'
import { SecretVault } from './kernel/secrets.ts'
import { PeriodicReportRunner } from './reports/runner.ts'
import { PushService } from './push/service.ts'
import { AttachmentStore } from './attachments/store.ts'
import { CalendarSyncService } from './calendar-sync/service.ts'
import { DailyService } from './daily/service.ts'
import { AnalyticsService } from './analytics/service.ts'
import { McpRegistryService } from './mcp/store.ts'
import { McpOAuthService } from './mcp/oauth.ts'
import { McpProbeService } from './mcp/probe.ts'
import { McpRelayService } from './mcp/relay.ts'
import { McpSyncService } from './mcp/sync.ts'
import { ProjectsService } from './projects/service.ts'
import { BotOrgService } from './bots/org.ts'
import { BotRegistryService } from './bots/registry.ts'
import { BotInjectionService } from './bots/injection.ts'
import { ExternalBotService } from './bots/external.ts'
import { BuiltinBotRulesService } from './bots/builtin-rules.ts'
import { HubSpeechService } from './speech/service.ts'
import { dispatchPendingProposals, sweepAcceptances } from './proposals/service.ts'
import type { WorkLinkService } from './kernel/work-links.ts'
import type { KernelOutboxService } from './kernel/outbox.ts'
import type { BotHandoffService } from './kernel/bot-handoffs.ts'
import type { BotKvMemoryService } from './kernel/bot-kv-memory.ts'
import type { ProjectBotBindingService } from './kernel/project-bot-bindings.ts'
import type { WorkspaceAllocationService } from './kernel/workspace-allocations.ts'
import {
  BUNDLED_FEATURED_PLUGINS,
  loadDevPluginsFromDirs,
  loadFeaturedManifestFromDir,
  PluginEventDispatcher,
  PluginSchedulerService,
  resolveFeaturedPluginDir,
  type PluginManager,
  type PluginMcpGateway,
  type PluginRegistryService,
  type PluginStorageService,
  type SidecarHostManager,
  type ToolEpochService,
  type WidgetSummaryCard,
} from './kernel/plugins/index.ts'
import { createAnywhereReportsPlugin } from './plugins/anywhere-reports/index.ts'
import { createAnywhereSourcesPlugin } from './plugins/anywhere-sources/index.ts'
import { createAnywhereInboxPlugin } from './plugins/anywhere-inbox/index.ts'
import { createAnywhereDailyPlugin } from './plugins/anywhere-daily/index.ts'
import { createAnywhereDocsPlugin } from './plugins/anywhere-docs/index.ts'
import { upgradeBotsForPluginManifest } from './bots/template-upgrades.ts'

export interface Core { db: Db; auth: AuthService; store: SessionStore; hub: Hub; workLinks: WorkLinkService; outbox: KernelOutboxService; botHandoffs: BotHandoffService; botKvMemory: BotKvMemoryService; projectBotBindings: ProjectBotBindingService; workspaces: WorkspaceAllocationService; plugins: PluginManager; pluginStorage: PluginStorageService; sidecars: SidecarHostManager; pluginRegistry: PluginRegistryService; pluginScheduler: PluginSchedulerService; toolEpochs: ToolEpochService; pluginGateway: PluginMcpGateway; chief: ChiefService; watchers: WatchersService; monitor: ExtractionWorker; reports: PeriodicReportRunner; sources: SourceConnectorManager; calendarSync: CalendarSyncService; analytics: AnalyticsService; mcp: McpRegistryService; mcpOAuth: McpOAuthService; mcpProbe: McpProbeService; mcpRelay: McpRelayService; mcpSync: McpSyncService; projects: ProjectsService; botOrg: BotOrgService; botRegistry: BotRegistryService; botInjection: BotInjectionService; externalBots: ExternalBotService; builtinBotRules: BuiltinBotRulesService; speech: HubSpeechService; app: FastifyInstance; maint: Maintenance; setupTokenPrinted: boolean; vault?: MarkdownVault; memoryAtlas?: MemoryAtlasMaintainer; memoryDistiller?: NightlyMemoryDistiller; docEmbedder?: DocEmbedder; setPublicUrl(url: string | null): string | null; getPublicUrl(): string | null; stop(): Promise<void> }

/** Print the one-time setup token. Goes to the server log exactly once; nothing else ever logs it. */
export function printSetupToken(log: Log, raw: string): void {
  const line = `FIRST-RUN SETUP: no admin exists. One-time setup token (shown once, valid until used or the next restart): ${raw} -- POST /api/v1/setup {"setupToken":"<token>"} returns the admin token once.`
  if (log.isLevelEnabled('warn')) log.warn(line)
  else process.stderr.write(line + '\n')   // a quiet log level must not hide the only way to finish setup
}

/** `tokenizer`: undefined = try nodejieba (optional dependency); `false` = none (simple tsvector + substring only). `docNow` = clock of the document write limiter (tests). */
export async function bootCore(cfg: Config, log: Log, db: Db, opts: { listen?: boolean; tokenizer?: Tokenizer | false; docNow?: () => number; summarizer?: Summarizer; chiefNow?: () => number; embedder?: EmbeddingClient; llmFetch?: typeof fetch; watcherFetch?: SafeFetchImpl; allowLoopbackWatchers?: boolean; externalWebhookFetch?: typeof fetch; allowLoopbackExternalWebhooks?: boolean; externalSweepIntervalMs?: number; hostVersion?: string; pluginRegistryUrl?: string; pluginRegistryPinnedKeys?: Readonly<Record<string, string>>; pluginRegistryFetch?: typeof fetch; allowLoopbackPluginRegistry?: boolean; pluginRevokedPollMs?: number; startRevocationPoller?: boolean } = {}): Promise<Core> {
  const mig = await runMigrations(db, { pgvector: cfg.AA_PGVECTOR })
  if (mig.deferred.length > 0) log.info({ deferred: mig.deferred }, 'conditional migrations not applied (AA_PGVECTOR is off)')
  const auth = new AuthService(db, log, { adminToken: cfg.AA_ADMIN_TOKEN, pairingCodeTtlSec: cfg.AA_PAIRING_TTL_SEC, serverVersion: PROTOCOL_VERSION, setupMaxFailures: cfg.AA_SETUP_MAX_FAILURES, setupLockSec: cfg.AA_SETUP_LOCK_SEC })
  await auth.loadAdmin()
  const setupTokenPrinted = await auth.ensureSetupToken((raw) => printSetupToken(log, raw))
  const store = new SessionStore(db, log, { catchupMaxEvents: cfg.AA_CATCHUP_MAX_EVENTS })
  const sseReplay = new SseReplayStore(db, log)
  await sseReplay.init()
  const fanout = new Fanout({ coalesceMs: cfg.AA_COALESCE_MS, maxBacklog: cfg.AA_STREAM_MAX_BACKLOG, maxBuffered: 5_000 }, sseReplay)
  const hub = new Hub({
    db,
    log,
    cfg,
    auth,
    store,
    fanout,
    serverVersion: PROTOCOL_VERSION,
    hostVersion: opts.hostVersion,
    pluginRegistryUrl: opts.pluginRegistryUrl,
    pluginRegistryPinnedKeys: opts.pluginRegistryPinnedKeys,
    pluginRegistryFetch: opts.pluginRegistryFetch,
    allowLoopbackPluginRegistry: opts.allowLoopbackPluginRegistry,
    pluginRevokedPollMs: opts.pluginRevokedPollMs,
  })
  hub.sseReplay = sseReplay
  const attachments = new AttachmentStore({ db, cfg, now: opts.chiefNow })
  hub.attachments = attachments
  const docAssets = new DocAssetStore({ db, dataDir: cfg.AA_DATA_DIR, log, now: opts.docNow })
  hub.docAssets = docAssets
  const push = new PushService({ db, log, cfg, now: opts.chiefNow })
  hub.push = push
  await push.init()
  // Durable presence: a restart must not look like every device just went offline (bugfix-contract §3.8).
  await hub.loadPresence()
  // Startup self-heal: reconcile historical stuck sessions whose device has already been offline past threshold (or has no device).
  await hub.reconcileStaleSessions({ startupOnlyOffline: true }).catch((err: unknown) => {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'startup stale session reconciliation failed')
  })
  const maint = new Maintenance({
    db,
    log,
    store,
    auth,
    tickets: hub.tickets,
    downloadTickets: hub.downloadTickets,
    reconcileSessions: () => hub.reconcileStaleSessions(),
    pruneOutbox: async (now) => (await hub.outbox.prune({ now })).deleted,
  }, {
    sources: true, dataDir: cfg.AA_DATA_DIR, intervalMs: cfg.AA_MAINT_INTERVAL_MS, ticketSweepMs: cfg.AA_TICKET_SWEEP_MS, rawRetentionDays: cfg.AA_RAW_RETENTION_DAYS,
    idempotencyTtlHours: cfg.AA_IDEMPOTENCY_TTL_HOURS, pairingRetentionHours: cfg.AA_PAIRING_RETENTION_HOURS, ledgerTtlDays: cfg.AA_LEDGER_TTL_DAYS,
    sseReplay: { retentionHours: cfg.AA_SSE_REPLAY_RETENTION_HOURS, maxRows: cfg.AA_SSE_REPLAY_MAX_ROWS },
    reconcileIntervalMs: Math.min(120_000, cfg.AA_MAINT_INTERVAL_MS),
  })
  // Deferred until after `pluginEventDispatcher.init()/start()` and `plugins.bootstrap()` so outbox pruning
  // never marks unregistered consumer cursors as `expired` on boot.
  const tokenize = opts.tokenizer === false ? undefined : (opts.tokenizer ?? loadDefaultTokenizer(log))
  const embedder = opts.embedder ?? embeddingClientFromConfig(cfg)
  const docEmbedder = new DocEmbedder({ db, embedder, pgvectorEnabled: cfg.AA_PGVECTOR, log })
  const secretVault = SecretVault.fromDataDir(cfg.AA_DATA_DIR, cfg.AA_SOURCE_SECRET_KEY)
  const chief = new ChiefService({ hub, cfg, log, tokenize, summarizer: opts.summarizer, embedder, vault: secretVault, llmFetch: opts.llmFetch, now: opts.chiefNow })
  hub.wakes = chief.wakes
  hub.proactivity = chief.proactivity
  push.setProactivity(chief.proactivity)
  hub.rules = chief.rules
  await chief.start()
  const vault=cfg.AA_VAULT?new MarkdownVault(db,cfg.AA_VAULT,log,store,tokenize,docAssets):undefined
  if(vault){hub.vault=vault}
  const memoryAtlas = new MemoryAtlasMaintainer(
    { db, log, emit: timelineSink(store), tokenize, ...(opts.chiefNow ? { now: opts.chiefNow } : {}) },
    { autoCreate: vault !== undefined },
  )
  hub.reminders=new Reminders(db,log,opts.chiefNow)
  hub.dailyDigest=new DailyDigest(db,log,opts.chiefNow)
  const memoryDistiller = new NightlyMemoryDistiller({
    db,
    cfg,
    log,
    emit: timelineSink(store),
    ...(tokenize ? { tokenize } : {}),
    vault: secretVault,
    ...(opts.llmFetch ? { llmFetch: opts.llmFetch } : {}),
    ...(opts.chiefNow ? { now: opts.chiefNow } : {}),
  })
  hub.memoryDistiller = memoryDistiller
  hub.notifications=new Notifications(db,log,opts.chiefNow,push)
  const pluginLlm = llmFromConfig(cfg, opts.llmFetch)
  hub.pluginAiAssist = async (_pluginId, input) => {
    if (!pluginLlm?.configured) return { configured: false }
    const messages = [
      ...(input.systemPrompt ? [{ role: 'system' as const, content: input.systemPrompt }] : []),
      { role: 'user' as const, content: input.userPrompt },
    ]
    const out = await pluginLlm.text(messages, {
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
    })
    return { configured: true, text: out.text, model: out.model }
  }
  hub.pluginNotificationSink = async (pluginId, input) => {
    const priority = input.severity === 'alert' ? 90 : input.severity === 'warn' ? 70 : 40
    const safeRef = input.deepLink && input.deepLink.startsWith('#/') ? input.deepLink : undefined
    const id = await hub.notifications!.create({
      kind: `plugin:${input.category ?? pluginId}`,
      title: input.title,
      body: input.body ?? '',
      ...(safeRef ? { ref: safeRef } : {}),
      priority,
    })
    return { ok: true, id }
  }
  hub.pluginWakeSink = async (input) => {
    const res = await hub.wakes!.enqueueWithResult({
      kind: 'plugin_signal',
      targetAgentId: input.targetBotId,
      dedupeKey: input.dedupeKey,
      text: input.text,
      priority: input.priority ?? 65,
      hidden: true,
      payload: { ...(input.payload ?? {}), sourcePluginId: input.pluginId, taintLevel: input.taintLevel },
      taintLevel: input.taintLevel,
      sourcePluginId: input.pluginId,
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      cascadeDepth: input.cascadeDepth,
    })
    return {
      ok: res.id !== undefined,
      ...(res.id !== undefined ? { wakeId: res.id } : {}),
      ...(res.skippedReason ? { skippedReason: res.skippedReason } : {}),
    }
  }
  const pluginScheduler = new PluginSchedulerService({
    plugins: hub.plugins,
    db,
    log,
    ...(opts.chiefNow ? { now: opts.chiefNow } : {}),
    getTimezone: async () => {
      if (!hub.proactivity) return 'Asia/Shanghai'
      const s = await hub.proactivity.get().catch(() => null)
      return s?.timezone || 'Asia/Shanghai'
    },
    isQuietHours: async () => {
      if (!hub.proactivity) return false
      const s = await hub.proactivity.get().catch(() => null)
      if (!s) return false
      return hub.proactivity.evaluateQuiet(s, opts.chiefNow?.() ?? Date.now()).silenced
    },
    wakeTemplateBot: async (input) => hub.pluginWakeSink!(input),
  })
  const pluginEventDispatcher = new PluginEventDispatcher({
    db,
    outbox: hub.outbox,
    plugins: hub.plugins,
    rules: hub.rules,
    enqueueWake: (input) => hub.wakes!.enqueueWithResult(input),
    log,
    ...(opts.chiefNow ? { now: opts.chiefNow } : {}),
  })
  await pluginEventDispatcher.init()
  pluginEventDispatcher.start()
  const offDocCommitted = onDocCommitted(db, (paths) => {
    const publicPaths = paths.filter((p) => {
      const lower = p.toLowerCase()
      return lower !== 'sealed' && !lower.startsWith('sealed/')
    })
    if (publicPaths.length === 0) return
    void (async () => {
      const liveRes = await db.query<{ path: string }>(
        `SELECT path FROM documents WHERE path = ANY($1::text[]) AND agent_access IN ('open', 'read')`,
        [publicPaths],
      )
      const visible = new Set(liveRes.rows.map((r) => r.path))
      const missing = publicPaths.filter((p) => !visible.has(p))
      if (missing.length > 0) {
        const delRes = await db.query<{ path: string; change_type: string; agent_access: string }>(
          `SELECT DISTINCT ON (path) path, change_type, agent_access
             FROM document_revisions
            WHERE path = ANY($1::text[])
            ORDER BY path, revision DESC`,
          [missing],
        ).catch(() => ({ rows: [] as Array<{ path: string; change_type: string; agent_access: string }> }))
        for (const r of delRes.rows) {
          if (r.change_type === 'delete' && (r.agent_access === 'open' || r.agent_access === 'read')) {
            visible.add(r.path)
          }
        }
      }
      const list = [...visible]
      if (list.length === 0) return
      await hub.outbox.emit('docs.committed', { paths: list }, { aggregateKind: 'docs', aggregateId: list[0] })
    })().catch(() => undefined)
  })
  const reports = new PeriodicReportRunner({ db, hub, cfg, wakes: hub.wakes!, log, ...(hub.proactivity ? { policy: hub.proactivity } : {}), ...(hub.dailyDigest ? { daily: hub.dailyDigest } : {}), ...(opts.chiefNow ? { now: opts.chiefNow } : {}) })
  hub.reports = reports
  const watchers = new WatchersService({
    db,
    wakes: hub.wakes!,
    log,
    push,
    platformSecrets: [cfg.AA_ADMIN_TOKEN, cfg.AA_SOURCE_SECRET_KEY].filter((s): s is string => typeof s === 'string' && s.trim().length >= 8),
    ...(opts.chiefNow ? { now: opts.chiefNow } : {}),
    ...(opts.watcherFetch ? { fetchImpl: opts.watcherFetch } : {}),
    ...(opts.allowLoopbackWatchers === true ? { allowLoopbackForTest: true } : {}),
  })
  hub.watchers = watchers
  const proactive=new ProactiveScheduler({db,log,wakes:hub.wakes!, ...(hub.reminders?{reminders:hub.reminders}:{}), ...(hub.dailyDigest?{daily:hub.dailyDigest}:{}), ...(hub.proactivity?{policy:hub.proactivity}:{}), ...(hub.rules?{rules:hub.rules}:{}), watchers, reports, memoryDistiller, push, ...(hub.notifications?{notifications:hub.notifications}:{}), enqueueManagedDailyDigest: () => chief.wakeDispatcher.enqueueDueDailyDigestIfManaged(), isReportsEnabled: () => hub.plugins.isEnabled('anywhere.reports'), isInboxEnabled: () => hub.plugins.isEnabled('anywhere.inbox'), isDailyEnabled: () => hub.plugins.isEnabled('anywhere.daily'), isDocsEnabled: () => hub.plugins.isEnabled('anywhere.docs'), drainExpiredHumanLeases: (now) => hub.drainExpiredHumanLeaseWaitQueues(now), drainOutbox: () => hub.outbox.drainMatchingConsumers(), sweepProposals: async (now) => { await dispatchPendingProposals({ db, hub, tasks: chief.tasks, log, events: chief.events }, now); await sweepAcceptances({ db, hub, tasks: chief.tasks, log, events: chief.events }, now) }, ...(opts.chiefNow?{now:opts.chiefNow}:{})})
  hub.proactive=proactive
  const monitor = new ExtractionWorker({ db, log, cfg, hub, tasks: chief.tasks, tokenize, emit: timelineSink(store), llm: llmFromConfig(cfg), events: chief.events, ...(opts.chiefNow ? { now: opts.chiefNow } : {}) })
  const sources = new SourceConnectorManager({ hub, log })
  hub.sources = sources
  const daily = new DailyService({ db, vault: secretVault, ...(opts.chiefNow ? { now: opts.chiefNow } : {}) })
  hub.daily = daily
  const calendarSync = new CalendarSyncService({
    db,
    cfg,
    log,
    hub,
    vault: sources.service.vault,
    docDeps: { db, log, emit: timelineSink(store), tokenize, now: opts.docNow },
    ...(opts.chiefNow ? { now: opts.chiefNow } : {}),
  })
  hub.calendarSync = calendarSync
  const analytics = new AnalyticsService({ db, cfg, log, store, ...(opts.chiefNow ? { now: opts.chiefNow } : {}) })
  hub.analytics = analytics
  const mcp = new McpRegistryService({ db, hub, cfg, log, vault: sources.service.vault })
  hub.mcp = mcp
  let app: FastifyInstance | undefined
  const getHubBaseUrl = (deviceId?: string): string => {
    if (cfg.AA_PUBLIC_URL) return cfg.AA_PUBLIC_URL.replace(/\/+$/, '')
    const linkOrigin = deviceId ? hub.linkOrigin(deviceId) : undefined
    if (linkOrigin) return linkOrigin.replace(/\/+$/, '')
    const addr = app?.server.address()
    const port = addr && typeof addr === 'object' ? addr.port : cfg.AA_PORT
    const host = cfg.AA_HOST === '0.0.0.0' || cfg.AA_HOST === '::' ? '127.0.0.1' : cfg.AA_HOST
    return `http://${host}:${port}`
  }
  const mcpSync = new McpSyncService({ db, hub, cfg, log, vault: sources.service.vault, getHubBaseUrl })
  const mcpOAuth = new McpOAuthService({
    db,
    hub,
    cfg,
    log,
    vault: sources.service.vault,
    onSyncNeeded: (agentIds) => mcpSync.syncForAgents(agentIds),
  })
  const mcpProbe = new McpProbeService({
    db,
    hub,
    cfg,
    log,
    vault: sources.service.vault,
    registry: mcp,
    oauth: mcpOAuth,
  })
  const mcpRelay = new McpRelayService({
    db,
    hub,
    cfg,
    log,
    vault: sources.service.vault,
    registry: mcp,
    oauth: mcpOAuth,
  })
  mcp.setHooks({
    onSyncNeeded: (agentIds) => mcpSync.syncForAgents(agentIds),
    onTokensCleared: (snapshot) => mcpOAuth.revokeTokensBestEffort(snapshot),
  })
  hub.mcpSync = mcpSync
  hub.mcpOAuth = mcpOAuth
  hub.mcpProbe = mcpProbe
  hub.mcpRelay = mcpRelay
  const offMcpOnline = hub.onOnlineChange((deviceId, online) => {
    if (online) {
      void mcpSync.syncDevice(deviceId).catch(() => undefined)
      void hub.callDevice(deviceId, 'node.plugin.sync', {
        plugins: {
          'anywhere.docs': { enabled: hub.plugins.isActiveOrUnbootstrapped('anywhere.docs') },
        },
      }).catch(() => undefined)
      if (opts.startRevocationPoller === true || (opts.startRevocationPoller !== false && opts.listen !== false)) {
        hub.registerDeviceReconnectRevocationSync(
          deviceId,
          hub.pluginRegistry.checkAllRevocations().catch(() => undefined),
        )
      }
    }
  })
  const projects = new ProjectsService({ db, hub, cfg, log, tokenize })
  hub.projects = projects
  const botOrg = new BotOrgService(
    { db, hub, cfg, log, emit: timelineSink(store), tokenize, ...(opts.chiefNow ? { now: opts.chiefNow } : {}) },
    { autoCreate: vault !== undefined },
  )
  hub.botOrg = botOrg
  const botRegistry = new BotRegistryService({ db, hub, cfg, log, vault: secretVault, ...(opts.chiefNow ? { now: opts.chiefNow } : {}) })
  hub.botRegistry = botRegistry
  const botInjection = new BotInjectionService({ db, hub, cfg, log, registry: botRegistry, router: chief.router, ...(opts.chiefNow ? { now: opts.chiefNow } : {}) })
  hub.botInjection = botInjection
  const externalBots = new ExternalBotService({
    db,
    hub,
    cfg,
    log,
    registry: botRegistry,
    injection: botInjection,
    router: chief.router,
    getHubBaseUrl: () => getHubBaseUrl(),
    vault: secretVault,
    ...(opts.chiefNow ? { now: opts.chiefNow } : {}),
    ...(opts.externalWebhookFetch ? { fetchFn: opts.externalWebhookFetch } : {}),
    ...(opts.allowLoopbackExternalWebhooks === true ? { allowLoopbackWebhooks: true } : {}),
    ...(opts.externalSweepIntervalMs !== undefined ? { sweepIntervalMs: opts.externalSweepIntervalMs } : {}),
    ...(tokenize ? { tokenize } : {}),
    ...(opts.docNow ? { docNow: opts.docNow } : {}),
  })
  hub.externalBots = externalBots
  hub.onBotExecutorRecovered = () => { chief.wakeDispatcher.kick(); externalBots.kick() }
  const builtinBotRules = new BuiltinBotRulesService({ db, ...(opts.chiefNow ? { now: opts.chiefNow } : {}) })
  hub.builtinBotRules = builtinBotRules
  if (vault) {
    vault.onAfterObserve = async (paths) => {
      await projects.syncFromConfigDocs(paths)
      await botOrg.syncFromObservedDocs(paths)
    }
  }
  const speech = new HubSpeechService({ dataDir: cfg.AA_DATA_DIR })
  // Register kernel-owned widget summary provider (active/waiting sessions) + Tier 0 builtin plugins, then bootstrap!
  hub.plugins.widgets.registerProvider({
    widgetId: 'kernel.sessions',
    pluginId: 'kernel',
    title: { zh: '活跃会话', en: 'Active Sessions' },
    async fetchCards({ limit, includePrivate }): Promise<WidgetSummaryCard[]> {
      const list = await hub.store.list({ limit: Math.min(limit * 2, 50) })
      return list.sessions
        .filter((s) => s.state === 'running' || s.state === 'waiting_user' || s.state === 'queued')
        .filter((s) => s.privacy !== 'sensitive' && (includePrivate || s.privacy !== 'private'))
        .slice(0, limit)
        .map((s): WidgetSummaryCard => ({
          id: `session:${s.id}`,
          title: s.privacy === 'normal' ? (s.title || s.id) : 'Private session',
          subtitle: s.agentId,
          badge: {
            text: s.state === 'waiting_user' ? 'needs_input' : s.state,
            tone: s.state === 'waiting_user' ? 'warn' : 'info',
          },
          timestamp: s.lastAt,
          sensitivity: s.privacy === 'private' ? 'private' : 'public',
          deepLink: `#/chat/${encodeURIComponent(s.id)}`,
        }))
    },
  })
  let coreStarted = false
  hub.plugins.onPluginUpgraded = async (prev, next) => {
    await upgradeBotsForPluginManifest(db, prev, next, opts.chiefNow?.() ?? Date.now())
  }
  hub.plugins.registerBuiltin(createAnywhereReportsPlugin({ db, hub }))
  hub.plugins.registerBuiltin(createAnywhereSourcesPlugin({
    db,
    hub,
    sources,
    monitor,
    isCoreStarted: () => coreStarted,
  }))
  hub.plugins.registerBuiltin(createAnywhereInboxPlugin({
    db,
    hub,
    tasks: chief.tasks,
    log,
    events: chief.events,
    tokenize,
    emit: timelineSink(store),
    now: opts.chiefNow,
  }))
  hub.plugins.registerBuiltin(createAnywhereDailyPlugin({
    db,
    daily,
    calendarSync,
    isCoreStarted: () => coreStarted,
  }))
  hub.plugins.registerBuiltin(createAnywhereDocsPlugin({
    db,
    hub,
    log,
    vault,
    docAssets,
    memoryAtlas,
    docEmbedder,
    tokenize,
    emit: timelineSink(store),
    isCoreStarted: () => coreStarted,
    now: opts.docNow ?? opts.chiefNow,
  }))
  const offPluginFanout = hub.plugins.onLifecycle((ev) => {
    hub.fanout.publishGlobal({
      type: 'plugins_changed',
      pluginId: ev.pluginId,
      action: ev.action,
      at: Date.now(),
    })
  })
  void offPluginFanout
  await hub.plugins.bootstrap()
  // Register bundled flagship community showcase plugins BEFORE `pluginRegistry.bootstrap()` so
  // both Discover and restart/upgrade webAssetsDir & sidecar path self-healing have live paths
  // across monorepo dev, Linux server bundles (`packages/core/dist`), and packaged Electron Desktop
  // (`runtime/node_modules/@anywhereai/core/dist`).
  const coreModuleDir = resolve(fileURLToPath(new URL('.', import.meta.url)))
  for (const { subdir, expectedId } of BUNDLED_FEATURED_PLUGINS) {
    const { resolvedDir, searchedPaths } = resolveFeaturedPluginDir(subdir, { moduleDir: coreModuleDir })
    const featured = resolvedDir ? loadFeaturedManifestFromDir(resolvedDir, { log, expectedId }) : null
    if (featured) {
      hub.pluginRegistry.registerFeaturedPlugin(featured)
    } else {
      log.warn(
        { subdir, expectedId, resolvedDir, searchedPaths },
        'featured flagship community plugin directory not found; plugin will be omitted from offline Marketplace Discover',
      )
    }
  }
  await hub.pluginRegistry.bootstrap()
  // Register archived-data table row count providers for the 5 official built-in plugins
  const countTables = async (tables: readonly string[]): Promise<Record<string, number>> => {
    const out: Record<string, number> = {}
    for (const tbl of tables) {
      const r = await db.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl}`).catch(() => ({ rows: [{ c: '0' }] }))
      out[tbl] = Number(r.rows[0]?.c ?? 0)
    }
    return out
  }
  hub.pluginRegistry.registerBuiltinTableStatsProvider('anywhere.reports', () =>
    countTables(['periodic_report_runs', 'report_worker_sessions', 'daily_digest_settings']))
  hub.pluginRegistry.registerBuiltinTableStatsProvider('anywhere.sources', () =>
    countTables(['information_sources', 'source_events', 'source_windows', 'candidates']))
  hub.pluginRegistry.registerBuiltinTableStatsProvider('anywhere.inbox', () =>
    countTables(['proposals', 'acceptances', 'acceptance_tickets']))
  hub.pluginRegistry.registerBuiltinTableStatsProvider('anywhere.daily', () =>
    countTables(['daily_todos', 'daily_events', 'reminders', 'calendar_sync_accounts']))
  hub.pluginRegistry.registerBuiltinTableStatsProvider('anywhere.docs', () =>
    countTables(['documents', 'changesets', 'document_revisions', 'document_assets']))
  // Start projects, botOrg, and botRegistry AFTER plugins.bootstrap() so persisted `anywhere.docs` disabled state
  // is already active and no Vault config.md / bots/org.md backfill runs when Docs is disabled.
  await projects.start()
  await botOrg.start()
  await botRegistry.start()
  // Startup self-heal: reconcile historical superseded device references after plugins & registry are live.
  await hub.reconcileSupersededDevicesOnStartup().catch((err: unknown) => {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'startup superseded device reconciliation failed')
  })
  if (hub.plugins.isEnabled('anywhere.docs')) {
    if (vault) await vault.start()
    await memoryAtlas.start()
    docEmbedder.start()
  }
  await hub.outbox.drainMatchingConsumers().catch((err: unknown) => {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'startup kernel outbox drain failed')
  })
  await maint.runAll()
  maint.start()
  if (cfg.AA_PLUGIN_DEV_DIRS) {
    await loadDevPluginsFromDirs({
      rawDirs: cfg.AA_PLUGIN_DEV_DIRS,
      plugins: hub.plugins,
      sidecars: hub.sidecars,
      log,
    }).catch((err: unknown) => {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, 'failed to load dev plugins from AA_PLUGIN_DEV_DIRS')
    })
  }
  pluginScheduler.start()
  let runtimePublicUrl: string | undefined
  const setPublicUrl = (rawUrl: string | null): string | null => {
    if (rawUrl === null || rawUrl === '') {
      runtimePublicUrl = undefined
      return null
    }
    const normalized = normalizePairingPublicUrl(rawUrl)
    if (!normalized) {
      throw new Error('E_INVALID_PUBLIC_URL')
    }
    runtimePublicUrl = normalized
    return runtimePublicUrl
  }
  const getPublicUrl = (): string | null => runtimePublicUrl ?? null
  app = await buildServer({ hub, log, cfg, tokenize, docNow: opts.docNow, chiefNow: opts.chiefNow, chief, monitor, tasks: chief.tasks, embedder, projects, speech, getRuntimePublicUrl: () => runtimePublicUrl })
  coreStarted = true
  proactive.start()
  if (hub.plugins.isEnabled('anywhere.sources')) {
    monitor.start()
    await sources.start()
  }
  externalBots.start()
  if (hub.plugins.isEnabled('anywhere.daily')) {
    calendarSync.start()
  }
  analytics.start()
  if (opts.listen !== false) {
    try {
      await app.listen({ host: cfg.AA_HOST, port: cfg.AA_PORT })
    } catch (err) {
      hub.pluginRegistry.stop()
      throw err
    }
  }
  if (opts.startRevocationPoller === true || (opts.startRevocationPoller !== false && opts.listen !== false)) {
    hub.pluginRegistry.startRevocationPoller()
  }
  let stopped = false
  const withStopBudget = async (task: Promise<unknown> | undefined, ms: number): Promise<void> => {
    if (!task) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        task.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
  return {
    db, auth, store, hub, workLinks: hub.workLinks, outbox: hub.outbox, botHandoffs: hub.botHandoffs, botKvMemory: hub.botKvMemory, projectBotBindings: hub.projectBotBindings, workspaces: hub.workspaces, plugins: hub.plugins, pluginStorage: hub.pluginStorage, sidecars: hub.sidecars, pluginRegistry: hub.pluginRegistry, pluginScheduler, toolEpochs: hub.toolEpochs, pluginGateway: hub.pluginGateway, chief, watchers, monitor, reports, sources, calendarSync, analytics, mcp, mcpOAuth, mcpProbe, mcpRelay, mcpSync, projects, botOrg, botRegistry, botInjection, externalBots, builtinBotRules, speech, app, maint, setupTokenPrinted, ...(vault?{vault}:{}), memoryAtlas, memoryDistiller, docEmbedder, setPublicUrl, getPublicUrl,
    async stop() {
      if (stopped) return
      stopped = true
      speech.stop()
      pluginScheduler.stop()
      pluginEventDispatcher.stop()
      offDocCommitted()
      hub.pluginRegistry.stop()
      offMcpOnline()
      offPluginFanout()
      botOrg.stop()
      projects.stop()
      mcpSync.beginClose()
      hub.proactive?.stop()
      await withStopBudget(watchers.stop(), 2_000)
      monitor.stop()
      maint.stop()
      docEmbedder.stop()
      await withStopBudget(externalBots.stop(), 2_000)
      await withStopBudget(mcpRelay.close(), 2_000)
      await withStopBudget(calendarSync.stop(), 2_500)
      await withStopBudget(sources.stop(), 3_500)
      await withStopBudget(docEmbedder.flush(), 2_500)
      await withStopBudget(memoryAtlas.stop(), 2_000)
      await withStopBudget(vault?.stop(), 2_000)
      await withStopBudget(chief.stop(), 3_500)
      await withStopBudget(hub.plugins.stop(), 2_000)
      await withStopBudget(hub.shutdown(), 2_000)
      await withStopBudget(app.close(), 2_500)
      await withStopBudget(mcpSync.close(), 2_000)
      await withStopBudget(analytics.stop(), 3_500)
      await withStopBudget(db.close(), 2_500)
    },
  }
}
