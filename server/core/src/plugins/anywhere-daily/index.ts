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
import { isLoopbackHost, isPrivateOrMetadataIp } from '../../util/ssrf.ts'
import {
  type BuiltinPluginRegistration,
  type PluginManifest,
  type WidgetSummaryCard,
} from '../../kernel/plugins/types.ts'

const DAILY_MIGRATION_ADVISORY_LOCK_KEY = 72_830_104

function validateSafeCalendarAccountUrl(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'string') throw new ProtocolError('E_VALIDATION', 'calendar account url must be a string')
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/[\x00-\x1f\x7f]/.test(trimmed) || trimmed.length > 2048) {
    throw new ProtocolError('E_VALIDATION', 'calendar account url contains invalid characters or exceeds 2048 chars')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ProtocolError('E_VALIDATION', 'calendar account url is not a valid URL')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ProtocolError('E_VALIDATION', 'calendar account url must use http(s)')
  }
  if (parsed.username || parsed.password) {
    throw new ProtocolError('E_VALIDATION', 'calendar account url must not embed credentials')
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (!host || isLoopbackHost(host) || isPrivateOrMetadataIp(host)) {
    throw new ProtocolError('E_FORBIDDEN', 'calendar account url targets a blocked loopback/private/metadata host')
  }
  return parsed.toString()
}

function safeBigInt(v: unknown, fallback: number): number {
  const n = Number(v)
  return Number.isFinite(n) && Number.isSafeInteger(Math.trunc(n)) && Math.trunc(n) >= 0 ? Math.trunc(n) : fallback
}

function safeInt32(v: unknown): number | null {
  if (v === null || v === undefined) return null
  const n = Number(v)
  if (!Number.isFinite(n)) return null
  const t = Math.trunc(n)
  if (t < -2_147_483_648 || t > 2_147_483_647) {
    throw new ProtocolError('E_VALIDATION', 'integer field exceeds 32-bit range')
  }
  return t
}

function cleanNoNul(v: unknown, fallback = ''): string {
  if (typeof v !== 'string') return fallback
  if (v.includes('\u0000')) throw new ProtocolError('E_VALIDATION', 'string field contains NUL byte')
  return v
}

export const ANYWHERE_DAILY_PLUGIN_ID = 'anywhere.daily'

export const ANYWHERE_DAILY_OFFICIAL_TOOLS = [
  'todo_add',
  'reminder',
] as const

