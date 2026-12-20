/**
 * Official Tier 0 Built-in Uninstallable Plugin #4: `anywhere.daily` (SQL Single SSOT Todos, Calendar, Sync & Reminders).
 *
 * Implements `design-final.md` §6.2, §6.2.1 & ADR-4:
 *  - SQL single-SSOT tables: `daily_todos`, `daily_todo_aliases`, `daily_events`, `daily_oauth_tokens`, `daily_migration_state`
 *    plus existing `reminders`, `calendar_sync_accounts`, `calendar_event_links`, `calendar_sync_conflicts`
 *  - Official MCP tools retained on `anywhere` endpoint: `todo_add`, `reminder`
 *    + SQL gateway tools (`daily_todo_list`, `daily_todo_patch`, `daily_event_list`, `daily_event_upsert`)
 *  - Prompt slot `work_tracking_rule` (`{{work_tracking_rule}}`)
 *  - Capabilities: `daily.todos@1.0.0`, `daily.calendar@1.0.0`, `daily.reminders@1.0.0`
 *  - Widget providers `daily.todos` & `daily.schedule` feeding `GET /api/v1/widgets/summary`
 *  - Lifecycle hooks cleanly start/stop `CalendarSyncService` on enable/disable and transactionally
 *    delete all owned tables on `purge(tx)` without swallowing SQL errors inside the Postgres tx.
 */
import { ProtocolError } from '@anywhereai/protocol'
import type { Db, Tx } from '../../db/pool.ts'
import type { CalendarSyncService } from '../../calendar-sync/service.ts'
import type { DailyService, DailyTodoPriority, DailyTodoState } from '../../daily/service.ts'
import {
  type BuiltinPluginRegistration,
  type PluginManifest,
  type WidgetSummaryCard,
} from '../../kernel/plugins/types.ts'

export const ANYWHERE_DAILY_PLUGIN_ID = 'anywhere.daily'

export const ANYWHERE_DAILY_OFFICIAL_TOOLS = [
  'todo_add',
  'reminder',
] as const

