/**
 * Pure model, global search client, privacy guard, and IME helper for the Cmd+K / Ctrl+K Command Palette.
 * Zero React/DOM dependencies so unit tests and `scripts/live-api.mjs` can exercise every rule directly.
 */
import type { Agent, CalEvent, DocNode, Lang, ProjectView, Session, Source, ThemePref, TodoItem } from '../../data/types'
import type { TFn } from '../../lib/i18n'
import type { PageId } from '../../lib/router'
import { hubClient } from '../../lib/api'
import type { HubClient } from '../../lib/api/client'
import type { DocSearchMode } from '../../lib/api/docBackend'
import { isBuiltinWorkerBot } from '../chat/botUi'
import { sessionTitle } from '../chat/sessionTitle'

export type CommandGroup = 'nav' | 'action' | 'project' | 'session' | 'doc' | 'task' | 'todo' | 'event' | 'source'

export interface CommandItem {
  id: string
  group: CommandGroup
  title: string
  subtitle?: string
  badge?: string
  snippet?: string
  /** Higher score ranks earlier within group; `nav` exact match boosts `nav` to top. */
  score: number
  isArchived?: boolean
  sealed?: boolean
  /** Action payload consumed by `CommandPalette.tsx`. */
  exec:
    | { kind: 'nav'; page: PageId; param?: string }
    | { kind: 'action'; action: 'new_chat' | 'capture' | 'today_journal' | 'sync_calendars' | 'toggle_theme' | 'stop_all' }
}

export interface GlobalSearchDocHit {
  path: string
  title: string
  type: string
  zone: 'open' | 'personal' | 'system' | 'sealed'
  revision: number
  lang: 'zh' | 'en'
  snippet: string
  score: number
  matchedBy?: ('vector' | 'fts' | 'substring')[]
  updatedAt: number
  sealed?: boolean
}

export interface GlobalSearchSessionHit {
  id: string
  agentId: string
  deviceId: string | null
  title: string
  state: Session['state']
  privacy: 'normal' | 'private' | 'sensitive'
  lastAt: number
  lastPreview?: string
  matchField: 'title' | 'preview' | 'digest' | 'cwd' | 'agent'
  snippet?: string
}

export interface GlobalSearchTaskHit {
  id: string
  title: string
  state: string
  agentId: string
  deviceId?: string
  updatedAt: number
  snippet?: string
}

export interface GlobalSearchTodoHit {
  id: string
  text: string
  done: boolean
  due?: string
  priority?: 'high' | 'medium' | 'low'
  project?: string
  docPath: string
  line: number
}

export interface GlobalSearchEventHit {
  id: string
  title: string
  start: string
  end: string
  allDay?: boolean
  status: 'pending' | 'confirmed' | 'cancelled'
  docPath: string
  line: number
}

export interface GlobalSearchSourceHit {
  id: string
  name: string
  kind: string
  provider: string
  state: string
}

export interface GlobalSearchProjectHit {
  id: string
  name: string
  slug: string
  description: string
  status: 'active' | 'paused' | 'archived'
  deviceId: string
  deviceName?: string
  rootPath: string
  docPath: string | null
  hasBot: boolean
  botAgentId: string | null
  statusSummary: string
  updatedAt: number
}

export interface GlobalSearchResponse {
  query: string
  docsMode: DocSearchMode
  docsDegradedReason?: string
  docs: GlobalSearchDocHit[]
  sessions: GlobalSearchSessionHit[]
  tasks: GlobalSearchTaskHit[]
  todos: GlobalSearchTodoHit[]
  events: GlobalSearchEventHit[]
  sources: GlobalSearchSourceHit[]
  projects: GlobalSearchProjectHit[]
}

/** True while a CJK/IME composition is active or the browser emits keyCode 229. */
export function isImeComposing(e: {
  isComposing?: boolean
  nativeEvent?: { isComposing?: boolean } | null
  keyCode?: number
}): boolean {
  return Boolean(e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229)
}

export interface ImeGuard {
  onCompositionStart(): void
  onCompositionEnd(): void
  isComposing(): boolean
  /** True when a keydown (ArrowUp/Down/Enter) should be ignored because IME is composing or Safari just fired Enter right after compositionend. */
  shouldBlockKey(e: { key?: string; isComposing?: boolean; nativeEvent?: { isComposing?: boolean } | null; keyCode?: number }): boolean
  /** True when Escape is canceling an active IME candidate window and must not dismiss the palette modal. */
  shouldBlockEscape(e: { key?: string; isComposing?: boolean; nativeEvent?: { isComposing?: boolean } | null; keyCode?: number }): boolean
}

