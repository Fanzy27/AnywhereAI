/**
 * Mobile Home Screen Widgets — shared data model, snapshot builder, deep-link router,
 * health/permission diagnostics, and Capacitor native bridge (`AnywhereWidget`).
 *
 * Pure helpers (`normalizeWidgetConfig`, `extractWidgetProjects`, `buildWidgetSnapshot`,
 * `resolveWidgetDeepLink`, `evaluateWidgetHealth`) have zero React dependencies and are
 * unit-tested in `web/test/mobile-widgets.test.ts`.
 *
 * Security & privacy:
 *  - Hub credentials are only handed to the local native plugin on Capacitor mobile
 *    (Android MODE_PRIVATE SharedPreferences / iOS App Group container), never to third-party services.
 *  - Snapshots stored on device never include the bearer token; disconnecting immediately wipes native credentials.
 */
import { useSyncExternalStore } from 'react'
import type { CalEvent, DocNode, InboxItem, Lang, ThemePref, TodoItem } from '../data/types'
import type { HubConfig } from './api/hub'
import { nativePlatform } from './native'

export type WidgetCategory = 'todos' | 'inbox' | 'schedule'
export const WIDGET_CATEGORIES: readonly WidgetCategory[] = ['todos', 'inbox', 'schedule']

export type WidgetScheduleDays = 1 | 3 | 7
export type WidgetMaxItems = 5 | 8 | 12
export type WidgetRefreshMinutes = 0 | 15 | 30 | 60

export interface WidgetConfig {
  version: 1
  /** False until the user saves through the first-time widget setup interface. */
  configured: boolean
  /** True when the user explicitly dismissed the first-time setup nudge card. */
  promptDismissed: boolean
  /** Categories enabled for Home Screen widgets (at least one when configured). */
  enabledCategories: WidgetCategory[]
  /** Primary category highlighted in previews and default widget picker. */
  defaultCategory: WidgetCategory
  /** Empty string = all projects; otherwise project doc path (e.g. `projects/anywhereai`) or title. */
  projectFilter: string
  /** Display label for the active project filter. */
  projectFilterLabel: string
  /** How many days ahead the Schedule widget displays (1 = today, 3 = next 3 days, 7 = next 7 days). */
  scheduleDays: WidgetScheduleDays
  /** Maximum rows rendered inside each widget list. */
  maxItems: WidgetMaxItems
  /** Native OS background periodic refresh cadence (0 = manual / app-only). */
  refreshIntervalMinutes: WidgetRefreshMinutes
  /** Include overdue open todos at the top of the Todos widget. */
  includeOverdueTodos: boolean
}

export const DEFAULT_WIDGET_CONFIG: WidgetConfig = {
  version: 1,
  configured: false,
  promptDismissed: false,
  enabledCategories: ['todos', 'inbox', 'schedule'],
  defaultCategory: 'todos',
  projectFilter: '',
  projectFilterLabel: '',
  scheduleDays: 3,
  maxItems: 8,
  refreshIntervalMinutes: 30,
  includeOverdueTodos: true,
}

export interface WidgetTodoEntry {
  id: string
  text: string
  due?: string
  overdue?: boolean
  priority?: 'high' | 'medium' | 'low'
  project?: string
  projectPath?: string
  docPath: string
  by?: 'human' | 'agent'
  state?: string
  deepLink: string
}

export interface WidgetInboxEntry {
  id: string
  kind: string
  urgency: 'blocking' | 'pending' | 'fyi'
  title: string
  subtitle?: string
  source?: string
  createdAt?: string
  deepLink: string
}

export interface WidgetEventEntry {
  id: string
  title: string
  start: string
  end: string
  allDay?: boolean
  ongoing?: boolean
  location?: string
  project?: string
  status?: string
  deepLink: string
}

export interface WidgetProjectOption {
  path: string
  title: string
}

export type WidgetRefreshSource = 'app' | 'background' | 'manual'

export interface WidgetSnapshot {
  version: 1
  mode: 'live' | 'disconnected'
  generatedAt: number
  source: WidgetRefreshSource
  lang: Lang
  theme: ThemePref
  hubOrigin?: string
  todos: WidgetTodoEntry[]
  todosTotalOpen: number
  inbox: WidgetInboxEntry[]
  inboxBlockingCount: number
  inboxTotalCount: number
  events: WidgetEventEntry[]
  eventsTotalCount: number
  projects: WidgetProjectOption[]
  lastErrorCode?: string
  lastErrorMessage?: string
  lastErrorAt?: number
}

