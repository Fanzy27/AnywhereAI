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
  pluginApiVersion: '1.0',
  displayName: { zh: '周期简报与日报', en: 'Periodic Reports & Daily Digest' },
  description: {
    zh: '内置定期简报助手（早报 / 日报 / 周复盘 / 月复盘）与本周 AI 沉淀回顾，可随时启用、停用或卸载。',
    en: 'Built-in Reporter Assistant (morning brief, daily digest, weekly/monthly reviews) and weekly reflection summary. Can be disabled or uninstalled cleanly.',
  },
  author: { name: 'AnywhereAI' },
  license: 'Apache-2.0',
  icon: 'sparkles',
  distribution: {
    builtin: true,
    recommended: true,
    category: 'productivity',
  },
  presentation: {
    tagline: {
      zh: '每天定时帮你总结进展、沉淀本周 AI 回顾，一眼看清节奏',
      en: 'Automatically summarizes your daily progress and weekly AI insights on schedule',
    },
    overview: {
      zh: '内置定时简报助手，按你的作息自动汇总早报、晚间日报、周复盘与月度总结，帮你看清每天推进了哪些事项、沉淀了哪些知识，一键开关随时暂停。',
      en: 'A built-in Reporter Bot compiles morning briefs, daily digests, and weekly reviews from your sessions, todos, and docs—with a one-tap toggle right inside Quick Settings.',
    },
    accentColor: '#7c3aed',
    highlights: [
      {
        title: { zh: '早报 / 日报 / 周复盘', en: 'Morning, Daily & Weekly Digests' },
        description: { zh: '自动整合会话进展、已完成待办与重要文档更新', en: 'Synthesizes completed work, key decisions, and upcoming priorities' },
      },
      {
        title: { zh: '快捷设置一键启停', en: 'One-Tap Quick Toggle' },
        description: { zh: '在左下角设置浮层里直接开关每日简报，无需翻深层菜单', en: 'Toggle daily digests right from the bottom-left Quick Settings popover' },
      },
      {
        title: { zh: '尊重安静时段', en: 'Respects Quiet Hours' },
        description: { zh: '夜间勿扰时段自动顺延，休息时间绝不打扰', en: 'Defers notifications gracefully whenever your quiet hours are active' },
      },
    ],
    preview: {
      title: { zh: '每日简报 · 自动送达', en: 'Daily Digest · Scheduled Delivery' },
      lines: [
        { zh: '✓ 今日完成 4 项推进，沉淀 2 篇知识文档', en: '✓ Completed 4 milestones and captured 2 notes today' },
        { zh: '→ 明日建议优先：跟进待验收事项与核心迭代', en: '→ Next up: review pending deliveries and key milestones' },
      ],
    },
  },
  dependencies: {
    recommended: ['anywhere.daily', 'anywhere.docs', 'anywhere.sources'],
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
      settingsWorkbench: {
        defaultPageId: 'schedule',
        pages: [
          {
            id: 'schedule',
            title: { zh: '日报排程与执行器', en: 'Daily Schedule & Bot' },
            subtitle: { zh: '设置每日生成时间、时区与简报助手规则', en: 'Configure daily schedule, timezone, and Reporter Bot rules' },
            icon: 'calendar-clock',
            order: 10,
            mode: 'builtin-view',
            builtinViewKey: 'reports-schedule',
          },
          {
            id: 'history',
            title: { zh: '历史简报与轨迹', en: 'Report History & Traces' },
            subtitle: { zh: '查看近期早报、日报、周复盘与交接状态', en: 'Inspect recent morning briefs, daily digests, and handoffs' },
            icon: 'sparkles',
            order: 20,
            mode: 'builtin-view',
            builtinViewKey: 'reports-history',
          },
        ],
      },
      quickSettings: [
        {
          id: 'daily-digest',
          title: { zh: '每日简报', en: 'Daily Digest' },
          subtitle: { zh: '定时总结推送', en: 'Scheduled digest' },
          icon: 'sparkles',
          accentColor: '#7c3aed',
          kind: 'toggle',
          order: 30,
          targetSection: 'plugin:anywhere.reports',
          configToggleKey: 'dailyEnabled',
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
  migration: {
    schemaVersion: 1,
    export: 'reports.export',
    import: 'reports.import',
    fullResyncMethod: 'reports.fullResync',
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
    async onAfterEnable() {
      if (!hub.dailyDigest || !hub.plugins.isInstalled(ANYWHERE_REPORTS_PLUGIN_ID)) return
      const ds = await hub.dailyDigest.get().catch(() => null)
      if (!ds) return
      const cur = hub.plugins.getPlugin(ANYWHERE_REPORTS_PLUGIN_ID)?.config['dailyEnabled']
      if (cur !== ds.enabled) {
        await hub.plugins.updateConfig(ANYWHERE_REPORTS_PLUGIN_ID, { dailyEnabled: ds.enabled }, { skipHook: true }).catch(() => undefined)
      }
    },
    async onConfigUpdated(_config, patch) {
      if (typeof patch['dailyEnabled'] === 'boolean' && hub.dailyDigest) {
        await hub.dailyDigest.update({ enabled: patch['dailyEnabled'] })
      }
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
    migrationHandlers: {
      async export() {
        const settingsRows = (await db.query<Record<string, unknown>>(
          `SELECT id, enabled, local_time, timezone, last_run_date, updated_at
             FROM daily_digest_settings`,
        )).rows
        const runRows = (await db.query<Record<string, unknown>>(
          `SELECT id, scope_key, report_kind, period_key, dedupe_key, state, headline,
                  handoff_markdown, docs_updated, meta, nudge_sent, error, started_at, delivered_at, updated_at
             FROM periodic_report_runs
            ORDER BY started_at ASC, id ASC`,
        )).rows
        return {
          payload: {
            settings: settingsRows,
            runs: runRows,
          },
          counts: {
            settings: settingsRows.length,
            runs: runRows.length,
          },
        }
      },
      async import({ mode, dryRun, payload, tx }) {
        const safeBigInt = (v: unknown, fallback: number): number => {
          const n = Number(v)
          return Number.isFinite(n) && Number.isSafeInteger(Math.trunc(n)) && Math.trunc(n) >= 0 ? Math.trunc(n) : fallback
        }
        const noNul = (v: unknown): string => {
          if (typeof v !== 'string') return ''
          if (v.includes('\u0000')) throw new ProtocolError('E_VALIDATION', 'reports migration field contains NUL byte')
          return v
        }
        const VALID_KINDS = new Set(['morning_brief', 'evening_brief', 'daily_digest', 'weekly_review', 'monthly_review'])
        const VALID_STATES = new Set(['running', 'delivered', 'failed'])
        const rawSettings = Array.isArray(payload['settings']) ? payload['settings'] : []
        const rawRuns = Array.isArray(payload['runs']) ? payload['runs'] : []
        const now = Date.now()
        const imported = { settings: 0, runs: 0 }
        const skipped = { settings: 0, runs: 0 }

        // Deduplicate settings onto singleton `id = 'default'` (last valid wins) BEFORE `dryRun`.
        let validSetting: {
          enabled: boolean
          localTime: string
          timezone: string
          lastRunDate: string | null
          updatedAt: number
        } | null = null
        for (const item of rawSettings) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) { skipped.settings++; continue }
          const r = item as Record<string, unknown>
          const localTime = typeof r['local_time'] === 'string' && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(r['local_time'])
            ? r['local_time']
            : '23:00'
          const timezone = typeof r['timezone'] === 'string' && noNul(r['timezone']).trim() ? noNul(r['timezone']).trim() : 'Asia/Shanghai'
          const updatedAt = safeBigInt(r['updated_at'], now)
          if (validSetting) skipped.settings++
          validSetting = {
            enabled: Boolean(r['enabled']),
            localTime,
            timezone,
            lastRunDate: typeof r['last_run_date'] === 'string' ? noNul(r['last_run_date']) : null,
            updatedAt,
          }
        }

        const validRuns: Array<Record<string, unknown>> = []
        for (const item of rawRuns) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) { skipped.runs++; continue }
          const r = item as Record<string, unknown>
          const id = noNul(r['id']).trim()
          const scopeKey = noNul(r['scope_key']).trim()
          const reportKind = typeof r['report_kind'] === 'string' && VALID_KINDS.has(r['report_kind']) ? r['report_kind'] : ''
          const periodKey = noNul(r['period_key']).trim()
          const dedupeKey = noNul(r['dedupe_key']).trim()
          if (!id || !scopeKey || !reportKind || !periodKey || !dedupeKey) { skipped.runs++; continue }
          noNul(r['headline']); noNul(r['handoff_markdown']); noNul(r['error'])
          validRuns.push({ ...r, id, scope_key: scopeKey, report_kind: reportKind, period_key: periodKey, dedupe_key: dedupeKey })
        }

        if (dryRun) {
          return {
            imported: { settings: validSetting ? 1 : 0, runs: validRuns.length },
            skipped,
          }
        }

        if (mode === 'replace') {
          await tx.query(`DELETE FROM periodic_report_runs`)
          await tx.query(`DELETE FROM report_worker_sessions`)
          await tx.query(`DELETE FROM daily_digest_settings`)
        }

        if (validSetting) {
          await tx.query(
            `INSERT INTO daily_digest_settings (id, enabled, local_time, timezone, last_run_date, updated_at)
             VALUES ('default', $1, $2, $3, $4, $5)
             ON CONFLICT (id) DO UPDATE SET
               enabled = EXCLUDED.enabled,
               local_time = EXCLUDED.local_time,
               timezone = EXCLUDED.timezone,
               last_run_date = EXCLUDED.last_run_date,
               updated_at = EXCLUDED.updated_at`,
            [validSetting.enabled, validSetting.localTime, validSetting.timezone, validSetting.lastRunDate, validSetting.updatedAt],
          )
          imported.settings = 1
        }

        for (const r of validRuns) {
          const state = typeof r['state'] === 'string' && VALID_STATES.has(r['state']) ? r['state'] : 'delivered'
          const startedAt = safeBigInt(r['started_at'], now)
          const deliveredAt = r['delivered_at'] != null ? safeBigInt(r['delivered_at'], now) : null
          const updatedAt = safeBigInt(r['updated_at'], now)
          // Reconcile secondary `UNIQUE (dedupe_key)` on merge so different IDs with the same dedupe_key never crash `23505`.
          let targetId = String(r['id'])
          const clash = (await tx.query<{ id: string }>(
            `SELECT id FROM periodic_report_runs WHERE dedupe_key = $1 LIMIT 1`,
            [r['dedupe_key']],
          )).rows[0]
          if (clash && clash.id !== targetId) targetId = clash.id

          await tx.query(
            `INSERT INTO periodic_report_runs (
               id, scope_key, report_kind, period_key, dedupe_key, worker_session_id,
               state, headline, handoff_markdown, docs_updated, meta, nudge_sent, error,
               started_at, delivered_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13,$14,$15)
             ON CONFLICT (id) DO UPDATE SET
               state = EXCLUDED.state,
               headline = EXCLUDED.headline,
               handoff_markdown = EXCLUDED.handoff_markdown,
               docs_updated = EXCLUDED.docs_updated,
               meta = EXCLUDED.meta,
               nudge_sent = EXCLUDED.nudge_sent,
               error = EXCLUDED.error,
               delivered_at = EXCLUDED.delivered_at,
               updated_at = EXCLUDED.updated_at`,
            [
              targetId,
              r['scope_key'],
              r['report_kind'],
              r['period_key'],
              r['dedupe_key'],
              state,
              typeof r['headline'] === 'string' ? r['headline'] : null,
              typeof r['handoff_markdown'] === 'string' ? r['handoff_markdown'] : null,
              JSON.stringify(Array.isArray(r['docs_updated']) ? r['docs_updated'] : []),
              JSON.stringify(r['meta'] && typeof r['meta'] === 'object' ? r['meta'] : {}),
              Boolean(r['nudge_sent']),
              typeof r['error'] === 'string' ? r['error'] : null,
              startedAt,
              deliveredAt,
              updatedAt,
            ],
          )
          imported.runs++
        }

        return { imported, skipped }
      },
      async fullResync() {
        const [setCount, runCount] = await Promise.all([
          db.query<{ c: string }>(`SELECT count(*)::text AS c FROM daily_digest_settings`),
          db.query<{ c: string }>(`SELECT count(*)::text AS c FROM periodic_report_runs`),
        ])
        return {
          ok: true as const,
          resynced: {
            settings: Number(setCount.rows[0]?.c ?? 0),
            runs: Number(runCount.rows[0]?.c ?? 0),
          },
        }
      },
    },
  }
}
