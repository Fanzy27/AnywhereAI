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
  pluginApiVersion: '1.0',
  displayName: { zh: '统一收件箱与验收台', en: 'Unified Inbox & Acceptance Triage' },
  description: {
    zh: '管理 Agent 派活提案、交付验收卡、阻塞汇报卡与批量分诊台；停用或卸载不影响核心实时审批、人工停机与顶栏「待你处理」抽屉。',
    en: 'Manages proposals, delivery acceptance cards, blocker cards, and batch triage. Disabling or uninstalling leaves core approval prompts, ask_user, Human-Stop, and the topbar "Needs You" drawer 100% intact.',
  },
  author: { name: 'AnywhereAI' },
  license: 'Apache-2.0',
  icon: 'inbox',
  distribution: {
    builtin: true,
    recommended: true,
    category: 'productivity',
  },
  presentation: {
    tagline: {
      zh: '集中验收 AI 交付成果与任务提案，重要操作由你拍板',
      en: 'Review AI deliverables, blockers, and task proposals calmly in one inbox',
    },
    overview: {
      zh: '当你把复杂工作交给多个 AI 助手后台推进时，所有交付验收卡、阻塞求助与派活提案都会有序汇集在收件箱里，一屏完成通过、打回修改或补充意见。',
      en: 'Whenever AI assistants work asynchronously in the background, their deliverables, questions, and dispatch proposals land in one clean triage queue where you approve, request rework, or reply.',
    },
    accentColor: '#ea580c',
    highlights: [
      {
        title: { zh: '两段式安全验收', en: 'Two-Step Safe Review' },
        description: { zh: '提案先审后做、成果先验后落盘，重要动作绝不越权', en: 'Review proposals before execution and verify deliverables before closing' },
      },
      {
        title: { zh: '一键打回返工', en: 'One-Tap Rework Feedback' },
        description: { zh: '写一句修改意见直接回流给对应 Bot 继续完善', en: 'Send concise feedback straight back to the owning assistant to iterate' },
      },
      {
        title: { zh: '与核心紧急确认解耦', en: 'Core Urgent Prompts Stay Safe' },
        description: { zh: '即使停用收件箱，顶栏「待你处理」实时确认依然保留', en: 'Disabling Inbox never interrupts urgent live approvals in the top bar' },
      },
    ],
    preview: {
      title: { zh: '收件箱 · 待你处理', en: 'Inbox · Needs Review' },
      lines: [
        { zh: '[验收] 新版本体验环境验收清单 · 通过 / 返工', en: '[Review] Release preview readiness checklist · Approve / Rework' },
        { zh: '[提案] 为核心模块补充单测并起草 PR · 低风险', en: '[Proposal] Add unit tests and draft PR · Low risk' },
      ],
    },
  },
  dependencies: {
    recommended: ['anywhere.docs', 'anywhere.daily'],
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
  migration: {
    schemaVersion: 1,
    export: 'inbox.export',
    import: 'inbox.import',
    fullResyncMethod: 'inbox.fullResync',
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
    migrationHandlers: {
      async export({ includeSensitive }) {
        const proposalRows = (await db.query<Record<string, unknown>>(
          `SELECT id, title, goal, done_when, target, message, side_effects, budget, risk,
                  content_hash, status, task_id, result_summary, rejection_reason, evidence,
                  acceptance_mode, decision_note, created_at, updated_at
             FROM proposals
            ORDER BY created_at ASC, id ASC`,
        )).rows
        const acceptanceRows = (await db.query<Record<string, unknown>>(
          includeSensitive
            ? `SELECT id, proposal_id, task_id, status, summary, diff, evidence, decided_by, decided_at, reason,
                      title, context, criteria, project_id, session_id, docs, owner_agent_id, owner_session_id,
                      owner_name, replies, idempotency_key, updated_at, card_kind, blocker_kind, action_needed,
                      usage_hint, input_options, allow_custom_input, sensitive_input, linked_todos, completed_todos,
                      files, links, images, decision_note, turn_state, no_deliverables_reason, created_at
                 FROM acceptances ORDER BY created_at ASC, id ASC`
            : `SELECT a.id, a.proposal_id, a.task_id, a.status, a.summary, a.diff, a.evidence, a.decided_by, a.decided_at, a.reason,
                      a.title, a.context, a.criteria, a.project_id, a.session_id, a.docs, a.owner_agent_id, a.owner_session_id,
                      a.owner_name, a.replies, a.idempotency_key, a.updated_at, a.card_kind, a.blocker_kind, a.action_needed,
                      a.usage_hint, a.input_options, a.allow_custom_input, a.sensitive_input, a.linked_todos, a.completed_todos,
                      a.files, a.links, a.images, a.decision_note, a.turn_state, a.no_deliverables_reason, a.created_at
                 FROM acceptances a
                WHERE a.sensitive_input = false
                  AND NOT EXISTS (
                    SELECT 1 FROM sessions s
                     WHERE (s.id = a.session_id OR s.id = a.owner_session_id)
                       AND s.privacy = 'sensitive'
                  )
                ORDER BY a.created_at ASC, a.id ASC`,
        )).rows
        const accIds = acceptanceRows.map((r) => String(r['id']))
        const ticketRows = accIds.length > 0
          ? (await db.query<Record<string, unknown>>(
              `SELECT acceptance_id, ticket_id, is_pending, created_at
                 FROM acceptance_tickets
                WHERE acceptance_id = ANY($1::text[])
                ORDER BY created_at ASC, acceptance_id ASC, ticket_id ASC`,
              [accIds],
            )).rows
          : []
        return {
          payload: {
            proposals: proposalRows,
            acceptances: acceptanceRows,
            acceptanceTickets: ticketRows,
          },
          counts: {
            proposals: proposalRows.length,
            acceptances: acceptanceRows.length,
            acceptanceTickets: ticketRows.length,
          },
        }
      },
      async import({ mode, allowSensitive, dryRun, payload, tx }) {
        const safeBigInt = (v: unknown, fallback: number): number => {
          const n = Number(v)
          return Number.isFinite(n) && Number.isSafeInteger(Math.trunc(n)) && Math.trunc(n) >= 0 ? Math.trunc(n) : fallback
        }
        const noNul = (v: unknown): string => {
          if (typeof v !== 'string') return ''
          if (v.includes('\u0000')) throw new ProtocolError('E_VALIDATION', 'inbox migration field contains NUL byte')
          return v
        }
        const VALID_RISK = new Set(['low', 'medium', 'high'])
        const VALID_PROP_STATUS = new Set(['draft', 'pending', 'approved', 'dispatched', 'running', 'awaiting_acceptance', 'done', 'failed', 'rejected', 'deferred'])
        const VALID_ACC_MODE = new Set(['user', 'auto'])
        const VALID_ACC_STATUS = new Set(['pending', 'accepted', 'rejected'])
        const VALID_TURN_STATE = new Set(['drafting', 'needs_user', 'waiting_agent', 'reworking', 'stale_no_reply'])
        const VALID_BLOCKER_KIND = new Set(['credential', 'permission', 'decision', 'input'])

        const rawProposals = Array.isArray(payload['proposals']) ? payload['proposals'] : []
        const rawAcceptances = Array.isArray(payload['acceptances']) ? payload['acceptances'] : []
        const rawTickets = Array.isArray(payload['acceptanceTickets']) ? payload['acceptanceTickets'] : []
        const now = Date.now()
        const imported = { proposals: 0, acceptances: 0, acceptanceTickets: 0 }
        const skipped = { proposals: 0, acceptances: 0, acceptanceTickets: 0 }

        const validProposals: Array<Record<string, unknown>> = []
        for (const item of rawProposals) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) { skipped.proposals++; continue }
          const r = item as Record<string, unknown>
          const id = noNul(r['id']).trim()
          const title = noNul(r['title']).trim()
          if (!id || !title) { skipped.proposals++; continue }
          noNul(r['goal']); noNul(r['message'])
          validProposals.push({ ...r, id, title })
        }

        const validAcceptances: Array<Record<string, unknown>> = []
        for (const item of rawAcceptances) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) { skipped.acceptances++; continue }
          const r = item as Record<string, unknown>
          const id = noNul(r['id']).trim()
          const sensitiveInput = Boolean(r['sensitive_input'])
          if (!id || (sensitiveInput && !allowSensitive)) { skipped.acceptances++; continue }
          noNul(r['summary']); noNul(r['title']); noNul(r['context'])
          validAcceptances.push({ ...r, id, sensitive_input: sensitiveInput })
        }

        const validTickets: Array<{ acceptance_id: string; ticket_id: string; is_pending: boolean; created_at: number }> = []
        for (const item of rawTickets) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) { skipped.acceptanceTickets++; continue }
          const r = item as Record<string, unknown>
          const acceptanceId = noNul(r['acceptance_id']).trim()
          const ticketId = noNul(r['ticket_id'] ?? r['task_id']).trim()
          if (!acceptanceId || !ticketId) { skipped.acceptanceTickets++; continue }
          validTickets.push({
            acceptance_id: acceptanceId,
            ticket_id: ticketId,
            is_pending: r['is_pending'] !== false,
            created_at: safeBigInt(r['created_at'], now),
          })
        }

        if (dryRun) {
          return {
            imported: { proposals: validProposals.length, acceptances: validAcceptances.length, acceptanceTickets: validTickets.length },
            skipped,
          }
        }

        if (mode === 'replace') {
          await tx.query(`DELETE FROM acceptance_tickets`)
          await tx.query(`DELETE FROM acceptances`)
          await tx.query(`DELETE FROM proposals`)
        }

        for (const r of validProposals) {
          const risk = typeof r['risk'] === 'string' && VALID_RISK.has(r['risk']) ? r['risk'] : 'medium'
          const status = typeof r['status'] === 'string' && VALID_PROP_STATUS.has(r['status']) ? r['status'] : 'pending'
          const accMode = typeof r['acceptance_mode'] === 'string' && VALID_ACC_MODE.has(r['acceptance_mode']) ? r['acceptance_mode'] : 'user'
          const createdAt = safeBigInt(r['created_at'], now)
          const updatedAt = safeBigInt(r['updated_at'], now)
          const contentHash = typeof r['content_hash'] === 'string' && r['content_hash'] ? noNul(r['content_hash']) : `mig_${String(r['id'])}`
          await tx.query(
            `INSERT INTO proposals (
               id, candidate_id, title, goal, done_when, target, message, side_effects, budget, risk,
               content_hash, status, task_id, result_summary, rejection_reason, evidence,
               acceptance_mode, decision_note, created_at, updated_at
             ) VALUES ($1,NULL,$2,$3,$4::jsonb,$5::jsonb,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$19)
             ON CONFLICT (id) DO UPDATE SET
               title = EXCLUDED.title,
               goal = EXCLUDED.goal,
               done_when = EXCLUDED.done_when,
               target = EXCLUDED.target,
               message = EXCLUDED.message,
               side_effects = EXCLUDED.side_effects,
               risk = EXCLUDED.risk,
               status = EXCLUDED.status,
               result_summary = EXCLUDED.result_summary,
               rejection_reason = EXCLUDED.rejection_reason,
               decision_note = EXCLUDED.decision_note,
               updated_at = EXCLUDED.updated_at`,
            [
              r['id'],
              r['title'],
              typeof r['goal'] === 'string' ? r['goal'] : '',
              JSON.stringify(Array.isArray(r['done_when']) ? r['done_when'] : []),
              JSON.stringify(r['target'] && typeof r['target'] === 'object' ? r['target'] : {}),
              typeof r['message'] === 'string' ? r['message'] : '',
              JSON.stringify(Array.isArray(r['side_effects']) ? r['side_effects'] : []),
              r['budget'] != null ? JSON.stringify(r['budget']) : null,
              risk,
              contentHash,
              status,
              typeof r['task_id'] === 'string' ? noNul(r['task_id']) : null,
              typeof r['result_summary'] === 'string' ? noNul(r['result_summary']) : null,
              typeof r['rejection_reason'] === 'string' ? noNul(r['rejection_reason']) : null,
              r['evidence'] != null ? JSON.stringify(r['evidence']) : null,
              accMode,
              typeof r['decision_note'] === 'string' ? noNul(r['decision_note']) : null,
              createdAt,
              updatedAt,
            ],
          )
          imported.proposals++
        }

        const existingProposalIds = new Set(
          (await tx.query<{ id: string }>(`SELECT id FROM proposals`)).rows.map((row) => row.id),
        )
        const existingProjectIds = new Set(
          (await tx.query<{ id: string }>(`SELECT id FROM projects`)).rows.map((row) => row.id),
        )

        for (const r of validAcceptances) {
          const status = typeof r['status'] === 'string' && VALID_ACC_STATUS.has(r['status']) ? r['status'] : 'pending'
          const turnState = typeof r['turn_state'] === 'string' && VALID_TURN_STATE.has(r['turn_state']) ? r['turn_state'] : 'needs_user'
          const proposalId = typeof r['proposal_id'] === 'string' && existingProposalIds.has(r['proposal_id']) ? r['proposal_id'] : null
          const projectId = typeof r['project_id'] === 'string' && existingProjectIds.has(r['project_id']) ? r['project_id'] : null
          const createdAt = safeBigInt(r['created_at'], now)
          const updatedAt = r['updated_at'] != null ? safeBigInt(r['updated_at'], now) : now
          const decidedAt = r['decided_at'] != null ? safeBigInt(r['decided_at'], now) : null
          const blockerKind = typeof r['blocker_kind'] === 'string' && VALID_BLOCKER_KIND.has(r['blocker_kind']) ? r['blocker_kind'] : null
          const idempotencyKey = typeof r['idempotency_key'] === 'string' && r['idempotency_key'].trim() ? noNul(r['idempotency_key']).trim() : null

          // Reconcile secondary UNIQUE constraints (`acceptances_idempotency_uniq` & `acceptances_pending(proposal_id)`).
          let targetId = String(r['id'])
          if (idempotencyKey) {
            const clash = (await tx.query<{ id: string }>(
              `SELECT id FROM acceptances WHERE idempotency_key = $1 LIMIT 1`,
              [idempotencyKey],
            )).rows[0]
            if (clash && clash.id !== targetId) targetId = clash.id
          }
          if (status === 'pending' && proposalId) {
            const pendClash = (await tx.query<{ id: string }>(
              `SELECT id FROM acceptances WHERE proposal_id = $1 AND status = 'pending' LIMIT 1`,
              [proposalId],
            )).rows[0]
            if (pendClash && pendClash.id !== targetId) targetId = pendClash.id
          }

          await tx.query(
            `INSERT INTO acceptances (
               id, proposal_id, task_id, status, summary, diff, evidence, decided_by, decided_at, reason,
               title, context, criteria, project_id, session_id, docs, owner_agent_id, owner_session_id,
               owner_name, replies, idempotency_key, updated_at, card_kind, blocker_kind, action_needed,
               usage_hint, input_options, allow_custom_input, sensitive_input, linked_todos, completed_todos,
               files, links, images, decision_note, turn_state, no_deliverables_reason, created_at
             ) VALUES (
               $1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,
               $11,$12,$13::jsonb,$14,$15,$16::jsonb,$17,$18,
               $19,$20::jsonb,$21,$22,$23,$24,$25,
               $26,$27::jsonb,$28,$29,$30::jsonb,$31::jsonb,
               $32::jsonb,$33::jsonb,$34::jsonb,$35,$36,$37,$38
             )
             ON CONFLICT (id) DO UPDATE SET
               status = EXCLUDED.status,
               summary = EXCLUDED.summary,
               diff = EXCLUDED.diff,
               evidence = EXCLUDED.evidence,
               title = EXCLUDED.title,
               context = EXCLUDED.context,
               criteria = EXCLUDED.criteria,
               docs = EXCLUDED.docs,
               replies = EXCLUDED.replies,
               card_kind = EXCLUDED.card_kind,
               blocker_kind = EXCLUDED.blocker_kind,
               action_needed = EXCLUDED.action_needed,
               usage_hint = EXCLUDED.usage_hint,
               input_options = EXCLUDED.input_options,
               allow_custom_input = EXCLUDED.allow_custom_input,
               sensitive_input = EXCLUDED.sensitive_input,
               linked_todos = EXCLUDED.linked_todos,
               completed_todos = EXCLUDED.completed_todos,
               files = EXCLUDED.files,
               links = EXCLUDED.links,
               images = EXCLUDED.images,
               decided_by = EXCLUDED.decided_by,
               decided_at = EXCLUDED.decided_at,
               reason = EXCLUDED.reason,
               decision_note = EXCLUDED.decision_note,
               turn_state = EXCLUDED.turn_state,
               no_deliverables_reason = EXCLUDED.no_deliverables_reason,
               updated_at = EXCLUDED.updated_at`,
            [
              targetId,
              proposalId,
              typeof r['task_id'] === 'string' ? noNul(r['task_id']) : null,
              status,
              typeof r['summary'] === 'string' ? r['summary'] : null,
              r['diff'] != null ? JSON.stringify(r['diff']) : null,
              r['evidence'] != null ? JSON.stringify(r['evidence']) : null,
              typeof r['decided_by'] === 'string' ? noNul(r['decided_by']) : null,
              decidedAt,
              typeof r['reason'] === 'string' ? noNul(r['reason']) : null,
              typeof r['title'] === 'string' ? r['title'] : null,
              typeof r['context'] === 'string' ? r['context'] : null,
              JSON.stringify(Array.isArray(r['criteria']) ? r['criteria'] : []),
              projectId,
              typeof r['session_id'] === 'string' ? noNul(r['session_id']) : null,
              JSON.stringify(Array.isArray(r['docs']) ? r['docs'] : []),
              typeof r['owner_agent_id'] === 'string' ? noNul(r['owner_agent_id']) : null,
              typeof r['owner_session_id'] === 'string' ? noNul(r['owner_session_id']) : null,
              typeof r['owner_name'] === 'string' ? noNul(r['owner_name']) : null,
              JSON.stringify(Array.isArray(r['replies']) ? r['replies'] : []),
              idempotencyKey,
              updatedAt,
              r['card_kind'] === 'blocker' ? 'blocker' : 'acceptance',
              blockerKind,
              typeof r['action_needed'] === 'string' ? noNul(r['action_needed']) : null,
              typeof r['usage_hint'] === 'string' ? noNul(r['usage_hint']) : null,
              JSON.stringify(Array.isArray(r['input_options']) ? r['input_options'] : []),
              r['allow_custom_input'] !== false,
              Boolean(r['sensitive_input']),
              JSON.stringify(Array.isArray(r['linked_todos']) ? r['linked_todos'] : []),
              JSON.stringify(Array.isArray(r['completed_todos']) ? r['completed_todos'] : []),
              JSON.stringify(Array.isArray(r['files']) ? r['files'] : []),
              JSON.stringify(Array.isArray(r['links']) ? r['links'] : []),
              JSON.stringify(Array.isArray(r['images']) ? r['images'] : []),
              typeof r['decision_note'] === 'string' ? noNul(r['decision_note']) : null,
              turnState,
              typeof r['no_deliverables_reason'] === 'string' ? noNul(r['no_deliverables_reason']) : null,
              createdAt,
            ],
          )
          imported.acceptances++
        }

        if (validTickets.length > 0) {
          const existingAccIds = new Set(
            (await tx.query<{ id: string }>(`SELECT id FROM acceptances`)).rows.map((row) => row.id),
          )
          const existingTaskIds = new Set(
            (await tx.query<{ id: string }>(`SELECT id FROM tasks`)).rows.map((row) => row.id),
          )
          for (const tk of validTickets) {
            if (!existingAccIds.has(tk.acceptance_id) || !existingTaskIds.has(tk.ticket_id)) {
              skipped.acceptanceTickets++
              continue
            }
            await tx.query(
              `INSERT INTO acceptance_tickets (acceptance_id, ticket_id, is_pending, created_at)
               VALUES ($1, $2, $3, $4)
               ON CONFLICT (acceptance_id, ticket_id) DO UPDATE SET is_pending = EXCLUDED.is_pending`,
              [tk.acceptance_id, tk.ticket_id, tk.is_pending, tk.created_at],
            )
            imported.acceptanceTickets++
          }
        }

        return { imported, skipped }
      },
      async fullResync() {
        await hub.outbox.drainMatchingConsumers('dispatch.created').catch(() => undefined)
        const [propCount, accCount] = await Promise.all([
          db.query<{ c: string }>(`SELECT count(*)::text AS c FROM proposals`),
          db.query<{ c: string }>(`SELECT count(*)::text AS c FROM acceptances`),
        ])
        return {
          ok: true as const,
          resynced: {
            proposals: Number(propCount.rows[0]?.c ?? 0),
            acceptances: Number(accCount.rows[0]?.c ?? 0),
          },
        }
      },
    },
  }
}