export interface WidgetPinnedCounts {
  todos: number
  inbox: number
  schedule: number
  total: number
}

export interface WidgetPlatformStatus {
  platform: 'macos' | 'windows' | 'linux' | 'android' | 'ios' | 'web'
  supported: boolean
  bridgeAvailable: boolean
  pinSupported: boolean
  appGroupAvailable: boolean
  pinnedCounts: WidgetPinnedCounts
  backgroundRestricted: boolean
  ignoringBatteryOptimizations: boolean
  notificationsEnabled: boolean
  hasCredentials: boolean
  configured: boolean
  lastSyncAt: number | null
  lastRefreshSource: WidgetRefreshSource | null
  lastErrorCode: string | null
  lastErrorMessage: string | null
  lastErrorAt: number | null
  refreshIntervalMinutes: number
}

export interface WidgetPinResult {
  ok: boolean
  status: 'requested' | 'unsupported_os' | 'unsupported_launcher' | 'ios_manual_add' | 'denied' | 'unavailable'
  message?: string
}

export interface WidgetRefreshResult {
  ok: boolean
  code?: string
  message?: string
  syncedAt?: number
  counts?: { todos: number; inbox: number; events: number }
}

export type WidgetDiagnosticCode =
  | 'unsupported_platform'
  | 'bridge_unavailable'
  | 'app_group_unavailable'
  | 'disconnected'
  | 'permission_auth_denied'
  | 'permission_background_restricted'
  | 'battery_optimized'
  | 'pin_unsupported'
  | 'refresh_failed'

export interface WidgetDiagnostic {
  code: WidgetDiagnosticCode
  tone: 'danger' | 'warn' | 'info'
  errorCode?: string
  detail?: string
}

export interface WidgetHealthReport {
  diagnostics: WidgetDiagnostic[]
  emptyByCategory: Record<WidgetCategory, 'none' | 'disconnected' | 'filtered_empty' | 'empty'>
}

const CONFIG_KEY = 'aa.mobileWidgets.v1'
const CONFIG_EVT = 'aa:widget-config-changed'

const SCHEDULE_DAYS_SET = new Set<number>([1, 3, 7])
const MAX_ITEMS_SET = new Set<number>([5, 8, 12])
const REFRESH_SET = new Set<number>([0, 15, 30, 60])

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

export function normalizeWidgetConfig(raw: unknown): WidgetConfig {
  if (!isObj(raw)) return { ...DEFAULT_WIDGET_CONFIG, enabledCategories: [...DEFAULT_WIDGET_CONFIG.enabledCategories] }
  const catsRaw = Array.isArray(raw.enabledCategories) ? raw.enabledCategories : DEFAULT_WIDGET_CONFIG.enabledCategories
  const enabled: WidgetCategory[] = []
  for (const c of catsRaw) {
    if ((c === 'todos' || c === 'inbox' || c === 'schedule') && !enabled.includes(c)) enabled.push(c)
  }
  const enabledCategories: WidgetCategory[] = enabled.length > 0 ? enabled : ['todos']
  const defaultRaw = raw.defaultCategory
  const defaultCategory: WidgetCategory =
    (defaultRaw === 'todos' || defaultRaw === 'inbox' || defaultRaw === 'schedule') && enabledCategories.includes(defaultRaw)
      ? defaultRaw
      : enabledCategories[0]
  const scheduleDays = SCHEDULE_DAYS_SET.has(Number(raw.scheduleDays))
    ? (Number(raw.scheduleDays) as WidgetScheduleDays)
    : DEFAULT_WIDGET_CONFIG.scheduleDays
  const maxItems = MAX_ITEMS_SET.has(Number(raw.maxItems))
    ? (Number(raw.maxItems) as WidgetMaxItems)
    : DEFAULT_WIDGET_CONFIG.maxItems
  const refreshIntervalMinutes = REFRESH_SET.has(Number(raw.refreshIntervalMinutes))
    ? (Number(raw.refreshIntervalMinutes) as WidgetRefreshMinutes)
    : DEFAULT_WIDGET_CONFIG.refreshIntervalMinutes
  const projectFilter = typeof raw.projectFilter === 'string' ? raw.projectFilter.trim() : ''
  const projectFilterLabel = typeof raw.projectFilterLabel === 'string' ? raw.projectFilterLabel.trim() : ''
  return {
    version: 1,
    configured: raw.configured === true,
    promptDismissed: raw.promptDismissed === true,
    enabledCategories,
    defaultCategory,
    projectFilter,
    projectFilterLabel: projectFilter ? (projectFilterLabel || projectFilter) : '',
    scheduleDays,
    maxItems,
    refreshIntervalMinutes,
    includeOverdueTodos: raw.includeOverdueTodos !== false,
  }
}

