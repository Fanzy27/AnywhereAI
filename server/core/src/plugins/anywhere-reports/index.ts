/**
 * Official Tier 0 Built-in Uninstallable Plugin: `anywhere.reports` (Periodic Reports & Daily Digest Bot).
 *
 * Encapsulates:
 *  - `reports/{runner,prompts}.ts`, `digest/daily.ts` (daily digest orchestration), `digest/weekly.ts`
 *  - Official MCP tool `report_deliver` (retained under original wire name on `anywhere` endpoint)
 *  - Built-in Bot template `anywhere.reports:reporter` (kernel-enforced `readonly_sandbox`, `headless: true`)
 *  - Settings section `Settings > DailyDigest` (`daily`) & `reports.latest` widget summary provider
 *  - Lifecycle hooks (`onEnable`, `onDisable`, transactional `purge(tx)`) so disabling or uninstalling
 *    `anywhere.reports` cleanly removes `report_deliver`, disables `reporter` Bot & schedules, gates all
 *    report/daily-digest/weekly-digest HTTP endpoints with `404 feature_disabled: true`, and keeps the
 *    rest of the platform + microkernel `KernelWorkerRunsDrawer` running with zero errors.
 */
import { BUILTIN_REPORTER_AGENT_ID, BUILTIN_REPORTER_BOT_NAME, ProtocolError } from '@anywhereai/protocol'
import type { Db, SqlRunner, Tx } from '../../db/pool.ts'
import type { Hub } from '../../hub/hub.ts'
import {
  type BuiltinPluginRegistration,
  type PluginManifest,
  type WidgetSummaryCard,
} from '../../kernel/plugins/types.ts'
import { buildWeeklyDigest } from '../../digest/weekly.ts'
import { REPORTER_BOT_TOOLS } from '../../reports/runner.ts'

export const ANYWHERE_REPORTS_PLUGIN_ID = 'anywhere.reports'
export const ANYWHERE_REPORTS_TEMPLATE_ID = 'anywhere.reports:reporter'