/**
 * Stateful Chinese/CJK IME composition guard handling both standard (`isComposing`/`keyCode === 229`)
 * and Safari/WebKit's quirk where `compositionend` fires immediately before the confirming `keydown(Enter)`.
 */
export function createImeGuard(now: () => number = () => Date.now(), safariEnterGraceMs = 100): ImeGuard {
  let composing = false
  let lastCompositionEndAt = -Infinity
  return {
    onCompositionStart() {
      composing = true
    },
    onCompositionEnd() {
      composing = false
      lastCompositionEndAt = now()
    },
    isComposing() {
      return composing
    },
    shouldBlockKey(e) {
      if (composing || isImeComposing(e)) return true
      if (e.key === 'Enter' && now() - lastCompositionEndAt < safariEnterGraceMs) return true
      return false
    },
    shouldBlockEscape(e) {
      return composing || isImeComposing(e)
    },
  }
}

export interface LatestSearchGate {
  begin(query: string): number
  isCurrent(token: number, query: string): boolean
  reset(): void
}

/** Monotonic request gate preventing out-of-order async search responses from overwriting newer queries. */
export function createLatestSearchGate(): LatestSearchGate {
  let seq = 0
  let activeQuery = ''
  return {
    begin(query: string) {
      seq += 1
      activeQuery = query.trim().toLowerCase()
      return seq
    },
    isCurrent(token: number, query: string) {
      return token === seq && query.trim().toLowerCase() === activeQuery
    },
    reset() {
      seq += 1
      activeQuery = ''
    },
  }
}

/** Privacy guard: never expose or match `lastPreview` when `privacy !== 'normal'`. */
export function safeSessionPreview(s: Pick<Session, 'privacy' | 'lastPreview'>): string | undefined {
  if (s.privacy && s.privacy !== 'normal') return undefined
  return s.lastPreview?.trim() ? s.lastPreview : undefined
}