let cachedConfigRaw: string | null | undefined
let cachedConfigValue: WidgetConfig = DEFAULT_WIDGET_CONFIG

export function loadWidgetConfig(): WidgetConfig {
  let raw: string | null = null
  try {
    raw = typeof localStorage !== 'undefined' ? localStorage.getItem(CONFIG_KEY) : null
  } catch {
    raw = null
  }
  if (cachedConfigRaw === raw) return cachedConfigValue
  cachedConfigRaw = raw
  if (!raw) {
    cachedConfigValue = normalizeWidgetConfig(null)
    return cachedConfigValue
  }
  try {
    cachedConfigValue = normalizeWidgetConfig(JSON.parse(raw))
  } catch {
    cachedConfigValue = normalizeWidgetConfig(null)
  }
  return cachedConfigValue
}

export function saveWidgetConfig(patch: Partial<WidgetConfig>): WidgetConfig {
  const next = normalizeWidgetConfig({ ...loadWidgetConfig(), ...patch })
  const raw = JSON.stringify(next)
  cachedConfigRaw = raw
  cachedConfigValue = next
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(CONFIG_KEY, raw)
  } catch { /* private mode / quota: keep in memory */ }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CONFIG_EVT))
  return next
}

export function resetWidgetConfig(): WidgetConfig {
  const next = normalizeWidgetConfig(null)
  const raw = JSON.stringify(next)
  cachedConfigRaw = raw
  cachedConfigValue = next
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(CONFIG_KEY)
  } catch { /* ignore */ }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CONFIG_EVT))
  return next
}

function subscribeConfig(cb: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const on = (e: Event) => {
    if (e.type === CONFIG_EVT || (e as StorageEvent).key === CONFIG_KEY) {
      cachedConfigRaw = undefined
      cb()
    }
  }
  window.addEventListener(CONFIG_EVT, on)
  window.addEventListener('storage', on)
  return () => {
    window.removeEventListener(CONFIG_EVT, on)
    window.removeEventListener('storage', on)
  }
}

export function useWidgetConfig(): WidgetConfig {
  return useSyncExternalStore(subscribeConfig, loadWidgetConfig, () => DEFAULT_WIDGET_CONFIG)
}

/* ---------------- project extraction & snapshot builder ---------------- */

const pad2 = (n: number) => String(n).padStart(2, '0')

function localYmd(d: Date, offsetDays = 0): string {
  const copy = new Date(d.getFullYear(), d.getMonth(), d.getDate() + offsetDays)
  return `${copy.getFullYear()}-${pad2(copy.getMonth() + 1)}-${pad2(copy.getDate())}`
}

function localNowIso(d: Date): string {
  return `${localYmd(d, 0)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:00`
}

function flatDocs(nodes: readonly DocNode[]): DocNode[] {
  const out: DocNode[] = []
  const visit = (list: readonly DocNode[]) => {
    for (const n of list) {
      out.push(n)
      if (n.children?.length) visit(n.children)
    }
  }
  visit(nodes)
  return out
}

function frontmatterType(md: string | undefined): string | undefined {
  return md?.match(/^---\r?\n[\s\S]*?^type:\s*([\w-]+)/m)?.[1]
}