export const ANYWHERE_DAILY_MANIFEST: PluginManifest = {
  id: ANYWHERE_DAILY_PLUGIN_ID,
  slug: 'daily',
  version: '0.2.0',
  pluginApiVersion: '1.0',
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
  presentation: {
    tagline: {
      zh: '在一个清爽的「今日」视图里搞定待办、看板与日历同步',
      en: 'Organize todos, boards, reminders, and synced calendars in one calm Today view',
    },
    overview: {
      zh: '聚合你的每日待办、项目推进与外部日历（飞书 / iCloud / CalDAV 双向同步），支持把任意待办一键交给 AI 助手启动执行，不再在多个效率软件间来回切换。',
      en: 'Bring daily todos, project milestones, and external calendars (Feishu / iCloud / CalDAV) together. Launch any todo directly into an AI session and track completion automatically.',
    },
    accentColor: '#0d9488',
    highlights: [
      {
        title: { zh: '聚焦 / 看板 / 日历三视图', en: 'Focus, Board & Calendar Views' },
        description: { zh: '按优先级与截止日期自动排程，轻点即可切换视角', en: 'Switch seamlessly between daily focus, kanban status, and schedule timeline' },
      },
      {
        title: { zh: '外部日历双向同步', en: 'Two-Way Calendar Sync' },
        description: { zh: '支持飞书日历、CalDAV 与 ICS 订阅，变更自动对齐', en: 'Keep Feishu, CalDAV, and ICS subscriptions continuously synchronized' },
      },
      {
        title: { zh: '待办一键派给 AI', en: 'One-Click AI Launch' },
        description: { zh: '在待办上直接发起助手执行，完成后自动汇总进展', en: 'Start a focused AI session straight from any task with linked progress' },
      },
    ],
    preview: {
      title: { zh: '今日聚焦 · 日程与待办', en: 'Today Focus · Schedule & Todos' },
      lines: [
        { zh: '● 14:00  项目方案评审与里程碑对齐', en: '● 14:00  Architecture & milestone review' },
        { zh: '○ [高] 完成核心体验走查并确认发版清单', en: '○ [High] Complete release walkthrough checklist' },
        { zh: '○ [中] 整理本周沉淀文档并同步团队', en: '○ [Med] Summarize weekly notes and sync team' },
      ],
    },
  },
  dependencies: {
    recommended: ['anywhere.reports', 'anywhere.inbox'],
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
      starterPrompts: [
        {
          id: 'todo',
          title: { zh: '记个日程和待办', en: 'Add a schedule & to-do' },
          subtitle: { zh: '一句话让总管帮你安排时间并写入待办', en: 'Tell Chief to schedule it and add to your to-dos' },
          promptText: {
            zh: '帮我安排明天上午 10:00 的项目进度复盘（1 小时），并加一条待办：本周五前整理完核心演示文档。',
            en: 'Schedule a 1-hour project review for tomorrow at 10:00 AM, and add a to-do to finish the demo doc by Friday.',
          },
          icon: 'calendar-check',
          order: 10,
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
  migration: {
    schemaVersion: 1,
    export: 'daily.export',
    import: 'daily.import',
    fullResyncMethod: 'daily.fullResync',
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
    migrationHandlers: {
      async export({ includeSensitive }) {
        const todoRows = (await db.query<Record<string, unknown>>(
          includeSensitive
            ? `SELECT * FROM daily_todos ORDER BY created_at ASC, id ASC`
            : `SELECT * FROM daily_todos WHERE sensitivity = 'public' ORDER BY created_at ASC, id ASC`,
        )).rows
        const todoIds = todoRows.map((r) => String(r['id']))
        const aliasRows = todoIds.length > 0
          ? (await db.query<Record<string, unknown>>(
              `SELECT alias_id, todo_id, source_doc_path, created_at
                 FROM daily_todo_aliases
                WHERE todo_id = ANY($1::text[])
                ORDER BY created_at ASC, alias_id ASC`,
              [todoIds],
            )).rows
          : []
        const eventRows = (await db.query<Record<string, unknown>>(
          includeSensitive
            ? `SELECT * FROM daily_events ORDER BY start_at ASC, id ASC`
            : `SELECT * FROM daily_events WHERE sensitivity = 'public' ORDER BY start_at ASC, id ASC`,
        )).rows
        const reminderRows = (await db.query<Record<string, unknown>>(
          includeSensitive
            ? `SELECT id, title, body, due_at, status, created_at, fired_at, ack_at, session_id, agent_id, device_id
                 FROM reminders ORDER BY created_at ASC, id ASC`
            : `SELECT r.id, r.title, r.body, r.due_at, r.status, r.created_at, r.fired_at, r.ack_at, r.session_id, r.agent_id, r.device_id
                 FROM reminders r
                 LEFT JOIN sessions s ON s.id = r.session_id
                WHERE r.session_id IS NULL OR COALESCE(s.privacy, 'normal') = 'normal'
                ORDER BY r.created_at ASC, r.id ASC`,
        )).rows
        // Deliberately exclude encrypted OAuth/CalDAV secrets (`credentials_enc`, `daily_oauth_tokens.secret_enc`),
        // and redact private ICS/CalDAV URLs when `includeSensitive === false`.
        const accountRows = (await db.query<Record<string, unknown>>(
          `SELECT id, provider, name, url, calendar_id, source_id, direction, push_new_local_events,
                  timezone, poll_interval_sec, paused, created_at, updated_at
             FROM calendar_sync_accounts ORDER BY created_at ASC, id ASC`,
        )).rows.map((row) => (includeSensitive ? row : { ...row, url: null }))
        return {
          payload: {
            todos: todoRows,
            aliases: aliasRows,
            events: eventRows,
            reminders: reminderRows,
            calendarSyncAccounts: accountRows,
          },
          counts: {
            todos: todoRows.length,
            aliases: aliasRows.length,
            events: eventRows.length,
            reminders: reminderRows.length,
            calendarSyncAccounts: accountRows.length,
          },
        }
      },
      async onBeforeImport({ dryRun }) {
        if (!dryRun) {
          await calendarSync?.stop().catch(() => undefined)
        }
      },
      async onAfterImport({ dryRun }) {
        if (!dryRun && (!deps.isCoreStarted || deps.isCoreStarted())) {
          calendarSync?.start()
        }
      },
      async import({ mode, allowSensitive, dryRun, payload, tx }) {
        const VALID_TODO_STATES = new Set(['todo', 'doing', 'waiting', 'blocked', 'done', 'cancelled'])
        const VALID_PRIORITIES = new Set(['p0', 'p1', 'p2', 'p3'])
        const VALID_SENSITIVITY = new Set(['public', 'private', 'sealed'])
        const VALID_EVENT_STATUS = new Set(['confirmed', 'tentative', 'cancelled'])
        const VALID_REMINDER_STATUS = new Set(['pending', 'fired', 'cancelled'])
        const VALID_PROVIDERS = new Set(['ics', 'caldav', 'feishu'])

        const rawTodos = Array.isArray(payload['todos']) ? payload['todos'] : []
        const rawAliases = Array.isArray(payload['aliases']) ? payload['aliases'] : []
        const rawEvents = Array.isArray(payload['events']) ? payload['events'] : []
        const rawReminders = Array.isArray(payload['reminders']) ? payload['reminders'] : []
        const rawAccounts = Array.isArray(payload['calendarSyncAccounts']) ? payload['calendarSyncAccounts'] : []

        const now = Date.now()
        const imported = { todos: 0, aliases: 0, events: 0, reminders: 0, calendarSyncAccounts: 0 }
        const skipped = { todos: 0, aliases: 0, events: 0, reminders: 0, calendarSyncAccounts: 0 }

        const validTodos: Array<Record<string, unknown>> = []
        const validTodoIdSet = new Set<string>()
        for (const item of rawTodos) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) { skipped.todos++; continue }
          const r = item as Record<string, unknown>
          const id = cleanNoNul(r['id']).trim()
          const title = cleanNoNul(r['title']).trim()
          const sens = typeof r['sensitivity'] === 'string' && VALID_SENSITIVITY.has(r['sensitivity']) ? r['sensitivity'] : 'public'
          if (!id || !title || (sens !== 'public' && !allowSensitive)) { skipped.todos++; continue }
          cleanNoNul(r['notes'])
          validTodos.push({ ...r, id, title, sensitivity: sens })
          validTodoIdSet.add(id)
        }

        const validAliases: Array<{ alias_id: string; todo_id: string; source_doc_path: string | null; created_at: number }> = []
        for (const item of rawAliases) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) { skipped.aliases++; continue }
          const r = item as Record<string, unknown>
          const aliasId = cleanNoNul(r['alias_id']).trim()
          const todoId = cleanNoNul(r['todo_id']).trim()
          if (!aliasId || !todoId) { skipped.aliases++; continue }
          if (mode === 'replace' && !validTodoIdSet.has(todoId)) { skipped.aliases++; continue }
          validAliases.push({
            alias_id: aliasId,
            todo_id: todoId,
            source_doc_path: typeof r['source_doc_path'] === 'string' ? cleanNoNul(r['source_doc_path']) : null,
            created_at: safeBigInt(r['created_at'], now),
          })
        }

        const validEvents: Array<Record<string, unknown>> = []
        for (const item of rawEvents) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) { skipped.events++; continue }
          const r = item as Record<string, unknown>
          const id = cleanNoNul(r['id']).trim()
          const title = cleanNoNul(r['title']).trim()
          const startAt = cleanNoNul(r['start_at']).trim()
          const sens = typeof r['sensitivity'] === 'string' && VALID_SENSITIVITY.has(r['sensitivity']) ? r['sensitivity'] : 'public'
          if (!id || !title || !startAt || (sens !== 'public' && !allowSensitive)) { skipped.events++; continue }
          const remindMinutes = safeInt32(r['remind_minutes'])
          validEvents.push({ ...r, id, title, start_at: startAt, sensitivity: sens, remind_minutes: remindMinutes })
        }

        const validReminders: Array<Record<string, unknown>> = []
        for (const item of rawReminders) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) { skipped.reminders++; continue }
          const r = item as Record<string, unknown>
          const id = cleanNoNul(r['id']).trim()
          const title = cleanNoNul(r['title']).trim()
          const dueAtNum = Number(r['due_at'])
          if (!id || !title || !Number.isFinite(dueAtNum) || !Number.isSafeInteger(Math.trunc(dueAtNum))) { skipped.reminders++; continue }
          cleanNoNul(r['body'])
          validReminders.push({ ...r, id, title, due_at: Math.trunc(dueAtNum) })
        }

        const validAccounts: Array<Record<string, unknown>> = []
        for (const item of rawAccounts) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) { skipped.calendarSyncAccounts++; continue }
          const r = item as Record<string, unknown>
          const id = cleanNoNul(r['id']).trim()
          const name = cleanNoNul(r['name']).trim()
          const provider = typeof r['provider'] === 'string' && VALID_PROVIDERS.has(r['provider']) ? r['provider'] : ''
          if (!id || !name || !provider) { skipped.calendarSyncAccounts++; continue }
          const safeUrl = validateSafeCalendarAccountUrl(r['url'])
          validAccounts.push({ ...r, id, name, provider, url: safeUrl })
        }

        if (dryRun) {
          return {
            imported: {
              todos: validTodos.length,
              aliases: validAliases.length,
              events: validEvents.length,
              reminders: validReminders.length,
              calendarSyncAccounts: validAccounts.length,
            },
            skipped,
          }
        }

        // Serialize against §6.2.1 `runDailySqlMigration()` so sync links and accounts cannot race.
        await tx.query(`SELECT pg_advisory_xact_lock($1)`, [DAILY_MIGRATION_ADVISORY_LOCK_KEY])

        if (mode === 'replace') {
          // CRITICAL (§6.2.1): Pause ALL active external calendar accounts BEFORE clearing `calendar_event_links`
          // so live Feishu/CalDAV accounts can NEVER trigger bulk duplicate pushes on next poll!
          await tx.query(`UPDATE calendar_sync_accounts SET paused = TRUE, status = 'auth_required', updated_at = $1`, [now])
          await tx.query(`DELETE FROM daily_todo_aliases`)
          await tx.query(`DELETE FROM daily_todos`)
          await tx.query(`DELETE FROM calendar_sync_conflicts`)
          await tx.query(`DELETE FROM calendar_event_links`)
          await tx.query(`DELETE FROM daily_events`)
          await tx.query(`DELETE FROM reminders`)
          if (rawAccounts.length > 0) {
            await tx.query(`DELETE FROM daily_oauth_tokens`)
            await tx.query(`DELETE FROM calendar_sync_accounts`)
          }
        }

        for (const r of validTodos) {
          const state = typeof r['state'] === 'string' && VALID_TODO_STATES.has(r['state']) ? r['state'] : 'todo'
          const priority = typeof r['priority'] === 'string' && VALID_PRIORITIES.has(r['priority']) ? r['priority'] : null
          const done = Boolean(r['done'] ?? (state === 'done'))
          const createdAt = safeBigInt(r['created_at'], now)
          const updatedAt = safeBigInt(r['updated_at'], now)
          const completedAt = r['completed_at'] != null ? safeBigInt(r['completed_at'], now) : null
          await tx.query(
            `INSERT INTO daily_todos (
               id, title, notes, state, done, priority, due_date, project_id, parent_id, recur,
               sensitivity, source_doc_path, detail_doc_path, active_session_id, task_id,
               launch_json, meta_json, created_by, completed_at, created_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17::jsonb,$18,$19,$20,$21)
             ON CONFLICT (id) DO UPDATE SET
               title = EXCLUDED.title,
               notes = EXCLUDED.notes,
               state = EXCLUDED.state,
               done = EXCLUDED.done,
               priority = EXCLUDED.priority,
               due_date = EXCLUDED.due_date,
               project_id = EXCLUDED.project_id,
               parent_id = EXCLUDED.parent_id,
               recur = EXCLUDED.recur,
               sensitivity = EXCLUDED.sensitivity,
               source_doc_path = EXCLUDED.source_doc_path,
               detail_doc_path = EXCLUDED.detail_doc_path,
               meta_json = EXCLUDED.meta_json,
               completed_at = EXCLUDED.completed_at,
               updated_at = EXCLUDED.updated_at`,
            [
              r['id'],
              r['title'],
              typeof r['notes'] === 'string' ? r['notes'] : '',
              state,
              done,
              priority,
              typeof r['due_date'] === 'string' ? cleanNoNul(r['due_date']) : null,
              typeof r['project_id'] === 'string' ? cleanNoNul(r['project_id']) : null,
              typeof r['parent_id'] === 'string' ? cleanNoNul(r['parent_id']) : null,
              typeof r['recur'] === 'string' ? cleanNoNul(r['recur']) : null,
              r['sensitivity'],
              typeof r['source_doc_path'] === 'string' ? cleanNoNul(r['source_doc_path']) : null,
              typeof r['detail_doc_path'] === 'string' ? cleanNoNul(r['detail_doc_path']) : null,
              typeof r['active_session_id'] === 'string' ? cleanNoNul(r['active_session_id']) : null,
              typeof r['task_id'] === 'string' ? cleanNoNul(r['task_id']) : null,
              r['launch_json'] != null ? JSON.stringify(r['launch_json']) : null,
              JSON.stringify(r['meta_json'] && typeof r['meta_json'] === 'object' ? r['meta_json'] : {}),
              typeof r['created_by'] === 'string' ? cleanNoNul(r['created_by']) : 'human',
              completedAt,
              createdAt,
              updatedAt,
            ],
          )
          imported.todos++
        }

        const existingTodoIds = new Set(
          (await tx.query<{ id: string }>(`SELECT id FROM daily_todos`)).rows.map((row) => row.id),
        )
        for (const a of validAliases) {
          if (!existingTodoIds.has(a.todo_id)) { skipped.aliases++; continue }
          await tx.query(
            `INSERT INTO daily_todo_aliases (alias_id, todo_id, source_doc_path, created_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (alias_id) DO UPDATE SET todo_id = EXCLUDED.todo_id`,
            [a.alias_id, a.todo_id, a.source_doc_path, a.created_at],
          )
          imported.aliases++
        }

        for (const r of validEvents) {
          const status = typeof r['status'] === 'string' && VALID_EVENT_STATUS.has(r['status']) ? r['status'] : 'confirmed'
          const createdAt = safeBigInt(r['created_at'], now)
          const updatedAt = safeBigInt(r['updated_at'], now)
          const remindMinutes = (r['remind_minutes'] as number | null) ?? null
          const sourceDocPath = typeof r['source_doc_path'] === 'string' ? cleanNoNul(r['source_doc_path']) : null
          const legacyEventId = typeof r['legacy_event_id'] === 'string' ? cleanNoNul(r['legacy_event_id']) : null
          // Reconcile secondary unique index `daily_events_legacy_source_uniq(source_doc_path, legacy_event_id)` on merge.
          let targetId = String(r['id'])
          if (sourceDocPath && legacyEventId) {
            const clash = (await tx.query<{ id: string }>(
              `SELECT id FROM daily_events WHERE source_doc_path = $1 AND legacy_event_id = $2 LIMIT 1`,
              [sourceDocPath, legacyEventId],
            )).rows[0]
            if (clash && clash.id !== targetId) targetId = clash.id
          }
          await tx.query(
            `INSERT INTO daily_events (
               id, title, start_at, end_at, all_day, timezone, location, attendees_json,
               project_id, remind_minutes, status, sensitivity, source_doc_path, legacy_event_id,
               meta_json, created_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17)
             ON CONFLICT (id) DO UPDATE SET
               title = EXCLUDED.title,
               start_at = EXCLUDED.start_at,
               end_at = EXCLUDED.end_at,
               all_day = EXCLUDED.all_day,
               timezone = EXCLUDED.timezone,
               location = EXCLUDED.location,
               attendees_json = EXCLUDED.attendees_json,
               project_id = EXCLUDED.project_id,
               remind_minutes = EXCLUDED.remind_minutes,
               status = EXCLUDED.status,
               sensitivity = EXCLUDED.sensitivity,
               meta_json = EXCLUDED.meta_json,
               updated_at = EXCLUDED.updated_at`,
            [
              targetId,
              r['title'],
              r['start_at'],
              typeof r['end_at'] === 'string' ? cleanNoNul(r['end_at']) : null,
              Boolean(r['all_day']),
              typeof r['timezone'] === 'string' ? cleanNoNul(r['timezone']) : null,
              typeof r['location'] === 'string' ? cleanNoNul(r['location']) : null,
              JSON.stringify(Array.isArray(r['attendees_json']) ? r['attendees_json'] : []),
              typeof r['project_id'] === 'string' ? cleanNoNul(r['project_id']) : null,
              remindMinutes,
              status,
              r['sensitivity'],
              sourceDocPath,
              legacyEventId,
              JSON.stringify(r['meta_json'] && typeof r['meta_json'] === 'object' ? r['meta_json'] : {}),
              createdAt,
              updatedAt,
            ],
          )
          imported.events++
        }

        for (const r of validReminders) {
          const status = typeof r['status'] === 'string' && VALID_REMINDER_STATUS.has(r['status']) ? r['status'] : 'pending'
          const createdAt = safeBigInt(r['created_at'], now)
          const firedAt = r['fired_at'] != null ? safeBigInt(r['fired_at'], now) : null
          const ackAt = r['ack_at'] != null ? safeBigInt(r['ack_at'], now) : null
          await tx.query(
            `INSERT INTO reminders (id, title, body, due_at, status, created_at, fired_at, ack_at, session_id, agent_id, device_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT (id) DO UPDATE SET
               title = EXCLUDED.title,
               body = EXCLUDED.body,
               due_at = EXCLUDED.due_at,
               status = EXCLUDED.status,
               fired_at = EXCLUDED.fired_at,
               ack_at = EXCLUDED.ack_at`,
            [
              r['id'],
              String(r['title']).slice(0, 500),
              typeof r['body'] === 'string' ? r['body'].slice(0, 4000) : '',
              r['due_at'],
              status,
              createdAt,
              firedAt,
              ackAt,
              typeof r['session_id'] === 'string' ? cleanNoNul(r['session_id']) : null,
              typeof r['agent_id'] === 'string' ? cleanNoNul(r['agent_id']) : null,
              typeof r['device_id'] === 'string' ? cleanNoNul(r['device_id']) : null,
            ],
          )
          imported.reminders++
        }

        const existingSourceIds = new Set(
          (await tx.query<{ id: string }>(`SELECT id FROM information_sources`)).rows.map((row) => row.id),
        )
        for (const r of validAccounts) {
          const sourceId = typeof r['source_id'] === 'string' && existingSourceIds.has(r['source_id']) ? r['source_id'] : null
          const direction = r['direction'] === 'pull' ? 'pull' : 'bidirectional'
          const poll = Number.isFinite(Number(r['poll_interval_sec']))
            ? Math.max(30, Math.min(86400, Math.trunc(Number(r['poll_interval_sec']))))
            : 300
          const createdAt = safeBigInt(r['created_at'], now)
          const updatedAt = safeBigInt(r['updated_at'], now)
          const nextUrl = (r['url'] as string | null) ?? null
          const existingAcc = (await tx.query<{ provider: string; url: string | null }>(
            `SELECT provider, url FROM calendar_sync_accounts WHERE id = $1 LIMIT 1`,
            [r['id']],
          )).rows[0]
          const endpointChanged = Boolean(existingAcc && (existingAcc.provider !== r['provider'] || existingAcc.url !== nextUrl))
          if (endpointChanged) {
            // Prevent credential redirection attack: wipe stored secrets whenever URL or provider changes!
            await tx.query(`DELETE FROM daily_oauth_tokens WHERE account_id = $1`, [r['id']])
          }
          // Always force `paused = TRUE` and `status = 'auth_required'` on imported accounts so no unverified
          // bulk sync/push can ever run before explicit user re-authentication & reconciliation.
          await tx.query(
            `INSERT INTO calendar_sync_accounts (
               id, provider, name, url, calendar_id, source_id, direction, push_new_local_events,
               timezone, poll_interval_sec, paused, status, created_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,TRUE,'auth_required',$11,$12)
             ON CONFLICT (id) DO UPDATE SET
               provider = EXCLUDED.provider,
               name = EXCLUDED.name,
               url = EXCLUDED.url,
               calendar_id = EXCLUDED.calendar_id,
               source_id = EXCLUDED.source_id,
               direction = EXCLUDED.direction,
               push_new_local_events = EXCLUDED.push_new_local_events,
               timezone = EXCLUDED.timezone,
               poll_interval_sec = EXCLUDED.poll_interval_sec,
               paused = TRUE,
               status = 'auth_required',
               credentials_enc = CASE WHEN $13::boolean THEN NULL ELSE calendar_sync_accounts.credentials_enc END,
               updated_at = EXCLUDED.updated_at`,
            [
              r['id'],
              r['provider'],
              String(r['name']).slice(0, 200),
              nextUrl,
              typeof r['calendar_id'] === 'string' ? cleanNoNul(r['calendar_id']) : null,
              sourceId,
              direction,
              Boolean(r['push_new_local_events']),
              typeof r['timezone'] === 'string' ? cleanNoNul(r['timezone']) : 'Asia/Shanghai',
              poll,
              createdAt,
              updatedAt,
              endpointChanged,
            ],
          )
          imported.calendarSyncAccounts++
        }

        return { imported, skipped }
      },
      async fullResync() {
        const [todoCount, eventCount, remCount] = await Promise.all([
          db.query<{ c: string }>(`SELECT count(*)::text AS c FROM daily_todos`),
          db.query<{ c: string }>(`SELECT count(*)::text AS c FROM daily_events`),
          db.query<{ c: string }>(`SELECT count(*)::text AS c FROM reminders`),
        ])
        return {
          ok: true as const,
          resynced: {
            todos: Number(todoCount.rows[0]?.c ?? 0),
            events: Number(eventCount.rows[0]?.c ?? 0),
            reminders: Number(remCount.rows[0]?.c ?? 0),
          },
        }
      },
    },
  }
}
