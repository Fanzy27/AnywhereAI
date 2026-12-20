/**
 * Official Tier 0 Built-in Uninstallable Plugin #3: `anywhere.inbox` (Unified Inbox, Proposals & Acceptance Cards).
 *
 * Strictly layered cleanly ABOVE Core Microkernel HITL (`design-final.md` §2.2, §6.3, ADR-2):
 *  - Microkernel permanently keeps: `app_request` + `GET /api/v1/inbox` + `POST /api/v1/sessions/:id/answers`,
 *    `session_action_confirmations`, `human_lease_wait_queue`, Human-Stop, Kernel `ask_user`,
 *    `GET /api/v1/hitl/pending`, and the permanent TopBar "Needs You (N)" drawer.
 *  - `anywhere.inbox` encapsulates business triage cards, proposals, and delivery/blocker acceptances:
 *      - Tables owned: `proposals`, `acceptances`, `acceptance_tickets`
 *      - Official MCP tools retained under original wire names on `anywhere` endpoint:
 *          `review_request`, `inbox_request`, `proposal_create`
 *      - Prompt slot `delivery_rule` (`{{delivery_rule}}`), falling back to neutral direct-reply guidance when disabled
 *      - Outbox consumer `'inbox.proposals'` (`dispatch.created` -> `markCardReworkingForDispatch`)
 *      - Routes gated via auth-first `routeGate` (`/api/v1/proposals*`, `/api/v1/acceptances*`), plus graceful
 *        empty-set + `feature_disabled: true` degradation on legacy `/api/v1/extraction/inbox` & `/api/v1/inbox/completed`
 *      - Transactional `purge(tx)` deletes `acceptance_tickets`, `acceptances`, `proposals` in FK-safe order
 *        without ever impacting Kernel HITL primitives.
 */
import { AcceptanceDecision, ProtocolError } from '@anywhereai/protocol'
import type { Db, Tx } from '../../db/pool.ts'
import type { Hub } from '../../hub/hub.ts'
import type { Log } from '../../util/logger.ts'
import type { ChiefEvents } from '../../chief/events.ts'
import type { TaskService } from '../../chief/tasks.ts'
import type { Tokenizer } from '../../docs/tokenize.ts'
import type { DocEventSink } from '../../docs/types.ts'
import {
  type BuiltinPluginRegistration,
  type PluginManifest,
  type WidgetSummaryCard,
} from '../../kernel/plugins/types.ts'
import {
  createAcceptance,
  createProposal,
  decideAcceptance,
  listAcceptances,
  listCompletedAcceptances,
  listCompletedProposals,
  listProposals,
  registerProposalsOutboxConsumer,
} from '../../proposals/service.ts'

export const ANYWHERE_INBOX_PLUGIN_ID = 'anywhere.inbox'

export const ANYWHERE_INBOX_OFFICIAL_TOOLS = [
  'review_request',
  'inbox_request',
  'proposal_create',
] as const