function markdownHeadingTitle(md: string | undefined, fallbackPath: string): string {
  const m = md?.match(/^#\s+(.+?)\s*$/m)
  return m?.[1]?.trim() || fallbackPath.split('/').pop() || fallbackPath
}

/** Extract real project options from docs tree + bodies, excluding sealed documents. */
export function extractWidgetProjects(
  docs: readonly DocNode[],
  documentBodies: Record<string, string>,
): WidgetProjectOption[] {
  const map = new Map<string, WidgetProjectOption>()
  for (const node of flatDocs(docs)) {
    if (node.type === 'folder' || node.path.startsWith('sealed/')) continue
    const body = documentBodies[node.path]
    const type = node.type || frontmatterType(body)
    if (type !== 'project') continue
    const title = node.title?.trim() || markdownHeadingTitle(body, node.path)
    map.set(node.path, { path: node.path, title })
  }
  for (const [path, body] of Object.entries(documentBodies)) {
    if (path.startsWith('sealed/') || map.has(path)) continue
    if (frontmatterType(body) !== 'project') continue
    map.set(path, { path, title: markdownHeadingTitle(body, path) })
  }
  return [...map.values()].sort((a, b) => a.title.localeCompare(b.title))
}

function matchesProjectFilter(
  filterRaw: string,
  filterLabel: string,
  item: { project?: string; projectPath?: string; projectAncestors?: string[]; docPath?: string },
): boolean {
  const filter = filterRaw.trim().toLowerCase()
  if (!filter) return true
  const label = filterLabel.trim().toLowerCase()
  const pPath = item.projectPath?.trim().toLowerCase() ?? ''
  const pName = item.project?.trim().toLowerCase() ?? ''
  const docPath = item.docPath?.trim().toLowerCase() ?? ''
  if (pPath && (pPath === filter || pPath.startsWith(`${filter}/`))) return true
  if (item.projectAncestors?.some((anc) => anc.trim().toLowerCase() === filter)) return true
  if (docPath && (docPath === filter || docPath.startsWith(`${filter}/`))) return true
  if (pName && (pName === filter || (label && pName === label))) return true
  const slug = filter.split('/').pop() ?? ''
  if (slug && pName === slug) return true
  return false
}

const PRIO_RANK: Record<string, number> = { high: 0, medium: 1, low: 2 }

export function buildWidgetSnapshot(input: {
  todos: readonly TodoItem[]
  events: readonly CalEvent[]
  inbox: readonly InboxItem[]
  docs: readonly DocNode[]
  documentBodies: Record<string, string>
  config: WidgetConfig
  live: boolean
  lang: Lang
  theme: ThemePref
  hubUrl?: string
  now?: Date
  source?: WidgetRefreshSource
}): WidgetSnapshot {
  const now = input.now ?? new Date()
  const today = localYmd(now, 0)
  const lastDay = localYmd(now, Math.max(0, input.config.scheduleDays - 1))
  const nowIso = localNowIso(now)
  const projects = extractWidgetProjects(input.docs, input.documentBodies)
  const filter = input.config.projectFilter
  const filterLabel =
    projects.find((p) => p.path === filter)?.title || input.config.projectFilterLabel || filter

  let hubOrigin: string | undefined
  if (input.hubUrl) {
    try { hubOrigin = new URL(input.hubUrl).origin } catch { hubOrigin = input.hubUrl }
  }

  // 1. Todos (real vault todos matching WidgetTodos ordering + project/overdue filter)
  const openTodos = input.todos
    .filter((t) => {
      if (t.done) return false
      if (!input.config.includeOverdueTodos && t.due && t.due < today) return false
      if (!matchesProjectFilter(filter, filterLabel, {
        project: t.project,
        projectPath: t.projectPath,
        projectAncestors: t.projectAncestors,
        docPath: t.doc?.path,
      })) return false
      return true
    })
    .sort((a, b) => {
      const ad = a.due ?? '9999-99-99'
      const bd = b.due ?? '9999-99-99'
      if (ad !== bd) return ad < bd ? -1 : 1
      return (PRIO_RANK[a.priority ?? 'low'] ?? 2) - (PRIO_RANK[b.priority ?? 'low'] ?? 2)
    })

  const todos: WidgetTodoEntry[] = openTodos.slice(0, input.config.maxItems).map((t) => {
    const docPath = t.doc?.path || 'inbox/tasks'
    return {
      id: t.id,
      text: t.text,
      ...(t.due ? { due: t.due, overdue: t.due < today } : {}),
      ...(t.priority ? { priority: t.priority } : {}),
      ...(t.project ? { project: t.project } : {}),
      ...(t.projectPath ? { projectPath: t.projectPath } : {}),
      docPath,
      by: t.by,
      ...(t.state ? { state: t.state } : {}),
      deepLink: `anywhereai://open?page=today&param=board&todo=${encodeURIComponent(t.id)}`,
    }
  })

  // 2. Inbox (blocking first, then pending, then fyi; newest first inside each tier)
  const URGENCY_RANK: Record<string, number> = { blocking: 0, pending: 1, fyi: 2 }
  const sortedInbox = [...input.inbox].sort((a, b) => {
    const ua = URGENCY_RANK[a.urgency] ?? 1
    const ub = URGENCY_RANK[b.urgency] ?? 1
    if (ua !== ub) return ua - ub
    return (b.createdAt || '').localeCompare(a.createdAt || '')
  })
  const inboxBlockingCount = sortedInbox.filter((i) => i.urgency === 'blocking').length
  const inbox: WidgetInboxEntry[] = sortedInbox.slice(0, input.config.maxItems).map((item) => ({
    id: item.id,
    kind: item.kind,
    urgency: item.urgency,
    title: item.title,
    ...(item.why ? { subtitle: item.why } : {}),
    ...(item.source?.source ? { source: item.source.source } : {}),
    ...(item.createdAt ? { createdAt: item.createdAt } : {}),
    deepLink: 'anywhereai://open?page=inbox',
  }))

  // 3. Schedule / Calendar events (matching WidgetSchedule window + project filter)
  const matchedEvents = input.events
    .filter((e) => {
      if (e.status === 'cancelled') return false
      const startDay = e.start.slice(0, 10)
      const endDay = (e.end || e.start).slice(0, 10)
      if (endDay < today || startDay > lastDay) return false
      if (!matchesProjectFilter(filter, filterLabel, {
        project: e.project,
        docPath: e.doc?.path,
      })) return false
      return true
    })
    .sort((a, b) => {
      const da = a.start.slice(0, 10)
      const db = b.start.slice(0, 10)
      if (da !== db) return da.localeCompare(db)
      if (Boolean(a.allDay) !== Boolean(b.allDay)) return a.allDay ? -1 : 1
      return a.start.localeCompare(b.start)
    })

  const events: WidgetEventEntry[] = matchedEvents.slice(0, input.config.maxItems).map((e) => ({
    id: e.id,
    title: e.title,
    start: e.start,
    end: e.end,
    ...(e.allDay ? { allDay: true } : {}),
    ...(!e.allDay && e.start <= nowIso && e.end > nowIso ? { ongoing: true } : {}),
    ...(e.location ? { location: e.location } : {}),
    ...(e.project ? { project: e.project } : {}),
    status: e.status,
    deepLink: `anywhereai://open?page=calendar&param=${encodeURIComponent(e.id)}`,
  }))

  return {
    version: 1,
    mode: input.live ? 'live' : 'disconnected',
    generatedAt: now.getTime(),
    source: input.source ?? 'app',
    lang: input.lang,
    theme: input.theme,
    ...(hubOrigin ? { hubOrigin } : {}),
    todos,
    todosTotalOpen: openTodos.length,
    inbox,
    inboxBlockingCount,
    inboxTotalCount: sortedInbox.length,
    events,
    eventsTotalCount: matchedEvents.length,
    projects,
  }
}

/* ---------------- deep-link router ---------------- */

const ALLOWED_DEEP_PAGES = new Set(['today', 'inbox', 'chat', 'calendar', 'docs', 'sources', 'settings'])

/**
 * Parse a widget tap deep link (`anywhereai://open?page=inbox` or `anywhereai://open?page=docs&param=inbox%2Ftasks`)
 * into a safe internal hash route (`#/inbox`, `#/docs/inbox/tasks`). Returns null for unrelated URLs.
 */
export function resolveWidgetDeepLink(rawUrl: string): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== 'anywhereai:' || parsed.hostname.toLowerCase() !== 'open') return null
  const page = (parsed.searchParams.get('page') || '').trim().toLowerCase()
  if (!ALLOWED_DEEP_PAGES.has(page)) return null
  const param = (parsed.searchParams.get('param') || '').trim()
  const todoId = (parsed.searchParams.get('todo') || '').trim()
  const qs = todoId ? `?todo=${encodeURIComponent(todoId)}` : ''
  if (!param) return `#/${page}${qs}`
  if (page === 'docs') {
    const clean = param.replace(/^\/+|\/+$/g, '')
    return clean ? `#/docs/${clean.split('/').map(encodeURIComponent).join('/')}${qs}` : `#/docs${qs}`
  }
  return `#/${page}/${encodeURIComponent(param)}${qs}`
}