export const ANYWHERE_DAILY_MANIFEST: PluginManifest = {
  id: ANYWHERE_DAILY_PLUGIN_ID,
  slug: 'daily',
  version: '0.2.0',
  pluginApiVersion: '0.3-rc',
  displayName: { zh: '日常管理（待办 / 日程 / 提醒）', en: 'Daily Manager (Todos / Calendar / Reminders)' },
  description: {
    zh: '以结构化 SQL 为单一事实源管理待办、日程、外部日历双向同步（ICS/CalDAV/飞书）与持久化提醒；无文档库亦可 100% 独立运行。',
    en: 'SQL single-SSOT todos, calendar events, bidirectional calendar sync (ICS/CalDAV/Feishu), and persistent reminders. Runs 100% independently of Docs.',
  },
  author: { name: 'AnywhereAI' },
  license: 'Apache-2.0',
  icon: 'calendar-days',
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
    { kind: 'network:outbound', domains: ['*'] },
    { kind: 'oauth:connector', providers: ['feishu', 'google', 'caldav'] },
    'ai:inject:bots',
    'scheduler:jobs',
    'notifications:send',
    'routes:http',
  ],
  capabilities: {
    provides: [
      {
        id: 'daily.todos',
        version: '1.0.0',
        methods: ['list', 'get', 'create', 'patch', 'delete'],
      },
      {
        id: 'daily.calendar',
        version: '1.0.0',
        methods: ['list', 'create', 'patch', 'delete', 'summary'],
      },
      {
        id: 'daily.reminders',
        version: '1.0.0',
        methods: ['list'],
      },
    ],
    optional: [
      { capability: 'docs.vault', versionRange: '^1.0.0' },
      { capability: 'inbox.triage', versionRange: '^1.0.0' },
    ],
  },
  contributes: {
    ui: {
      navItems: [
        {
          id: 'today',
          label: { zh: '今日', en: 'Today' },
          icon: 'calendar-days',
          route: 'today',
          officialRouteAlias: 'today',
          placement: 'primary',
          order: 30,
        },
        {
          id: 'calendar',
          label: { zh: '日程', en: 'Calendar' },
          icon: 'calendar',
          route: 'calendar',
          officialRouteAlias: 'calendar',
          placement: 'secondary',
          order: 35,
        },
      ],
      homeWidgets: [
        {
          id: 'todos',
          title: { zh: '待办', en: 'Todos' },
          defaultEnabled: true,
          platforms: ['desktop', 'phone'],
          defaultSize: 'compact',
        },
        {
          id: 'schedule',
          title: { zh: '今日日程', en: 'Today Schedule' },
          defaultEnabled: true,
          platforms: ['desktop', 'phone'],
          defaultSize: 'compact',
        },
      ],
      mobileWidgets: [
        {
          widgetId: 'daily.todos',
          title: { zh: '待办清单', en: 'Todos' },
          refreshIntervalMin: 15,
          summaryMethod: 'daily.todos.list',
        },
        {
          widgetId: 'daily.schedule',
          title: { zh: '今日日程', en: 'Schedule' },
          refreshIntervalMin: 15,
          summaryMethod: 'daily.calendar.list',
        },
      ],
    },
    tools: [
      {
        name: 'todo_add',
        officialAlias: 'todo_add',
        description: 'Create or record a structured todo item.',
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            due: { type: 'string' },
            priority: { type: 'string' },
            project: { type: 'string' },
          },
          required: ['text'],
        },
        tier: 'act',
        taintPolicy: 'safe_scoped_sink',
        executor: { kind: 'core_handler', method: 'todo_add' },
        recommendedTargets: { scopes: ['steward_bots'] },
      },
      {
        name: 'reminder',
        officialAlias: 'reminder',
        description: 'Create, list, or cancel server-persisted time-based reminders.',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'create', 'cancel'] },
            title: { type: 'string' },
            at: { type: 'string' },
            in_minutes: { type: 'integer' },
          },
          required: ['action'],
        },
        tier: 'act',
        taintPolicy: 'safe_scoped_sink',
        executor: { kind: 'core_handler', method: 'reminder' },
        recommendedTargets: { scopes: ['steward_bots'] },
      },
      {
        name: 'todo_list',
        description: 'List structured SQL todos (resolving canonical IDs and legacy md_* aliases).',
        inputSchema: {
          type: 'object',
          properties: {
            state: { type: 'string', enum: ['todo', 'doing', 'waiting', 'blocked', 'done', 'cancelled'] },
            projectId: { type: 'string' },
            limit: { type: 'integer', minimum: 1, maximum: 200 },
          },
        },
        tier: 'read',
        stewardControlPlane: true,
        executor: { kind: 'core_handler', method: 'todo_list' },
        recommendedTargets: { scopes: ['steward_bots', 'plugin_bots'] },
      },
      {
        name: 'todo_patch',
        description: 'Patch a structured SQL todo by ID or legacy md_* alias (agents cannot set state="done" directly).',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            notes: { type: 'string' },
            state: { type: 'string', enum: ['todo', 'doing', 'waiting', 'blocked', 'done', 'cancelled'] },
            done: { type: 'boolean' },
            priority: { type: 'string', enum: ['p0', 'p1', 'p2', 'p3'] },
            dueDate: { type: 'string' },
          },
          required: ['id'],
        },
        tier: 'act',
        taintPolicy: 'safe_scoped_sink',
        executor: { kind: 'core_handler', method: 'todo_patch' },
        recommendedTargets: { scopes: ['steward_bots'] },
      },
    ],
    prompts: [
      {
        id: 'daily-work-tracking-rule',
        channel: 'static_system',
        slot: 'work_tracking_rule',
        priority: 40,
        semanticTags: ['daily', 'todos', 'calendar', 'reminders'],
        tokenBudget: { maxTokens: 220, overflow: 'truncate' },
        recommendedTargets: {
          scopes: ['steward_bots', 'plugin_bots'],
        },
        template: {
          zh: '日常管理插件已启用（SQL 单一事实源）：新增待办调用 {{tool:todo_add}}，设置提醒调用 {{tool:reminder}}，查询/更新待办优先调用 {{tool:todo_list}} / {{tool:todo_patch}}；严禁擅自将待办标记为 done（须由人类勾选或验收通过）。',
          en: 'Daily manager active (SQL SSOT): add todos with {{tool:todo_add}}, set reminders with {{tool:reminder}}, and query/update via {{tool:todo_list}} / {{tool:todo_patch}}. Never mark todos done directly without human confirmation.',
        },
      },
    ],
    scheduledJobs: [
      { id: 'daily_calendar_sync', intervalMs: 60_000, method: 'daily.calendar.sync' },
      { id: 'daily_reminders_tick', intervalMs: 30_000, method: 'daily.reminders.tick' },
    ],
  },
}