/** Privacy guard: never expose or match `cwd` when `privacy !== 'normal'`. */
export function safeSessionCwd(s: Pick<Session, 'privacy' | 'cwd'>): string | undefined {
  if (s.privacy && s.privacy !== 'normal') return undefined
  return s.cwd?.trim() ? s.cwd : undefined
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

export function parseGlobalSearchResponse(raw: unknown): GlobalSearchResponse {
  const o = isObj(raw) ? raw : {}
  const docsMode: DocSearchMode = o.docsMode === 'hybrid' || o.docsMode === 'fts' || o.docsMode === 'substring' ? o.docsMode : 'fts'
  const docsDegradedReason = str(o.docsDegradedReason)

  const docs: GlobalSearchDocHit[] = []
  for (const item of arr(o.docs)) {
    if (!isObj(item) || !str(item.path)) continue
    const path = item.path as string
    const isSealed = item.sealed === true || /^sealed(\/|$)/i.test(path)
    const zone = item.zone === 'personal' || item.zone === 'system' || item.zone === 'sealed' ? item.zone : 'open'
    const matchedBy = Array.isArray(item.matchedBy)
      ? item.matchedBy.filter((m): m is 'vector' | 'fts' | 'substring' => m === 'vector' || m === 'fts' || m === 'substring')
      : undefined
    docs.push({
      path,
      title: str(item.title) ?? (path.split('/').pop() || path),
      type: str(item.type) ?? 'note',
      zone,
      revision: num(item.revision) ?? 1,
      lang: item.lang === 'en' ? 'en' : 'zh',
      snippet: isSealed ? '' : (typeof item.snippet === 'string' ? item.snippet : ''),
      score: num(item.score) ?? 0,
      ...(matchedBy && matchedBy.length > 0 ? { matchedBy } : {}),
      updatedAt: num(item.updatedAt) ?? 0,
      ...(isSealed ? { sealed: true } : {}),
    })
  }

  const sessions: GlobalSearchSessionHit[] = []
  for (const item of arr(o.sessions)) {
    if (!isObj(item) || !str(item.id)) continue
    const privacy = item.privacy === 'private' || item.privacy === 'sensitive' ? item.privacy : 'normal'
    const state: Session['state'] =
      item.state === 'running' || item.state === 'waiting_user' || item.state === 'queued' || item.state === 'archived'
        ? item.state
        : 'idle'
    const matchField: GlobalSearchSessionHit['matchField'] =
      item.matchField === 'preview' || item.matchField === 'digest' || item.matchField === 'cwd' || item.matchField === 'agent'
        ? item.matchField
        : 'title'
    sessions.push({
      id: item.id as string,
      agentId: str(item.agentId) ?? '',
      deviceId: str(item.deviceId) ?? null,
      title: typeof item.title === 'string' ? item.title : '',
      state,
      privacy,
      lastAt: num(item.lastAt) ?? 0,
      matchField: privacy === 'normal' ? matchField : (matchField === 'agent' ? 'agent' : 'title'),
      ...(privacy === 'normal' && str(item.lastPreview) ? { lastPreview: item.lastPreview as string } : {}),
      ...(privacy === 'normal' && str(item.snippet) ? { snippet: item.snippet as string } : {}),
    })
  }

  const tasks: GlobalSearchTaskHit[] = []
  for (const item of arr(o.tasks)) {
    if (!isObj(item) || !str(item.id) || !str(item.title)) continue
    tasks.push({
      id: item.id as string,
      title: item.title as string,
      state: str(item.state) ?? 'running',
      agentId: str(item.agentId) ?? 'chief',
      ...(str(item.deviceId) ? { deviceId: item.deviceId as string } : {}),
      updatedAt: num(item.updatedAt) ?? 0,
      ...(str(item.snippet) ? { snippet: item.snippet as string } : {}),
    })
  }

  const todos: GlobalSearchTodoHit[] = []
  for (const item of arr(o.todos)) {
    if (!isObj(item) || !str(item.id) || !str(item.text) || !str(item.docPath)) continue
    todos.push({
      id: item.id as string,
      text: item.text as string,
      done: item.done === true,
      ...(str(item.due) ? { due: item.due as string } : {}),
      ...(item.priority === 'high' || item.priority === 'medium' || item.priority === 'low' ? { priority: item.priority } : {}),
      ...(str(item.project) ? { project: item.project as string } : {}),
      docPath: item.docPath as string,
      line: num(item.line) ?? 1,
    })
  }

  const events: GlobalSearchEventHit[] = []
  for (const item of arr(o.events)) {
    if (!isObj(item) || !str(item.id) || !str(item.title) || !str(item.docPath)) continue
    events.push({
      id: item.id as string,
      title: item.title as string,
      start: typeof item.start === 'string' ? item.start : '',
      end: typeof item.end === 'string' ? item.end : '',
      ...(item.allDay === true ? { allDay: true } : {}),
      status: item.status === 'pending' || item.status === 'cancelled' ? item.status : 'confirmed',
      docPath: item.docPath as string,
      line: num(item.line) ?? 1,
    })
  }

  const sources: GlobalSearchSourceHit[] = []
  for (const item of arr(o.sources)) {
    if (!isObj(item) || !str(item.id) || !str(item.name)) continue
    sources.push({
      id: item.id as string,
      name: item.name as string,
      kind: str(item.kind) ?? 'webhook',
      provider: str(item.provider) ?? '',
      state: str(item.state) ?? 'fresh',
    })
  }

  const projects: GlobalSearchProjectHit[] = []
  for (const item of arr(o.projects)) {
    if (!isObj(item) || !str(item.id) || !str(item.name)) continue
    const status: GlobalSearchProjectHit['status'] =
      item.status === 'paused' || item.status === 'archived' ? item.status : 'active'
    projects.push({
      id: item.id as string,
      name: item.name as string,
      slug: str(item.slug) ?? '',
      description: typeof item.description === 'string' ? item.description : '',
      status,
      deviceId: str(item.deviceId) ?? '',
      ...(str(item.deviceName) ? { deviceName: item.deviceName as string } : {}),
      rootPath: typeof item.rootPath === 'string' ? item.rootPath : '',
      docPath: str(item.docPath) ?? null,
      hasBot: item.hasBot === true || Boolean(str(item.botAgentId)),
      botAgentId: str(item.botAgentId) ?? null,
      statusSummary: typeof item.statusSummary === 'string' ? item.statusSummary : '',
      updatedAt: num(item.updatedAt) ?? 0,
    })
  }

  return {
    query: typeof o.query === 'string' ? o.query : '',
    docsMode,
    ...(docsDegradedReason ? { docsDegradedReason } : {}),
    docs,
    sessions,
    tasks,
    todos,
    events,
    sources,
    projects,
  }
}

export async function globalSearch(
  q: string,
  opts: { limitPerType?: number; includeArchived?: boolean; includeSealed?: boolean; types?: string[]; signal?: AbortSignal } = {},
  client: Pick<HubClient, 'get'> = hubClient,
): Promise<GlobalSearchResponse> {
  const raw = await client.get<unknown>('/api/v1/search/global', {
    query: {
      q,
      ...(opts.limitPerType !== undefined ? { limitPerType: opts.limitPerType } : {}),
      ...(opts.includeArchived !== undefined ? { includeArchived: opts.includeArchived ? 'true' : 'false' } : {}),
      ...(opts.includeSealed !== undefined ? { includeSealed: opts.includeSealed ? 'true' : 'false' } : {}),
      ...(opts.types?.length ? { types: opts.types.join(',') } : {}),
    },
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  return parseGlobalSearchResponse(raw)
}

const NAV_DEFS: { page: PageId; aliases: string[] }[] = [
  { page: 'today', aliases: ['today', 'home', 'workbench', '首页', '今天', '工作台'] },
  { page: 'inbox', aliases: ['inbox', 'triage', 'approvals', '收件箱', '待处理', '审批'] },
  { page: 'chat', aliases: ['chat', 'conversations', 'messages', '对话', '聊天', '会话'] },
  { page: 'calendar', aliases: ['calendar', 'schedule', 'events', 'cal', '日历', '日程'] },
  { page: 'docs', aliases: ['docs', 'documents', 'notes', 'vault', 'markdown', '文档', '知识库', '笔记'] },
  { page: 'sources', aliases: ['sources', 'monitor', 'extract', '信源', '信息源', '监控'] },
  { page: 'console', aliases: ['console', 'agents', 'devices', 'tasks', '控制台', '设备', '任务'] },
  { page: 'settings', aliases: ['settings', 'preferences', 'config', '设置', '偏好', '配置'] },
]

function scoreMatch(queryLower: string, fields: (string | undefined)[]): number {
  if (!queryLower) return 1
  let best = 0
  for (let i = 0; i < fields.length; i++) {
    const raw = fields[i]
    if (!raw) continue
    const lower = raw.toLowerCase().trim()
    if (!lower) continue
    const fieldWeight = i === 0 ? 1 : 0.75
    if (lower === queryLower) best = Math.max(best, 100 * fieldWeight)
    else if (lower.startsWith(queryLower)) best = Math.max(best, 80 * fieldWeight)
    else if (lower.includes(queryLower)) best = Math.max(best, 60 * fieldWeight)
  }
  return best
}

function flattenDocNodes(nodes: DocNode[]): DocNode[] {
  return nodes.flatMap((n) => (n.type === 'folder' ? flattenDocNodes(n.children ?? []) : [n, ...flattenDocNodes(n.children ?? [])]))
}

function extractBodySnippet(body: string, q: string): string | undefined {
  if (!body || !q) return undefined
  const clean = body.replace(/^---[\s\S]*?---\s*/, '').replace(/\s+/g, ' ').trim()
  if (!clean) return undefined
  const idx = clean.toLowerCase().indexOf(q.toLowerCase())
  if (idx < 0) return undefined
  const start = Math.max(0, idx - 28)
  const end = Math.min(clean.length, idx + q.length + 72)
  return (start > 0 ? '…' : '') + clean.slice(start, end) + (end < clean.length ? '…' : '')
}

export interface CommandBuildInput {
  query: string
  lang: Lang
  t: TFn
  live: boolean
  docs: DocNode[]
  documentBodies: Record<string, string>
  sessions: Session[]
  agents: Agent[]
  projects?: ProjectView[]
  todos: TodoItem[]
  events: CalEvent[]
  sources: Source[]
  resolvedTheme: 'light' | 'dark'
  calendarAccountCount?: number
  remote?: GlobalSearchResponse | null
}

export interface CommandBuildResult {
  items: CommandItem[]
  groups: CommandGroup[]
  docsMode?: DocSearchMode
  docsDegradedReason?: string
}

export function buildCommandItems(input: CommandBuildInput): CommandBuildResult {
  const q = input.query.trim()
  const ql = q.toLowerCase()
  const { t } = input
  // Ignore stale remote search responses from an earlier query while the user is still typing.
  const remote =
    input.remote && ql && input.remote.query.trim().toLowerCase() === ql
      ? input.remote
      : null

  // 1. Navigation items
  const navItems: CommandItem[] = []
  for (const def of NAV_DEFS) {
    const label = t(`nav.${def.page}`)
    const sc = scoreMatch(ql, [label, ...def.aliases])
    if (ql && sc === 0) continue
    navItems.push({
      id: `nav:${def.page}`,
      group: 'nav',
      title: t('cmd.goto', { page: label }),
      score: sc,
      exec: { kind: 'nav', page: def.page },
    })
  }
  const mcpLabel = t('mcp.cmd.openMcp')
  const mcpScore = scoreMatch(ql, [
    mcpLabel,
    'mcp', 'apps', 'integrations', 'connectors', 'plugins', 'tools',
    '应用', '插件', '连接', '工具', 'mcp服务',
  ])
  if (!ql || mcpScore > 0) {
    navItems.push({
      id: 'nav:settings:mcp',
      group: 'nav',
      title: t('cmd.goto', { page: mcpLabel }),
      subtitle: t('mcp.cmd.openMcpSub'),
      score: mcpScore,
      exec: { kind: 'nav', page: 'settings', param: 'mcp' },
    })
  }
  const tokensLabel = t('settings.tokens.cmd.open')
  const tokensScore = scoreMatch(ql, [
    tokensLabel,
    'token', 'tokens', 'usage', 'cost', 'analytics', 'quota', 'billing',
    '消耗', '用量', '统计', '每日', '费用', 'token消耗',
  ])
  if (!ql || tokensScore > 0) {
    navItems.push({
      id: 'nav:settings:tokens',
      group: 'nav',
      title: t('cmd.goto', { page: tokensLabel }),
      subtitle: t('settings.tokens.cmd.openSub'),
      score: tokensScore,
      exec: { kind: 'nav', page: 'settings', param: 'tokens' },
    })
  }
  navItems.sort((a, b) => b.score - a.score)

  // 2. Quick Actions
  const busyAgents = input.agents.filter((a) => a.state === 'working' || a.state === 'waiting_user')
  const defaultAgent =
    input.agents.find((a) => !isBuiltinWorkerBot(a) && a.kind === 'super')
    ?? input.agents.find((a) => !isBuiltinWorkerBot(a) && a.state !== 'offline')
    ?? input.agents.find((a) => !isBuiltinWorkerBot(a))

  const actionDefs: {
    id: string
    action: Extract<CommandItem['exec'], { kind: 'action' }>['action']
    title: string
    subtitle?: string
    aliases: string[]
    visible: boolean
  }[] = [
    {
      id: 'action:new-chat',
      action: 'new_chat',
      title: t('cmd.action.newChat'),
      subtitle: defaultAgent ? t('cmd.action.newChatSub', { agent: defaultAgent.name }) : undefined,
      aliases: ['new chat', 'new session', '新建对话', '发起对话', 'chat'],
      visible: true,
    },
    {
      id: 'action:capture',
      action: 'capture',
      title: t('cmd.action.capture'),
      subtitle: t('cmd.action.captureSub'),
      aliases: ['capture', 'quick capture', '快速记录', '随手记', '记一笔'],
      visible: true,
    },
    {
      id: 'action:today-journal',
      action: 'today_journal',
      title: t('cmd.action.todayJournal'),
      subtitle: t('cmd.action.todayJournalSub'),
      aliases: ['journal', 'daily', 'diary', '今日日记', '日记', '复盘'],
      visible: true,
    },
    {
      id: 'action:sync-calendars',
      action: 'sync_calendars',
      title: t('cmd.action.syncCalendars'),
      subtitle: input.live && (input.calendarAccountCount ?? 0) > 0
        ? t('cmd.action.syncCalendarsSub', { n: input.calendarAccountCount ?? 0 })
        : t('cmd.action.syncCalendarsEmpty'),
      aliases: ['sync', 'calendar sync', '同步日历', '外部日历', 'caldav', 'ics', 'feishu'],
      visible: true,
    },
    {
      id: 'action:toggle-theme',
      action: 'toggle_theme',
      title: t('cmd.action.toggleTheme'),
      subtitle: input.resolvedTheme === 'dark' ? t('cmd.action.toggleThemeLight') : t('cmd.action.toggleThemeDark'),
      aliases: ['theme', 'dark', 'light', '主题', '深色', '浅色', '暗黑'],
      visible: true,
    },
    {
      id: 'action:stop-all',
      action: 'stop_all',
      title: t('cmd.stopAll'),
      subtitle: t('cmd.action.stopAllSub', { n: busyAgents.length }),
      aliases: ['stop all', 'abort', '停止', '停止所有', '全部停止'],
      visible: busyAgents.length > 0,
    },
  ]

  const actionItems: CommandItem[] = []
  for (const a of actionDefs) {
    if (!a.visible) continue
    const sc = scoreMatch(ql, [a.title, a.subtitle, ...a.aliases])
    if (ql && sc === 0) continue
    actionItems.push({
      id: a.id,
      group: 'action',
      title: a.title,
      ...(a.subtitle ? { subtitle: a.subtitle } : {}),
      score: sc,
      exec: { kind: 'action', action: a.action },
    })
  }
  actionItems.sort((a, b) => b.score - a.score)

  // 2.5 Projects (local + remote merged by id)
  const localProjectById = new Map((input.projects ?? []).map((p) => [p.id, p]))
  const projectMap = new Map<string, CommandItem>()
  const latestChildSession = (pid: string) =>
    input.sessions
      .filter((s) => s.projectId === pid && s.state !== 'archived')
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]
  const projectNavParam = (pid: string, hasBot: boolean, botSessionId?: string | null): string => {
    if (hasBot && botSessionId) return botSessionId
    const child = latestChildSession(pid)
    if (!hasBot && child) return child.id
    return `project:${pid}`
  }

  for (const p of input.projects ?? []) {
    if (p.status === 'archived') continue
    const sc = scoreMatch(ql, [p.name, p.slug, p.rootPath, p.deviceName, p.statusSummary, p.description])
    if (ql && sc === 0) continue
    const subParts = [p.deviceName ?? p.deviceId, p.rootPath, p.statusSummary || undefined].filter(Boolean)
    projectMap.set(p.id, {
      id: `project:${p.id}`,
      group: 'project',
      title: p.name,
      subtitle: subParts.join(' · '),
      badge: p.hasBot ? t('projects.sidebar.keeper') : t('projects.cmd.plain'),
      score: sc,
      exec: { kind: 'nav', page: 'chat', param: projectNavParam(p.id, p.hasBot, p.botSessionId) },
    })
  }
  if (remote?.projects) {
    for (const r of remote.projects) {
      if (r.status === 'archived') continue
      const existing = projectMap.get(r.id)
      const local = localProjectById.get(r.id)
      const subParts = [r.deviceName ?? r.deviceId, r.rootPath, r.statusSummary || undefined].filter(Boolean)
      projectMap.set(r.id, {
        id: `project:${r.id}`,
        group: 'project',
        title: r.name,
        subtitle: subParts.join(' · '),
        badge: r.hasBot ? t('projects.sidebar.keeper') : t('projects.cmd.plain'),
        score: Math.max(existing?.score ?? 0, 62),
        exec: { kind: 'nav', page: 'chat', param: projectNavParam(r.id, r.hasBot, local?.botSessionId) },
      })
    }
  }
  const projectItems = [...projectMap.values()].sort((a, b) => b.score - a.score).slice(0, ql ? 6 : 4)

  // 3. Sessions (local + remote, with strict privacy !== 'normal' masking)
  const agentMap = new Map(input.agents.map((a) => [a.id, a]))
  const resolveAgentName = (uiOrRawId: string, deviceId?: string | null): string => {
    const uiId = deviceId && !uiOrRawId.includes(':') ? `${deviceId}:${uiOrRawId}` : uiOrRawId
    return agentMap.get(uiId)?.name ?? agentMap.get(uiOrRawId)?.name ?? uiOrRawId
  }

  const sessionMap = new Map<string, CommandItem>()
  for (const s of input.sessions) {
    if (s.state === 'archived') continue
    const ag = agentMap.get(s.agentId)
    if (ag && isBuiltinWorkerBot(ag)) continue
    if (s.agentId === 'ag_reporter') continue
    const title = sessionTitle(s.title, t)
    const agentName = ag?.name ?? s.agentId
    const isPrivate = Boolean(s.privacy && s.privacy !== 'normal')
    const preview = safeSessionPreview(s)
    const cwd = safeSessionCwd(s)
    const sc = scoreMatch(ql, isPrivate ? [title, agentName] : [title, agentName, cwd, preview])
    if (ql && sc === 0) continue
    const subParts = [agentName]
    if (isPrivate) subParts.push(t('inbox.extract.confirm.privateTitle'))
    else if (preview) subParts.push(preview)
    else if (cwd) subParts.push(cwd)
    sessionMap.set(s.id, {
      id: `session:${s.id}`,
      group: 'session',
      title,
      subtitle: subParts.join(' · '),
      score: sc,
      exec: { kind: 'nav', page: 'chat', param: s.id },
    })
  }

  if (remote) {
    for (const r of remote.sessions) {
      const isPrivate = r.privacy !== 'normal'
      const title = sessionTitle(r.title, t)
      const agentName = resolveAgentName(r.agentId, r.deviceId)
      const safePrev = isPrivate ? undefined : (r.lastPreview?.trim() || undefined)
      const safeSnip = isPrivate ? undefined : (r.snippet?.trim() || undefined)
      const subParts = [agentName]
      if (isPrivate) subParts.push(t('inbox.extract.confirm.privateTitle'))
      else if (safeSnip) subParts.push(safeSnip)
      else if (safePrev) subParts.push(safePrev)
      const existing = sessionMap.get(r.id)
      sessionMap.set(r.id, {
        id: `session:${r.id}`,
        group: 'session',
        title,
        subtitle: subParts.join(' · '),
        ...(safeSnip && !isPrivate ? { snippet: safeSnip } : {}),
        ...(r.state === 'archived' ? { isArchived: true, badge: t('cmd.archived') } : {}),
        score: Math.max(existing?.score ?? 0, 55),
        exec: { kind: 'nav', page: 'chat', param: r.id },
      })
    }
  }
  const sessionItems = [...sessionMap.values()].sort((a, b) => b.score - a.score).slice(0, ql ? 8 : 5)

  // 4. Docs (local + remote merged by path)
  const isSealedPath = (p?: string) => Boolean(p && /^sealed(\/|$)/i.test(p))
  const docFiles = flattenDocNodes(input.docs)
  const includeGuides = ql.includes('agents') || ql.includes('/')
  const docMap = new Map<string, CommandItem>()
  for (const d of docFiles) {
    if (d.zone === 'sealed' || isSealedPath(d.path)) continue
    if ((d.path === 'AGENTS.md' || d.path.endsWith('/AGENTS.md')) && !includeGuides) continue
    const body = input.documentBodies[d.path] ?? ''
    const sc = scoreMatch(ql, [d.title, d.path, ql ? extractBodySnippet(body, q) : undefined])
    if (ql && sc === 0) continue
    const snippet = ql ? extractBodySnippet(body, q) : undefined
    docMap.set(d.path, {
      id: `doc:${d.path}`,
      group: 'doc',
      title: d.title,
      subtitle: d.path,
      ...(snippet ? { snippet } : {}),
      score: sc,
      exec: { kind: 'nav', page: 'docs', param: d.path },
    })
  }
  if (remote) {
    for (const h of remote.docs) {
      if ((h.path === 'AGENTS.md' || h.path.endsWith('/AGENTS.md')) && !includeGuides) continue
      const existing = docMap.get(h.path)
      const isSealed = h.sealed === true || h.zone === 'sealed' || isSealedPath(h.path)
      docMap.set(h.path, {
        id: `doc:${h.path}`,
        group: 'doc',
        title: h.title || existing?.title || h.path,
        subtitle: h.path,
        ...(!isSealed && h.snippet ? { snippet: h.snippet } : {}),
        ...(isSealed ? { sealed: true, badge: t('cmd.sealed') } : {}),
        score: Math.max(existing?.score ?? 0, 50 + Math.min(40, h.score * 20)),
        exec: { kind: 'nav', page: 'docs', param: h.path },
      })
    }
  }
  const docItems = [...docMap.values()].sort((a, b) => b.score - a.score).slice(0, ql ? 10 : 5)

  // 5. Platform Tasks (when searching)
  const taskItems: CommandItem[] = []
  if (ql && remote) {
    for (const tk of remote.tasks) {
      taskItems.push({
        id: `task:${tk.id}`,
        group: 'task',
        title: tk.title,
        subtitle: resolveAgentName(tk.agentId, tk.deviceId),
        badge: tk.state,
        ...(tk.snippet ? { snippet: tk.snippet } : {}),
        score: 50,
        exec: { kind: 'nav', page: 'console' },
      })
    }
  }

  // 6. Todos (local + remote deduped by id; never expose sealed/ todos)
  const todoMap = new Map<string, CommandItem>()
  if (ql) {
    for (const td of input.todos) {
      if (isSealedPath(td.doc?.path)) continue
      const sc = scoreMatch(ql, [td.text, td.project, td.doc?.path, td.due])
      if (sc === 0) continue
      todoMap.set(td.id, {
        id: `todo:${td.id}`,
        group: 'todo',
        title: td.text,
        subtitle: [td.project, td.due, td.doc?.path].filter(Boolean).join(' · ') || 'inbox/tasks',
        ...(td.done ? { badge: t('common.done') } : {}),
        score: sc + (td.done ? 0 : 10),
        exec: { kind: 'nav', page: 'docs', param: td.doc?.path ?? 'inbox/tasks' },
      })
    }
    if (remote) {
      for (const td of remote.todos) {
        if (todoMap.has(td.id) || isSealedPath(td.docPath)) continue
        todoMap.set(td.id, {
          id: `todo:${td.id}`,
          group: 'todo',
          title: td.text,
          subtitle: [td.project, td.due, td.docPath].filter(Boolean).join(' · '),
          ...(td.done ? { badge: t('common.done') } : {}),
          score: 55 + (td.done ? 0 : 10),
          exec: { kind: 'nav', page: 'docs', param: td.docPath },
        })
      }
    }
  }
  const todoItems = [...todoMap.values()].sort((a, b) => b.score - a.score).slice(0, 6)

  // 7. Calendar Events (local + remote deduped by id; never expose sealed/ events)
  const eventMap = new Map<string, CommandItem>()
  if (ql) {
    for (const ev of input.events) {
      if (ev.status === 'cancelled' || isSealedPath(ev.doc?.path)) continue
      const sc = scoreMatch(ql, [ev.title, ev.location, ev.project, ev.start])
      if (sc === 0) continue
      eventMap.set(ev.id, {
        id: `event:${ev.id}`,
        group: 'event',
        title: ev.title,
        subtitle: [ev.start.slice(0, 16).replace('T', ' '), ev.location].filter(Boolean).join(' · '),
        score: sc,
        exec: { kind: 'nav', page: 'calendar', param: ev.id },
      })
    }
    if (remote) {
      for (const ev of remote.events) {
        if (ev.status === 'cancelled' || eventMap.has(ev.id) || isSealedPath(ev.docPath)) continue
        eventMap.set(ev.id, {
          id: `event:${ev.id}`,
          group: 'event',
          title: ev.title,
          subtitle: ev.start.slice(0, 16).replace('T', ' '),
          score: 50,
          exec: { kind: 'nav', page: 'calendar', param: ev.id },
        })
      }
    }
  }
  const eventItems = [...eventMap.values()].sort((a, b) => b.score - a.score).slice(0, 6)

  // 8. Information Sources (local + remote deduped by id, ALWAYS routing to `sources` page, never `/monitor`)
  const sourceMap = new Map<string, CommandItem>()
  if (ql) {
    for (const src of input.sources) {
      const sc = scoreMatch(ql, [src.name, src.kind, src.id])
      if (sc === 0) continue
      sourceMap.set(src.id, {
        id: `source:${src.id}`,
        group: 'source',
        title: src.name,
        subtitle: src.kind,
        badge: src.state,
        score: sc,
        exec: { kind: 'nav', page: 'sources', param: src.id },
      })
    }
    if (remote) {
      for (const src of remote.sources) {
        if (sourceMap.has(src.id)) continue
        sourceMap.set(src.id, {
          id: `source:${src.id}`,
          group: 'source',
          title: src.name,
          subtitle: `${src.provider} · ${src.kind}`,
          badge: src.state,
          score: 50,
          exec: { kind: 'nav', page: 'sources', param: src.id },
        })
      }
    }
  }
  const sourceItems = [...sourceMap.values()].sort((a, b) => b.score - a.score).slice(0, 6)

  // Group ordering: when query strongly matches a navigation page (e.g. '日历' -> calendar), put `nav` first so Enter opens it immediately.
  const navTopScore = navItems[0]?.score ?? 0
  const groupOrder: CommandGroup[] = !ql
    ? ['action', 'nav', 'project', 'session', 'doc']
    : navTopScore >= 80
      ? ['nav', 'action', 'project', 'session', 'doc', 'task', 'todo', 'event', 'source']
      : ['action', 'nav', 'project', 'session', 'doc', 'task', 'todo', 'event', 'source']

  const buckets: Record<CommandGroup, CommandItem[]> = {
    action: actionItems,
    nav: navItems,
    project: projectItems,
    session: sessionItems,
    doc: docItems,
    task: taskItems,
    todo: todoItems,
    event: eventItems,
    source: sourceItems,
  }

  const items: CommandItem[] = []
  const groups: CommandGroup[] = []
  for (const g of groupOrder) {
    if (buckets[g].length > 0) {
      groups.push(g)
      items.push(...buckets[g])
    }
  }

  return {
    items,
    groups,
    ...(remote ? { docsMode: remote.docsMode, ...(remote.docsDegradedReason ? { docsDegradedReason: remote.docsDegradedReason } : {}) } : {}),
  }
}

export function cycleTheme(current: ThemePref, resolved: 'light' | 'dark'): 'light' | 'dark' {
  if (current === 'dark') return 'light'
  if (current === 'light') return 'dark'
  return resolved === 'dark' ? 'light' : 'dark'
}