export const ANYWHERE_INBOX_MANIFEST: PluginManifest = {
  id: ANYWHERE_INBOX_PLUGIN_ID,
  slug: 'inbox',
  version: '0.2.0',
  pluginApiVersion: '0.3-rc',
  displayName: { zh: '统一收件箱与验收台', en: 'Unified Inbox & Acceptance Triage' },
  description: {
    zh: '管理 Agent 派活提案、交付验收卡、阻塞汇报卡与批量分诊台；停用或卸载不影响内核 HITL 审批、人工停机与顶栏「待你处理」抽屉。',
    en: 'Manages proposals, delivery acceptance cards, blocker cards, and batch triage. Disabling or uninstalling leaves Kernel HITL approvals, ask_user, Human-Stop, and the topbar "Needs You" drawer 100% intact.',
  },
  author: { name: 'AnywhereAI' },
  license: 'Apache-2.0',
  icon: 'inbox',
  distribution: {
    builtin: true,
    recommended: true,
    category: 'productivity',
  },
  engines: {
    anywhereai: '>=0.2.0-0',
    protocolFeatures: ['plugins.v1', 'bot.templates.v1'],
  },
  runtime: {
    core: { kind: 'builtin-inproc' },
    web: { tier: 'builtin-chunk' },
  },
  permissions: [
    'session:read',
    'ai:inject:bots',
    'scheduler:jobs',
    'notifications:send',
    'routes:http',
  ],
  capabilities: {
    provides: [
      {
        id: 'inbox.triage',
        version: '1.0.0',
        methods: ['listPending', 'listCompleted'],
      },
      {
        id: 'inbox.cards',
        version: '1.0.0',
        methods: ['createAcceptance', 'decideAcceptance', 'createProposal'],
      },
    ],
    optional: [
      { capability: 'docs.vault', versionRange: '^1.0.0' },
      { capability: 'daily.todos', versionRange: '^1.0.0' },
    ],
  },
  contributes: {
    ui: {
      navItems: [
        {
          id: 'inbox',
          label: { zh: '收件箱', en: 'Inbox' },
          icon: 'inbox',
          route: 'inbox',
          officialRouteAlias: 'inbox',
          placement: 'primary',
          order: 20,
        },
      ],
      homeWidgets: [
        {
          id: 'inbox',
          title: { zh: '收件箱', en: 'Inbox' },
          defaultEnabled: true,
          platforms: ['desktop', 'phone'],
          defaultSize: 'compact',
        },
      ],
      mobileWidgets: [
        {
          widgetId: 'inbox.pending',
          title: { zh: '待处理收件箱', en: 'Pending Inbox' },
          refreshIntervalMin: 10,
          summaryMethod: 'inbox.triage.listPending',
        },
      ],
    },
    tools: [
      {
        name: 'review_request',
        officialAlias: 'review_request',
        description: 'Submit a delivery acceptance card to the Inbox for human review.',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            summary: { type: 'string' },
            files: { type: 'array' },
          },
          required: ['summary'],
        },
        tier: 'act',
        taintPolicy: 'safe_scoped_sink',
        executor: { kind: 'core_handler', method: 'review_request' },
        recommendedTargets: { scopes: ['steward_bots'] },
      },
      {
        name: 'inbox_request',
        officialAlias: 'inbox_request',
        description: 'Raise an asynchronous blocker/clarification card in the Inbox.',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            summary: { type: 'string' },
            kind: { type: 'string' },
          },
          required: ['summary'],
        },
        tier: 'act',
        taintPolicy: 'safe_scoped_sink',
        executor: { kind: 'core_handler', method: 'inbox_request' },
        recommendedTargets: { scopes: ['steward_bots'] },
      },
      {
        name: 'proposal_create',
        officialAlias: 'proposal_create',
        description: 'Create a gated task proposal in the Inbox for human dispatch approval.',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            plan: { type: 'string' },
            device: { type: 'string' },
          },
          required: ['title'],
        },
        tier: 'act',
        taintPolicy: 'strict_confirm',
        executor: { kind: 'core_handler', method: 'proposal_create' },
        recommendedTargets: { scopes: ['steward_bots'] },
      },
    ],
    prompts: [
      {
        id: 'inbox-delivery-rule',
        channel: 'static_system',
        slot: 'delivery_rule',
        priority: 40,
        semanticTags: ['inbox', 'acceptance', 'delivery'],
        tokenBudget: { maxTokens: 220, overflow: 'truncate' },
        recommendedTargets: {
          scopes: ['steward_bots', 'plugin_bots'],
        },
        template: {
          zh: '收件箱验收插件已启用：交付成果验收调用 {{tool:review_request}}，遇到阻塞需异步澄清调用 {{tool:inbox_request}}，高风险派活提案调用 {{tool:proposal_create}}。',
          en: 'Inbox plugin active: submit completed deliverables via {{tool:review_request}}, raise async blockers via {{tool:inbox_request}}, and propose gated dispatches via {{tool:proposal_create}}.',
        },
      },
    ],
    scheduledJobs: [
      { id: 'inbox_sweep_proposals', intervalMs: 30_000, method: 'inbox.sweep' },
    ],
  },
}