export const ANYWHERE_REPORTS_MANIFEST: PluginManifest = {
  id: ANYWHERE_REPORTS_PLUGIN_ID,
  slug: 'reports',
  version: '0.2.0',
  pluginApiVersion: '0.1-alpha',
  displayName: { zh: '周期简报与日报', en: 'Periodic Reports & Daily Digest' },
  description: {
    zh: '内置简报Bot（早报 / 日报 / 周复盘 / 月复盘）与本周 AI 沉淀回顾，可随时启用、停用或卸载。',
    en: 'Built-in Reporter Bot (morning brief, daily digest, weekly/monthly reviews) and weekly reflection summary. Can be disabled or uninstalled cleanly.',
  },
  author: { name: 'AnywhereAI' },
  license: 'Apache-2.0',
  icon: 'calendar-clock',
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
    'bot:register',
    'ai:inject:bots',
    'scheduler:jobs',
    'notifications:send',
    'routes:http',
  ],
  capabilities: {
    provides: [
      {
        id: 'reports.periodic',
        version: '1.0.0',
        methods: ['listRecent', 'listWorkers', 'getWeeklyDigest', 'retryHandoff'],
      },
    ],
    optional: [
      { capability: 'docs.vault', versionRange: '^1.0.0' },
      { capability: 'daily.todos', versionRange: '^1.0.0' },
      { capability: 'sources.feed', versionRange: '^1.0.0' },
      { capability: 'inbox.triage', versionRange: '^1.0.0' },
    ],
  },
  contributes: {
    ui: {
      settingsSections: [
        {
          id: 'daily',
          group: 'control',
          title: { zh: '周期简报与日报', en: 'Periodic Reports & Daily Digest' },
          icon: 'calendar-clock',
          mode: 'custom-view',
        },
      ],
      homeWidgets: [
        {
          id: 'weekly_digest',
          title: { zh: '本周 AI 回顾', en: 'Weekly AI Digest' },
          defaultEnabled: true,
          platforms: ['desktop', 'phone'],
          defaultSize: 'wide',
        },
      ],
      mobileWidgets: [
        {
          widgetId: 'reports.latest',
          title: { zh: '最新周期简报', en: 'Latest Reports' },
          refreshIntervalMin: 30,
          summaryMethod: 'reports.periodic.listRecent',
        },
      ],
    },
    botTemplates: [
      {
        key: 'reporter',
        defaultName: { zh: BUILTIN_REPORTER_BOT_NAME, en: 'Reporter Bot' },
        defaultRole: { zh: '定期简报与日报后台整理 Bot', en: 'Background periodic briefing and daily digest worker Bot' },
        cardinality: 'singleton',
        autoProvision: true,
        nativeToolPolicy: 'readonly_sandbox',
        headless: true,
        executionStance: 'vault_mcp_only',
        allowExternalMcpRelay: false,
        sessionMode: 'ephemeral_worker',
        defaultReportsTo: 'chief',
        baseSystemPrompt: {
          zh: '你是 AnywhereAI 定期简报与日报后台 Bot。整理周期进展与待办后，必须调用 {{tool:report_deliver}} 完成交付；严禁向用户提问或执行本机命令。',
          en: 'You are the AnywhereAI periodic briefing & daily digest worker Bot. After summarizing progress, call {{tool:report_deliver}} to deliver; never ask the user or run local shell commands.',
        },
        defaultToolGrants: {
          coreTools: ['chief_board', 'agent_list', 'session_list', 'session_outline', 'session_read', 'session_grep'],
          pluginTools: ['report_deliver'],
        },
        triggers: [
          { kind: 'manual' },
          { kind: 'schedule', defaultCron: '0 22 * * *', configurable: true },
        ],
      },
    ],
    tools: [
      {
        name: 'report_deliver',
        officialAlias: 'report_deliver',
        description: `Deliver a completed periodic report (morning_brief / evening_brief / daily_digest / weekly_review / monthly_review) from ${BUILTIN_REPORTER_BOT_NAME} to Chief. Idempotent by run_id.`,
        inputSchema: {
          type: 'object',
          properties: {
            run_id: { type: 'string' },
            headline: { type: 'string' },
            handoff_markdown: { type: 'string' },
          },
          required: ['run_id', 'headline', 'handoff_markdown'],
        },
        tier: 'act',
        taintPolicy: 'strict_confirm',
        idempotent: true,
        executor: { kind: 'core_handler', method: 'report_deliver' },
        recommendedTargets: {
          scopes: ['plugin_bots'],
          botTemplates: [ANYWHERE_REPORTS_TEMPLATE_ID],
        },
      },
    ],
    prompts: [
      {
        id: 'reporter-delivery-rule',
        channel: 'static_system',
        priority: 50,
        semanticTags: ['reports', 'periodic_digest'],
        tokenBudget: { maxTokens: 220, overflow: 'truncate' },
        recommendedTargets: {
          scopes: ['plugin_bots'],
          botTemplates: [ANYWHERE_REPORTS_TEMPLATE_ID],
        },
        template: {
          zh: '周期简报插件已启用：整理早报、每日日报、周复盘或月复盘并更新受控日记后，必须调用 {{tool:report_deliver}} 交付给总管。',
          en: 'Periodic reports plugin active: after compiling morning, daily, weekly, or monthly digests, call {{tool:report_deliver}} to deliver to Chief.',
        },
      },
    ],
    scheduledJobs: [
      { id: 'morning_brief', respectQuietHours: true, method: 'reports.dispatchMorning' },
      { id: 'daily_digest', respectQuietHours: true, method: 'reports.dispatchDaily' },
      { id: 'weekly_review', respectQuietHours: true, method: 'reports.dispatchWeekly' },
      { id: 'monthly_review', respectQuietHours: true, method: 'reports.dispatchMonthly' },
    ],
  },
}