export function createAnywhereDailyPlugin(deps: {
  db: Db
  daily: DailyService
  calendarSync?: CalendarSyncService | undefined
  isCoreStarted?: () => boolean
}): BuiltinPluginRegistration {
  const { db, daily, calendarSync } = deps

  return {
    trustTier: 'official',
    manifest: ANYWHERE_DAILY_MANIFEST,
    toolHandlers: {
      todo_list: async (args) => {
        const todos = await daily.listTodos({
          ...(typeof args['state'] === 'string' ? { state: args['state'] as DailyTodoState } : {}),
          ...(typeof args['projectId'] === 'string' ? { projectId: args['projectId'] } : {}),
          includePrivate: false,
          includeSealed: false,
          limit: typeof args['limit'] === 'number' ? args['limit'] : 50,
        })
        return { ok: true, todos }
      },
      todo_patch: async (args, ctx) => {
        const id = typeof args['id'] === 'string' ? args['id'].trim() : ''
        if (!id) throw new ProtocolError('E_VALIDATION', 'id is required')
        const verifiedDecisionId =
          ctx.callerActor === 'kernel' && typeof ctx.humanDecisionId === 'string' && ctx.humanDecisionId.trim()
            ? ctx.humanDecisionId.trim()
            : undefined
        const actor = verifiedDecisionId ? 'human' : 'agent'
        const updated = await daily.patchTodo(
          id,
          {
            ...(typeof args['title'] === 'string' ? { title: args['title'] } : {}),
            ...(typeof args['notes'] === 'string' ? { notes: args['notes'] } : {}),
            ...(typeof args['state'] === 'string' ? { state: args['state'] as DailyTodoState } : {}),
            ...(typeof args['done'] === 'boolean' ? { done: args['done'] } : {}),
            ...(typeof args['priority'] === 'string' ? { priority: args['priority'] as DailyTodoPriority } : {}),
            ...(typeof args['dueDate'] === 'string' ? { dueDate: args['dueDate'] } : {}),
          },
          { actor, ...(verifiedDecisionId ? { humanDecisionId: verifiedDecisionId } : {}) },
        )
        return { ok: true, todo: updated }
      },
    },
    capabilityHandlers: {
      'daily.todos': {
        async list(payload, ctx) {
          const p = (payload && typeof payload === 'object' ? payload : {}) as {
            state?: DailyTodoState
            done?: boolean
            projectId?: string
            limit?: number
          }
          const isKernel = ctx.callerActor === 'kernel'
          return {
            todos: await daily.listTodos({
              ...(typeof p.state === 'string' ? { state: p.state } : {}),
              ...(typeof p.done === 'boolean' ? { done: p.done } : {}),
              ...(typeof p.projectId === 'string' ? { projectId: p.projectId } : {}),
              includePrivate: isKernel,
              includeSealed: false,
              limit: typeof p.limit === 'number' ? p.limit : 100,
            }),
          }
        },
        async get(payload, ctx) {
          const id = (payload as { id?: unknown } | null)?.id
          if (typeof id !== 'string' || !id.trim()) throw new ProtocolError('E_VALIDATION', 'id is required')
          const todo = await daily.getTodo(id.trim())
          if (!todo) return { todo: null }
          if (ctx.callerActor !== 'kernel' && todo.sensitivity !== 'public') {
            return { todo: null }
          }
          return { todo }
        },
        async create(payload, ctx) {
          const p = (payload && typeof payload === 'object' ? payload : {}) as {
            title?: string
            notes?: string
            dueDate?: string
            priority?: DailyTodoPriority
            projectId?: string
          }
          if (typeof p.title !== 'string' || !p.title.trim()) throw new ProtocolError('E_VALIDATION', 'title is required')
          const actor = ctx.callerActor === 'kernel' ? 'human' : 'plugin'
          const todo = await daily.createTodo({
            title: p.title,
            ...(typeof p.notes === 'string' ? { notes: p.notes } : {}),
            ...(typeof p.dueDate === 'string' ? { dueDate: p.dueDate } : {}),
            ...(typeof p.priority === 'string' ? { priority: p.priority } : {}),
            ...(typeof p.projectId === 'string' ? { projectId: p.projectId } : {}),
            actor,
          })
          return { todo }
        },
        async patch(payload, ctx) {
          const p = (payload && typeof payload === 'object' ? payload : {}) as {
            id?: string
            title?: string
            notes?: string
            state?: DailyTodoState
            done?: boolean
            priority?: DailyTodoPriority | null
            dueDate?: string | null
          }
          if (typeof p.id !== 'string' || !p.id.trim()) throw new ProtocolError('E_VALIDATION', 'id is required')
          const verifiedDecisionId =
            ctx.callerActor === 'kernel' && typeof ctx.humanDecisionId === 'string' && ctx.humanDecisionId.trim()
              ? ctx.humanDecisionId.trim()
              : undefined
          const actor = verifiedDecisionId ? 'human' : 'plugin'
          const todo = await daily.patchTodo(
            p.id.trim(),
            {
              ...(p.title !== undefined ? { title: p.title } : {}),
              ...(p.notes !== undefined ? { notes: p.notes } : {}),
              ...(p.state !== undefined ? { state: p.state } : {}),
              ...(p.done !== undefined ? { done: p.done } : {}),
              ...(p.priority !== undefined ? { priority: p.priority } : {}),
              ...(p.dueDate !== undefined ? { dueDate: p.dueDate } : {}),
            },
            { actor, ...(verifiedDecisionId ? { humanDecisionId: verifiedDecisionId } : {}) },
          )
          return { todo }
        },
        async delete(payload, ctx) {
          const id = (payload as { id?: unknown } | null)?.id
          if (typeof id !== 'string' || !id.trim()) throw new ProtocolError('E_VALIDATION', 'id is required')
          const actor = ctx.callerActor === 'kernel' ? 'human' : 'plugin'
          return { ok: await daily.deleteTodo(id.trim(), { actor }) }
        },
      },
      'daily.calendar': {
        async list(payload, ctx) {
          const p = (payload && typeof payload === 'object' ? payload : {}) as {
            from?: unknown
            to?: unknown
            projectId?: unknown
            limit?: unknown
          }
          const isKernel = ctx.callerActor === 'kernel'
          return {
            events: await daily.listEvents({
              ...(typeof p.from === 'string' ? { from: p.from } : {}),
              ...(typeof p.to === 'string' ? { to: p.to } : {}),
              ...(typeof p.projectId === 'string' ? { projectId: p.projectId } : {}),
              includePrivate: isKernel,
              includeSealed: false,
              limit: typeof p.limit === 'number' ? p.limit : 100,
            }),
          }
        },
        async create(payload) {
          const p = (payload && typeof payload === 'object' ? payload : {}) as { title?: string; startAt?: string; endAt?: string; allDay?: boolean; location?: string }
          if (typeof p.title !== 'string' || typeof p.startAt !== 'string') {
            throw new ProtocolError('E_VALIDATION', 'title and startAt are required')
          }
          return { event: await daily.createEvent({ title: p.title, startAt: p.startAt, endAt: p.endAt, allDay: p.allDay, location: p.location }) }
        },
        async patch(payload, ctx) {
          const p = (payload && typeof payload === 'object' ? payload : {}) as {
            id?: string
            title?: string
            startAt?: string
            endAt?: string | null
            allDay?: boolean
            location?: string | null
            status?: 'confirmed' | 'tentative' | 'cancelled'
          }
          if (typeof p.id !== 'string' || !p.id.trim()) throw new ProtocolError('E_VALIDATION', 'id is required')
          const actor = ctx.callerActor === 'kernel' ? 'human' : 'plugin'
          return {
            event: await daily.patchEvent(
              p.id.trim(),
              {
                ...(p.title !== undefined ? { title: p.title } : {}),
                ...(p.startAt !== undefined ? { startAt: p.startAt } : {}),
                ...(p.endAt !== undefined ? { endAt: p.endAt } : {}),
                ...(p.allDay !== undefined ? { allDay: p.allDay } : {}),
                ...(p.location !== undefined ? { location: p.location } : {}),
                ...(p.status !== undefined ? { status: p.status } : {}),
              },
              { actor },
            ),
          }
        },
        async delete(payload, ctx) {
          const id = (payload as { id?: unknown } | null)?.id
          if (typeof id !== 'string' || !id.trim()) throw new ProtocolError('E_VALIDATION', 'id is required')
          const actor = ctx.callerActor === 'kernel' ? 'human' : 'plugin'
          return { ok: await daily.deleteEvent(id.trim(), { actor }) }
        },
        async summary(payload, ctx) {
          const p = (payload && typeof payload === 'object' ? payload : {}) as {
            includePrivate?: unknown
            limit?: unknown
            todayYmd?: unknown
          }
          const isKernel = ctx.callerActor === 'kernel'
          return daily.getStructuredSummary({
            includePrivate: isKernel && p.includePrivate === true,
            ...(typeof p.limit === 'number' ? { limit: p.limit } : {}),
            ...(typeof p.todayYmd === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.todayYmd) ? { todayYmd: p.todayYmd } : {}),
          })
        },
      },
      'daily.reminders': {
        async list(payload) {
          const limit = typeof (payload as { limit?: unknown } | null)?.limit === 'number' ? (payload as { limit: number }).limit : 50
          const rows = (await db.query(`SELECT * FROM reminders ORDER BY due_at ASC LIMIT $1`, [Math.min(200, Math.max(1, limit))])).rows
          return { reminders: rows }
        },
      },
    },
    widgetProviders: [
      {
        widgetId: 'daily.todos',
        pluginId: ANYWHERE_DAILY_PLUGIN_ID,
        title: { zh: '待办清单', en: 'Todos' },
        async fetchCards({ limit, includePrivate }): Promise<WidgetSummaryCard[]> {
          const summary = await daily.getStructuredSummary({ includePrivate, limit })
          return summary.todos.slice(0, limit).map((t): WidgetSummaryCard => ({
            id: `todo:${t.id}`,
            title: t.title,
            ...(t.dueDate || t.projectId ? { subtitle: [t.projectId, t.dueDate].filter(Boolean).join(' · ') } : {}),
            badge: {
              text: t.priority ?? t.state,
              tone: t.dueDate && t.dueDate < summary.todayYmd ? 'alert' : t.priority === 'p0' ? 'warn' : 'info',
            },
            sensitivity: t.sensitivity,
            deepLink: t.deepLink,
          }))
        },
      },
      {
        widgetId: 'daily.schedule',
        pluginId: ANYWHERE_DAILY_PLUGIN_ID,
        title: { zh: '今日日程', en: 'Today Schedule' },
        async fetchCards({ limit, includePrivate }): Promise<WidgetSummaryCard[]> {
          const summary = await daily.getStructuredSummary({ includePrivate, limit })
          return summary.events.slice(0, limit).map((e): WidgetSummaryCard => ({
            id: `event:${e.id}`,
            title: e.title,
            subtitle: [e.allDay ? 'all-day' : e.startAt, e.location].filter(Boolean).join(' · '),
            badge: { text: e.status, tone: e.status === 'tentative' ? 'warn' : 'info' },
            sensitivity: e.sensitivity,
            deepLink: e.deepLink,
          }))
        },
      },
    ],
    onAfterEnable() {
      if (deps.isCoreStarted && !deps.isCoreStarted()) return
      calendarSync?.start()
    },
    async onBeforeDisable() {
      await calendarSync?.stop().catch(() => undefined)
    },
    async onAfterDisable() {
      await calendarSync?.stop().catch(() => undefined)
    },
    async purge(tx: Tx) {
      // FK-safe deletion order; never swallow SQL errors inside Postgres tx (prevents 25P02).
      await tx.query(`DELETE FROM daily_todo_aliases`)
      await tx.query(`DELETE FROM daily_todos`)
      await tx.query(`DELETE FROM calendar_sync_conflicts`)
      await tx.query(`DELETE FROM calendar_event_links`)
      await tx.query(`DELETE FROM daily_oauth_tokens`)
      await tx.query(`DELETE FROM daily_events`)
      await tx.query(`DELETE FROM daily_migration_state`)
      await tx.query(`DELETE FROM calendar_sync_accounts`)
      await tx.query(`DELETE FROM reminders`)
    },
  }
}