export function createAnywhereInboxPlugin(deps: {
  db: Db
  hub: Hub
  tasks: TaskService
  log?: Log | undefined
  events?: ChiefEvents | undefined
  tokenize?: Tokenizer | undefined
  emit?: DocEventSink | undefined
  now?: (() => number) | undefined
}): BuiltinPluginRegistration {
  const { db, hub, tasks, log, events, tokenize, emit } = deps
  let detachOutbox: (() => void) | undefined

  const attachOutbox = (): void => {
    if (detachOutbox) return
    detachOutbox = registerProposalsOutboxConsumer(hub.outbox, db)
  }

  const detachOutboxIfAttached = (): void => {
    if (!detachOutbox) return
    try { detachOutbox() } finally { detachOutbox = undefined }
  }

  return {
    trustTier: 'official',
    manifest: ANYWHERE_INBOX_MANIFEST,
    capabilityHandlers: {
      'inbox.triage': {
        async listPending(payload) {
          const p = (payload && typeof payload === 'object' ? payload : {}) as { limit?: number }
          const limit = typeof p.limit === 'number' && p.limit > 0 ? Math.min(100, p.limit) : 50
          const [proposals, acceptances] = await Promise.all([
            listProposals(db, { status: 'pending', limit }),
            listAcceptances(db, { status: 'pending', includeDrafting: false, limit }),
          ])
          return { proposals, acceptances }
        },
        async listCompleted(payload) {
          const p = (payload && typeof payload === 'object' ? payload : {}) as { limit?: number }
          const limit = typeof p.limit === 'number' && p.limit > 0 ? Math.min(100, p.limit) : 50
          const [proposals, acceptances] = await Promise.all([
            listCompletedProposals(db, limit),
            listCompletedAcceptances(db, limit),
          ])
          return { proposals, acceptances }
        },
      },
      'inbox.cards': {
        async createAcceptance(payload, ctx) {
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new ProtocolError('E_VALIDATION', 'createAcceptance payload must be an object')
          }
          const rec = payload as Record<string, unknown>
          if (typeof rec['summary'] !== 'string' || !rec['summary'].trim()) {
            throw new ProtocolError('E_VALIDATION', 'createAcceptance requires a non-empty summary')
          }
          if (ctx.sessionPrivacy === 'sensitive' && ctx.callerActor !== 'kernel') {
            throw new ProtocolError('E_FORBIDDEN', 'cannot create inbox acceptance card from sensitive session')
          }
          return createAcceptance(
            db,
            payload as Parameters<typeof createAcceptance>[1],
          )
        },
        async decideAcceptance(payload, ctx) {
          if (ctx.callerActor !== 'kernel' || typeof ctx.humanDecisionId !== 'string' || !ctx.humanDecisionId.trim()) {
            throw new ProtocolError(
              'E_FORBIDDEN',
              'inbox.cards.decideAcceptance requires kernel-verified humanDecisionId',
              { callerActor: ctx.callerActor },
            )
          }
          const p = (payload && typeof payload === 'object' ? payload : {}) as { id?: string; body?: unknown }
          if (typeof p.id !== 'string' || !p.id.trim()) {
            throw new ProtocolError('E_VALIDATION', 'acceptance id is required')
          }
          const parsedBody = AcceptanceDecision.safeParse(p.body ?? {})
          if (!parsedBody.success) {
            throw new ProtocolError('E_VALIDATION', 'invalid acceptance decision body')
          }
          return decideAcceptance(
            {
              db,
              hub,
              tasks,
              ...(log ? { log } : {}),
              ...(events ? { events } : {}),
              ...(tokenize ? { tokenize } : {}),
              ...(emit ? { emit } : {}),
            },
            p.id.trim(),
            parsedBody.data,
          )
        },
        async createProposal(payload, ctx) {
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new ProtocolError('E_VALIDATION', 'createProposal payload must be an object')
          }
          const rec = payload as Record<string, unknown>
          if (typeof rec['title'] !== 'string' || !rec['title'].trim()) {
            throw new ProtocolError('E_VALIDATION', 'createProposal requires a non-empty title')
          }
          if (ctx.sessionPrivacy === 'sensitive' && ctx.callerActor !== 'kernel') {
            throw new ProtocolError('E_FORBIDDEN', 'cannot create inbox proposal from sensitive session')
          }
          return createProposal(
            db,
            payload as Parameters<typeof createProposal>[1],
          )
        },
      },
    },
    widgetProviders: [
      {
        widgetId: 'inbox.pending',
        pluginId: ANYWHERE_INBOX_PLUGIN_ID,
        title: { zh: '收件箱待处理', en: 'Inbox Pending' },
        async fetchCards({ limit }): Promise<WidgetSummaryCard[]> {
          const [acceptances, proposals] = await Promise.all([
            listAcceptances(db, { status: 'pending', includeDrafting: false, limit: Math.min(limit, 25) }),
            listProposals(db, { status: 'pending', limit: Math.min(limit, 25) }),
          ])
          const cards: WidgetSummaryCard[] = [
            ...acceptances.map((a): WidgetSummaryCard => ({
              id: `acceptance:${a.id}`,
              title: a.title || (a.summary ?? '').slice(0, 80) || a.id,
              subtitle: a.cardKind === 'blocker' ? 'blocker' : 'acceptance',
              badge: {
                text: a.cardKind === 'blocker' ? 'blocker' : 'review',
                tone: a.cardKind === 'blocker' ? 'alert' : 'warn',
              },
              timestamp: a.updatedAt ?? a.createdAt,
              sensitivity: a.sensitiveInput ? 'private' : 'public',
              deepLink: `#/inbox/${encodeURIComponent(a.id)}`,
            })),
            ...proposals.map((p): WidgetSummaryCard => ({
              id: `proposal:${p.id}`,
              title: p.title || p.id,
              subtitle: 'proposal',
              badge: { text: 'proposal', tone: 'info' },
              timestamp: p.updatedAt ?? p.createdAt,
              sensitivity: 'public',
              deepLink: `#/inbox/${encodeURIComponent(p.id)}`,
            })),
          ]
          cards.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))
          return cards.slice(0, limit)
        },
      },
    ],
    async onDisable(q) {
      if (q) {
        await q.query(
          `UPDATE plugin_event_cursors SET status = 'paused', updated_at = $1 WHERE consumer_id = 'inbox.proposals' AND status = 'active'`,
          [Date.now()],
        )
      }
    },
    async onAfterEnable() {
      attachOutbox()
      try {
        const cur = await hub.outbox.getCursor('inbox.proposals')
        if (cur?.status === 'expired') {
          await hub.outbox.resetExpiredCursor('inbox.proposals')
        } else if (cur?.status === 'paused') {
          await hub.outbox.setCursorStatus('inbox.proposals', 'active')
        }
        await hub.outbox.drainMatchingConsumers('dispatch.created')
      } catch {
        // best-effort cursor resume on startup/enable
      }
    },
    onAfterDisable() {
      detachOutboxIfAttached()
    },
    async purge(tx: Tx) {
      // FK-safe deletion order; never swallow SQL errors inside Postgres tx (prevents 25P02).
      await tx.query(`DELETE FROM acceptance_tickets`)
      await tx.query(`DELETE FROM acceptances`)
      await tx.query(`DELETE FROM proposals`)
      await tx.query(`DELETE FROM plugin_event_cursors WHERE consumer_id = 'inbox.proposals'`)
    },
  }
}