export function createAnywhereReportsPlugin(deps: { db: Db; hub: Hub }): BuiltinPluginRegistration {
  const { db, hub } = deps

  const syncReporterBotTemplateMetadata = async (enabled: boolean, q: SqlRunner = db): Promise<void> => {
    const now = Date.now()
    // Ensure any existing reporter bot row carries kernel-enforced template metadata & disables cleanly when turned off.
    // Never swallow SQL errors when running inside a Postgres transaction (`q !== db`), which would trigger 25P02!
    const run = async (): Promise<void> => {
      await q.query(
        `UPDATE bots
            SET template_id = $1,
                native_tool_policy = 'readonly_sandbox',
                headless = TRUE,
                status = CASE
                  WHEN $2::boolean = FALSE AND status = 'active' THEN 'disabled'
                  WHEN $2::boolean = TRUE AND status = 'disabled' THEN 'active'
                  ELSE status
                END,
                updated_at = $3
          WHERE (kind = 'reporter' OR id = $4 OR template_id = $1)
            AND status <> 'deleted'`,
        [ANYWHERE_REPORTS_TEMPLATE_ID, enabled, now, BUILTIN_REPORTER_AGENT_ID],
      )
    }
    if (q === db) {
      await run().catch(() => undefined)
    } else {
      await run()
    }
  }

  return {
    trustTier: 'official',
    manifest: ANYWHERE_REPORTS_MANIFEST,
    capabilityHandlers: {
      'reports.periodic': {
        async listRecent(payload) {
          if (!hub.reports) return { reports: [] }
          const limit = typeof (payload as { limit?: unknown } | null)?.limit === 'number'
            ? (payload as { limit: number }).limit
            : 20
          return { reports: await hub.reports.listRecentReports(limit) }
        },
        async listWorkers(payload) {
          if (!hub.reports) return { workers: [] }
          const p = (payload && typeof payload === 'object' ? payload : {}) as {
            docPath?: string
            scopeKind?: 'daily' | 'weekly' | 'monthly'
            period?: string
            limit?: number
          }
          return { workers: await hub.reports.listWorkers(p) }
        },
        async getWeeklyDigest(payload) {
          const p = (payload && typeof payload === 'object' ? payload : {}) as {
            days?: number
            silentHours?: number
            timezone?: string
          }
          return buildWeeklyDigest(db, hub, p)
        },
        async retryHandoff(payload) {
          if (!hub.reports) {
            throw new ProtocolError('E_UNSUPPORTED_METHOD', 'periodic report runner is not configured')
          }
          const runId = (payload as { runId?: unknown } | null)?.runId
          if (typeof runId !== 'string' || !runId.trim()) {
            throw new ProtocolError('E_VALIDATION', 'runId is required')
          }
          return hub.reports.retryHandoff(runId.trim())
        },
      },
    },
    widgetProviders: [
      {
        widgetId: 'reports.latest',
        pluginId: ANYWHERE_REPORTS_PLUGIN_ID,
        title: { zh: '周期简报', en: 'Periodic Reports' },
        async fetchCards({ limit }): Promise<WidgetSummaryCard[]> {
          if (!hub.reports) return []
          const recent = await hub.reports.listRecentReports(Math.min(limit, 10))
          return recent.map((r): WidgetSummaryCard => ({
            id: `report:${r.id}`,
            title: r.headline?.trim() || `${r.reportKind} · ${r.periodKey}`,
            subtitle: `${r.reportKind} · ${r.periodKey}`,
            badge: {
              text: r.state === 'delivered' ? 'delivered' : r.state === 'failed' ? 'failed' : 'running',
              tone: r.state === 'delivered' ? 'info' : r.state === 'failed' ? 'alert' : 'warn',
            },
            timestamp: r.deliveredAt ?? r.startedAt,
            sensitivity: 'public',
            deepLink: r.targetDocPath ? `#/docs/${encodeURIComponent(r.targetDocPath)}` : '#/settings/daily',
          }))
        },
      },
    ],
    async onEnable(q) {
      await syncReporterBotTemplateMetadata(true, q ?? db)
    },
    async onDisable(q) {
      await syncReporterBotTemplateMetadata(false, q ?? db)
    },
    async purge(tx: Tx) {
      // Execute strictly in transaction without swallowing SQL errors (swallowing inside PG tx causes 25P02!).
      await tx.query(`DELETE FROM periodic_report_runs`)
      await tx.query(`DELETE FROM report_worker_sessions`)
      await tx.query(`DELETE FROM daily_digest_settings`)
      await tx.query(
        `DELETE FROM agent_tool_policies
          WHERE (agent_id = $1 OR agent_id IN (SELECT id FROM bots WHERE kind = 'reporter' OR template_id = $2))
            AND tool = ANY($3::text[])`,
        [BUILTIN_REPORTER_AGENT_ID, ANYWHERE_REPORTS_TEMPLATE_ID, [...REPORTER_BOT_TOOLS]],
      )
      await tx.query(
        `UPDATE device_tokens
            SET revoked_at = $1,
                revoked_reason = 'plugin_purged:anywhere.reports'
          WHERE bot_kind = 'reporter' AND revoked_at IS NULL`,
        [Date.now()],
      )
      await syncReporterBotTemplateMetadata(false, tx)
    },
  }
}