/* ---------------- health / permission / failure diagnostics ---------------- */

const AUTH_ERROR_CODES = new Set(['E_UNAUTHENTICATED', 'E_TOKEN_REVOKED', 'E_FORBIDDEN'])

export function evaluateWidgetHealth(input: {
  platform: WidgetPlatformStatus['platform']
  live: boolean
  status: WidgetPlatformStatus | null
  config: WidgetConfig
  snapshot: WidgetSnapshot
}): WidgetHealthReport {
  const diagnostics: WidgetDiagnostic[] = []
  const isMobileOs = input.platform === 'android' || input.platform === 'ios'

  if (!isMobileOs) {
    diagnostics.push({ code: 'unsupported_platform', tone: 'info' })
  } else if (input.status && !input.status.bridgeAvailable) {
    diagnostics.push({ code: 'bridge_unavailable', tone: 'warn' })
  } else if (input.platform === 'ios' && input.status && !input.status.appGroupAvailable) {
    diagnostics.push({ code: 'app_group_unavailable', tone: 'warn' })
  }

  if (!input.live) {
    diagnostics.push({ code: 'disconnected', tone: 'warn' })
  }

  const errCode = input.status?.lastErrorCode || input.snapshot.lastErrorCode || null
  const errMsg = input.status?.lastErrorMessage || input.snapshot.lastErrorMessage || undefined
  if (errCode && AUTH_ERROR_CODES.has(errCode)) {
    diagnostics.push({ code: 'permission_auth_denied', tone: 'danger', errorCode: errCode, detail: errMsg })
  } else if (errCode) {
    diagnostics.push({ code: 'refresh_failed', tone: 'danger', errorCode: errCode, detail: errMsg })
  }

  if (input.platform === 'android' && input.status?.bridgeAvailable) {
    if (input.status.backgroundRestricted) {
      diagnostics.push({ code: 'permission_background_restricted', tone: 'warn' })
    } else if (!input.status.ignoringBatteryOptimizations && input.config.refreshIntervalMinutes > 0) {
      diagnostics.push({ code: 'battery_optimized', tone: 'info' })
    }
    if (!input.status.pinSupported) {
      diagnostics.push({ code: 'pin_unsupported', tone: 'info' })
    }
  }

  const filtered = Boolean(input.config.projectFilter)
  const emptyOf = (count: number, filterable: boolean): 'none' | 'disconnected' | 'filtered_empty' | 'empty' => {
    if (!input.live) return 'disconnected'
    if (count > 0) return 'none'
    return filterable && filtered ? 'filtered_empty' : 'empty'
  }

  return {
    diagnostics,
    emptyByCategory: {
      todos: emptyOf(input.snapshot.todos.length, true),
      inbox: emptyOf(input.snapshot.inbox.length, false),
      schedule: emptyOf(input.snapshot.events.length, true),
    },
  }
}

