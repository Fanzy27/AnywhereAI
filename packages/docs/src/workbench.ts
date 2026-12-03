// Workbench layout model: widget registry, presets, and the one-off migration from the old localStorage layout.
// The layout itself now lives in the document `system/home` (see lib/workbenchDoc.ts for the Markdown format).

/** main = wide column, side = narrow column (at most one of each). */
export type WidgetSize = 'sm' | 'md'
export type WidgetId =
  | 'schedule' | 'todos' | 'inbox' | 'agents' | 'projects'
  | 'recent_docs' | 'capture' | 'calendar' | 'week_stats' | 'weekly_digest' | 'pinned' | 'running'

export type Density = 'compact' | 'normal' | 'relaxed'
export type Accent = 'default' | 'warm' | 'cool'
export type CardStyle = 'bordered' | 'plain' | 'divided'
export const DENSITIES: Density[] = ['compact', 'normal', 'relaxed']
export const ACCENTS: Accent[] = ['default', 'warm', 'cool']
export const CARD_STYLES: CardStyle[] = ['bordered', 'plain', 'divided']

export type SettingValue = number | boolean | string

/** One block inside a home card (see lib/workbenchDoc.ts for the Markdown syntax). `line` = 1-based source line. */
export type CardBlock =
  | { kind: 'widget'; id: WidgetId; settings?: Record<string, SettingValue>; line: number }
  | { kind: 'query'; text: string; line: number }
  | { kind: 'embed'; target: string; section?: string; line: number }
  | { kind: 'md'; text: string; line: number }
  /** A block that failed validation: rendered as an inline error card, written back verbatim. */
  | { kind: 'error'; code: string; params: Record<string, string | number>; raw: string; line: number }
export interface HomeCard { title?: string; blocks: CardBlock[]; line: number }

export interface WorkbenchLayout {
  density: Density
  accent: Accent
  cards: CardStyle
  showGreeting: boolean
  main: HomeCard[]
  side: HomeCard[]
  /** `>` / comment lines found between a `## main|side` heading and its first card: kept verbatim on write. */
  preface: { main: string[]; side: string[] }
  /** lines the parser does not understand (unknown `##` sections after main/side): kept verbatim on write */
  extra: string[]
}

/**
 * Machine-readable contract of the built-in ("core") widgets: the validator (workbenchDoc.ts) enforces it, the Settings preview,
 * the `system/AGENTS.md` guide and scripts/check-guides.mjs read it. One entry per widget; one SettingSpec per key.
 *   int  -> min / max inclusive;  enum -> `values`;  bool -> true | false
 */
export type SettingSpec =
  | { type: 'int'; min: number; max: number; default: number }
  | { type: 'enum'; values: string[]; default: string }
  | { type: 'bool'; default: boolean }
export interface WidgetSpec {
  id: WidgetId
  core: true
  /** card title used when the default document is written (same text as i18n home.widget.<id>) */
  title: { zh: string; en: string }
  /** column when the widget is the whole card of a legacy `- id` line / the default layout */
  defaultSize: WidgetSize
  defaultOn: boolean
  settings: Record<string, SettingSpec>
  /** one line each, used by the guide and the settings preview */
  does: { zh: string; en: string }
}

const int = (min: number, max: number, def: number): SettingSpec => ({ type: 'int', min, max, default: def })
export const WIDGET_SPECS: WidgetSpec[] = [
  { id: 'schedule',    core: true, title: { zh: '今日日程', en: "Today's schedule" }, defaultSize: 'md', defaultOn: true,  settings: { days: int(1, 7, 1) },   does: { zh: '今天起若干天的日程', en: 'Events for the next N days' } },
  { id: 'todos',       core: true, title: { zh: '待办', en: 'To-dos' }, defaultSize: 'md', defaultOn: true,  settings: { limit: int(1, 20, 5) }, does: { zh: '待办列表，可直接启动', en: 'Open todos with a launch button' } },
  { id: 'inbox',       core: true, title: { zh: '需要你', en: 'Needs you' }, defaultSize: 'sm', defaultOn: true,  settings: {},                       does: { zh: '需要你处理的收件箱事项', en: 'Inbox items that need you' } },
  { id: 'agents',      core: true, title: { zh: 'Agent 状态', en: 'Agents' }, defaultSize: 'sm', defaultOn: false, settings: {},                       does: { zh: 'Agent 当前状态', en: 'What each agent is doing' } },
  { id: 'projects',    core: true, title: { zh: '项目推进', en: 'Projects' }, defaultSize: 'md', defaultOn: true,  settings: { limit: int(1, 20, 3) }, does: { zh: '活跃项目与下一步', en: 'Active projects and next steps' } },
  { id: 'recent_docs', core: true, title: { zh: '最近文档', en: 'Recent docs' }, defaultSize: 'md', defaultOn: true,  settings: { limit: int(1, 20, 3) }, does: { zh: '最近改动的文档', en: 'Recently changed documents' } },
  { id: 'capture',     core: true, title: { zh: '快速记录', en: 'Quick capture' }, defaultSize: 'sm', defaultOn: false, settings: {},                       does: { zh: '快速记录一条想法', en: 'Quick capture box' } },
  { id: 'calendar',    core: true, title: { zh: '日历', en: 'Calendar' }, defaultSize: 'sm', defaultOn: false, settings: {},                       does: { zh: '迷你月历', en: 'Mini month calendar' } },
  { id: 'week_stats',    core: true, title: { zh: '本周统计', en: 'Week' }, defaultSize: 'sm', defaultOn: false, settings: {},                       does: { zh: '本周日程 / 待办 / 完成统计', en: 'This week: events, todos, done' } },
  { id: 'weekly_digest', core: true, title: { zh: '本周沉淀与信源', en: 'Weekly digest' }, defaultSize: 'sm', defaultOn: false, settings: {},             does: { zh: '本周 AI 沉淀摘要与失联信源提醒', en: 'What AI settled this week and silent source alerts' } },
  { id: 'pinned',        core: true, title: { zh: '常用', en: 'Pinned' }, defaultSize: 'sm', defaultOn: false, settings: {},                       does: { zh: '置顶的常用入口', en: 'Pinned shortcuts' } },
  { id: 'running',     core: true, title: { zh: '任务进度', en: 'Tasks' }, defaultSize: 'sm', defaultOn: false, settings: {},                       does: { zh: '进行中的任务进度', en: 'Progress of running tasks' } },
]
export const WIDGET_IDS: WidgetId[] = WIDGET_SPECS.map((w) => w.id)
export const widgetSpec = (id: string) => WIDGET_SPECS.find((w) => w.id === id)

/** Human text for the expected value of a setting ("integer 1–7", "one of a | b", "true | false"). */
export const describeSetting = (s: SettingSpec) => s.type === 'int' ? `integer ${s.min}–${s.max}` : s.type === 'enum' ? `one of ${s.values.join(' | ')}` : 'true | false'

/** Read an integer setting with spec default + clamping. Used by the widgets. */
export function numSetting(widgetId: WidgetId, settings: Record<string, unknown> | undefined, key: string): number {
  const d = widgetSpec(widgetId)?.settings[key]
  if (!d || d.type !== 'int') return 0
  const v = Number(settings?.[key])
  return Number.isFinite(v) && v >= d.min && v <= d.max ? Math.round(v) : d.default
}

export const HOME_LIMITS = { cards: 12, blocksPerCard: 8, mdChars: 2000, docChars: 20000, embedLines: 40 } as const

const card = (id: WidgetId, line = 0): HomeCard => ({ blocks: [{ kind: 'widget', id, line }], line })
export const DEFAULT_LAYOUT: WorkbenchLayout = {
  density: 'normal', accent: 'default', cards: 'bordered', showGreeting: true,
  main: WIDGET_SPECS.filter((w) => w.defaultOn && w.defaultSize === 'md').map((w) => card(w.id)),
  side: WIDGET_SPECS.filter((w) => w.defaultOn && w.defaultSize === 'sm').map((w) => card(w.id)),
  preface: { main: [], side: [] }, extra: [],
}

// ---- one-off migration from the old localStorage layout ---------------------

const LEGACY_KEY = 'aa.workbench.v2'

/** Returns the old layout converted to the doc model (or null), and always deletes the legacy key. */
export function takeLegacyLayout(): WorkbenchLayout | null {
  try {
    // Browser-only storage, reached through globalThis so the package needs no DOM lib; absent (Node) -> caught below -> null.
    const ls = (globalThis as unknown as { localStorage: { getItem(k: string): string | null; removeItem(k: string): void } }).localStorage
    const raw = ls.getItem(LEGACY_KEY)
    if (raw === null) return null
    ls.removeItem(LEGACY_KEY)
    const old = JSON.parse(raw) as { v?: number; density?: string; showGreeting?: boolean; accent?: string; slots?: { widgetId: string; size?: string; order?: number; settings?: Record<string, unknown> }[] }
    if (old?.v !== 1 || !Array.isArray(old.slots)) return null
    const seen = new Set<string>()
    const slots = old.slots
      .filter((s) => WIDGET_IDS.includes(s.widgetId as WidgetId) && !seen.has(s.widgetId) && !!seen.add(s.widgetId))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    const cardOf = (s: { widgetId: string }) => card(s.widgetId as WidgetId)
    return {
      density: (DENSITIES as string[]).includes(old.density ?? '') ? (old.density as Density) : 'normal',
      accent: (ACCENTS as string[]).includes(old.accent ?? '') ? (old.accent as Accent) : 'default',
      cards: 'bordered',
      showGreeting: old.showGreeting !== false,
      main: slots.filter((s) => s.size !== 'sm').map(cardOf), side: slots.filter((s) => s.size === 'sm').map(cardOf), preface: { main: [], side: [] }, extra: [],
    }
  } catch { return null }
}