/* ---------------- Capacitor native plugin bridge ---------------- */

interface AnywhereWidgetNativePlugin {
  getStatus(): Promise<Partial<WidgetPlatformStatus>>
  syncSnapshot(payload: {
    config: WidgetConfig
    snapshot: WidgetSnapshot
    hub?: { url: string; token: string } | null
  }): Promise<{ ok: boolean; syncedAt?: number }>
  clearCredentials(): Promise<{ ok: boolean }>
  refreshNow(): Promise<WidgetRefreshResult>
  requestPinWidget(input: { kind: WidgetCategory }): Promise<WidgetPinResult>
  openAppSettings(): Promise<{ ok: boolean }>
}

function nativePlugin(): AnywhereWidgetNativePlugin | undefined {
  if (typeof window === 'undefined') return undefined
  return window.Capacitor?.Plugins?.AnywhereWidget as AnywhereWidgetNativePlugin | undefined
}

export function fallbackWidgetStatus(config: WidgetConfig): WidgetPlatformStatus {
  const platform = nativePlatform()
  const isMobile = platform === 'android' || platform === 'ios'
  return {
    platform,
    supported: false,
    bridgeAvailable: false,
    pinSupported: false,
    appGroupAvailable: false,
    pinnedCounts: { todos: 0, inbox: 0, schedule: 0, total: 0 },
    backgroundRestricted: false,
    ignoringBatteryOptimizations: true,
    notificationsEnabled: true,
    hasCredentials: false,
    configured: config.configured,
    lastSyncAt: null,
    lastRefreshSource: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    lastErrorAt: null,
    refreshIntervalMinutes: config.refreshIntervalMinutes,
  }
}

export async function getWidgetPlatformStatus(config: WidgetConfig): Promise<WidgetPlatformStatus> {
  const base = fallbackWidgetStatus(config)
  const plugin = nativePlugin()
  if (!plugin?.getStatus) return base
  try {
    const raw = await plugin.getStatus()
    const pinned = raw.pinnedCounts
    return {
      ...base,
      supported: raw.supported !== false,
      bridgeAvailable: true,
      pinSupported: Boolean(raw.pinSupported),
      appGroupAvailable: raw.appGroupAvailable !== false,
      pinnedCounts: {
        todos: Number(pinned?.todos ?? 0) || 0,
        inbox: Number(pinned?.inbox ?? 0) || 0,
        schedule: Number(pinned?.schedule ?? 0) || 0,
        total: Number(pinned?.total ?? 0) || 0,
      },
      backgroundRestricted: Boolean(raw.backgroundRestricted),
      ignoringBatteryOptimizations: raw.ignoringBatteryOptimizations !== false,
      notificationsEnabled: raw.notificationsEnabled !== false,
      hasCredentials: Boolean(raw.hasCredentials),
      configured: raw.configured === true || config.configured,
      lastSyncAt: typeof raw.lastSyncAt === 'number' && raw.lastSyncAt > 0 ? raw.lastSyncAt : null,
      lastRefreshSource: raw.lastRefreshSource === 'app' || raw.lastRefreshSource === 'background' || raw.lastRefreshSource === 'manual'
        ? raw.lastRefreshSource
        : null,
      lastErrorCode: typeof raw.lastErrorCode === 'string' && raw.lastErrorCode ? raw.lastErrorCode : null,
      lastErrorMessage: typeof raw.lastErrorMessage === 'string' && raw.lastErrorMessage ? raw.lastErrorMessage : null,
      lastErrorAt: typeof raw.lastErrorAt === 'number' && raw.lastErrorAt > 0 ? raw.lastErrorAt : null,
      refreshIntervalMinutes: typeof raw.refreshIntervalMinutes === 'number' ? raw.refreshIntervalMinutes : config.refreshIntervalMinutes,
    }
  } catch {
    return base
  }
}

export async function syncWidgetToNative(input: {
  config: WidgetConfig
  snapshot: WidgetSnapshot
  hub: HubConfig | null
}): Promise<{ ok: boolean; syncedAt?: number }> {
  const plugin = nativePlugin()
  if (!plugin?.syncSnapshot) return { ok: false }
  try {
    return await plugin.syncSnapshot({
      config: input.config,
      snapshot: input.snapshot,
      hub: input.hub ? { url: input.hub.url, token: input.hub.token } : null,
    })
  } catch {
    return { ok: false }
  }
}

export async function clearWidgetCredentials(): Promise<boolean> {
  const plugin = nativePlugin()
  if (!plugin?.clearCredentials) return false
  try {
    const r = await plugin.clearCredentials()
    return r?.ok === true
  } catch {
    return false
  }
}

export async function refreshWidgetNative(): Promise<WidgetRefreshResult> {
  const plugin = nativePlugin()
  if (!plugin?.refreshNow) {
    return { ok: false, code: 'E_UNSUPPORTED', message: 'Native widget bridge unavailable' }
  }
  try {
    return await plugin.refreshNow()
  } catch (e) {
    return { ok: false, code: 'E_NETWORK', message: e instanceof Error ? e.message : 'Refresh failed' }
  }
}

export async function requestPinAndroidWidget(kind: WidgetCategory): Promise<WidgetPinResult> {
  const platform = nativePlatform()
  if (platform === 'ios') return { ok: false, status: 'ios_manual_add' }
  const plugin = nativePlugin()
  if (!plugin?.requestPinWidget) return { ok: false, status: 'unavailable' }
  try {
    return await plugin.requestPinWidget({ kind })
  } catch (e) {
    return { ok: false, status: 'denied', message: e instanceof Error ? e.message : undefined }
  }
}

export async function openNativeAppSettings(): Promise<boolean> {
  const plugin = nativePlugin()
  if (!plugin?.openAppSettings) return false
  try {
    const r = await plugin.openAppSettings()
    return r?.ok === true
  } catch {
    return false
  }
}
