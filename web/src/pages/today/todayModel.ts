/**
 * Pure layout & cap model for Home (Today):
 *   - Desktop = Scheme B (unified zero-jump topbar + two-column focus workbench: action stream left, week & schedule rail right)
 *   - Phone   = Scheme C (iOS segmented control: Today + secondary pack tabs, ~1 screen per view)
 *   - Retired widgets (`agents`, `weekly_digest`, `calendar`) are always omitted on Home so existing
 *     user `system/home` docs stay clean without surfacing validation errors.
 */
import type { Lang, TodoItem } from '../../data/types.ts'
import { HOME_LIMITS, widgetSpec, type CardBlock, type HomeCard, type WidgetId, type WorkbenchLayout } from '../../lib/workbench.ts'
import { soleWidget } from '../../lib/workbenchDoc.ts'
import { stripTemplatePlaceholderLines } from '../../lib/templates.ts'

/** Widgets retired from the Home surface (still parse-valid in system/home to avoid errors on legacy vaults). */
export const HOME_RETIRED_WIDGETS: ReadonlySet<WidgetId> = new Set(['agents', 'weekly_digest', 'calendar'])

/** Hard display caps so neither desktop nor phone ever grows into an overwhelming wall of items. */
export const HOME_CAPS = {
  desktop: {
    schedule: 5,
    todos: 7,
    inbox: 2,
    secondary: 3,
    embedLines: 8,
  },
  phone: {
    schedule: 3,
    todos: 4,
    inbox: 1,
    secondary: 3,
    embedLines: 6,
  },
} as const

export type HomeCaps = (typeof HOME_CAPS)['desktop'] | (typeof HOME_CAPS)['phone']

export interface SecondaryHomeTab {
  key: string
  label: string
  card: HomeCard
}

export interface ClassifiedHome {
  scheduleCard: HomeCard | null
  todosCard: HomeCard | null
  hasInboxCard: boolean
  secondaryTabs: SecondaryHomeTab[]
  errorCards: HomeCard[]
}

/** True for generic `tasks due=week` query blocks (no project/by filter), now superseded by Todos' built-in week filter. */
export function isGenericWeekDueQuery(text: string): boolean {
  const parts = text.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (parts[0] !== 'tasks') return false
  const kv: Record<string, string> = {}
  for (const p of parts.slice(1)) {
    const idx = p.indexOf('=')
    if (idx <= 0) return false
    kv[p.slice(0, idx)] = p.slice(idx + 1)
  }
  const keys = Object.keys(kv)
  if (kv.due !== 'week') return false
  return keys.every((k) => k === 'due' || (k === 'done' && kv.done === 'false'))
}

function stripRetiredBlocks(card: HomeCard): HomeCard | null {
  const blocks = card.blocks.filter((b) => !(b.kind === 'widget' && HOME_RETIRED_WIDGETS.has(b.id)))
  if (blocks.length === 0) return null
  return { ...card, blocks }
}

function isPureErrorCard(card: HomeCard): boolean {
  return card.blocks.length > 0 && card.blocks.every((b) => b.kind === 'error')
}

function soleQuery(card: HomeCard): Extract<CardBlock, { kind: 'query' }> | null {
  return card.blocks.length === 1 && card.blocks[0].kind === 'query' ? card.blocks[0] : null
}

/** Derive a concise tab label for a secondary card (desktop bottom tabs / phone top segments). */
export function cardTabLabel(card: HomeCard, lang: Lang, fallback: string): string {
  const explicit = card.title?.trim()
  if (explicit) return explicit
  const first = card.blocks[0]
  if (!first) return fallback
  if (first.kind === 'widget') return widgetSpec(first.id)?.title[lang] ?? first.id
  if (first.kind === 'embed') return first.section?.trim() || first.target.split('/').pop() || fallback
  if (first.kind === 'query') return first.text.trim().slice(0, 18) || fallback
  return fallback
}

function cardKeyOf(card: HomeCard, index: number): string {
  const sole = soleWidget(card)
  if (sole) return `w:${sole.id}`
  const first = card.blocks[0]
  if (first?.kind === 'embed') return `e:${first.target}#${first.section ?? ''}`
  return `c:${card.line}:${index}`
}

export interface EmbedResolution {
  found: boolean
  text: string
}

export interface ClassifyHomeOptions {
  /** Resolve an `![[target#section]]` embed so empty / demo-placeholder-only embed cards are omitted from Home. */
  resolveEmbed?: (target: string, section?: string) => EmbedResolution | null
}

function isPlaceholderOnlyEmbedCard(card: HomeCard, resolveEmbed?: ClassifyHomeOptions['resolveEmbed']): boolean {
  if (!resolveEmbed || card.blocks.length === 0) return false
  if (!card.blocks.every((b) => b.kind === 'embed')) return false
  return card.blocks.every((b) => {
    if (b.kind !== 'embed') return false
    const resolved = resolveEmbed(b.target, b.section)
    if (!resolved || !resolved.found) return false
    return stripTemplatePlaceholderLines(resolved.text).trim().length === 0
  })
}

function isProjectsTab(tab: SecondaryHomeTab): boolean {
  return tab.card.blocks.some((b) => b.kind === 'widget' && b.id === 'projects')
}

/**
 * Partition parsed `system/home` cards into core focus slots (schedule, todos, conditional inbox)
 * and a tidy list of secondary tabs (`projects` always first, followed by custom embeds/queries/recent docs).
 * Pure-embed cards whose target section contains only unfilled template demo hints are omitted.
 */
export function classifyHomeCards(
  layout: WorkbenchLayout,
  lang: Lang,
  fallbackLabel: string,
  opts?: ClassifyHomeOptions,
): ClassifiedHome {
  const combined = [...layout.main, ...layout.side].slice(0, HOME_LIMITS.cards)
  const cleaned = combined.map(stripRetiredBlocks).filter((c): c is HomeCard => c !== null)

  let scheduleCard: HomeCard | null = null
  let todosCard: HomeCard | null = null
  let hasInboxCard = false

  // Pass 1: detect core single-widget cards.
  const rest: HomeCard[] = []
  for (const card of cleaned) {
    const sole = soleWidget(card)
    if (sole?.id === 'schedule' && !scheduleCard) {
      scheduleCard = card
      continue
    }
    if (sole?.id === 'todos' && !todosCard) {
      todosCard = card
      continue
    }
    if (sole?.id === 'inbox') {
      hasInboxCard = true
      continue
    }
    rest.push(card)
  }

  // Pass 2: split pure error cards vs secondary tabs, dropping redundant generic `tasks due=week` when Todos is shown
  // and hiding pure-embed cards that only contain unfilled starter-pack placeholder guidance.
  const errorCards: HomeCard[] = []
  const secondaryTabs: SecondaryHomeTab[] = []
  const usedKeys = new Set<string>()

  rest.forEach((card, idx) => {
    if (isPureErrorCard(card)) {
      errorCards.push(card)
      return
    }
    const q = soleQuery(card)
    if (todosCard && q && isGenericWeekDueQuery(q.text)) return
    if (isPlaceholderOnlyEmbedCard(card, opts?.resolveEmbed)) return

    let key = cardKeyOf(card, idx)
    if (usedKeys.has(key)) key = `${key}:${idx}`
    usedKeys.add(key)
    secondaryTabs.push({
      key,
      label: cardTabLabel(card, lang, fallbackLabel),
      card,
    })
  })

  // Always place Projects (`项目推进`) first in the secondary tab bar, including for legacy vaults.
  const orderedSecondaryTabs = [
    ...secondaryTabs.filter(isProjectsTab),
    ...secondaryTabs.filter((tab) => !isProjectsTab(tab)),
  ]

  return { scheduleCard, todosCard, hasInboxCard, secondaryTabs: orderedSecondaryTabs, errorCards }
}

/** Clamp a configured widget limit against the hard Home display cap. */
export function clampHomeLimit(configured: number, cap: number): number {
  if (!Number.isFinite(configured) || configured <= 0) return cap
  return Math.max(1, Math.min(Math.round(configured), cap))
}

export interface WeekStripDay {
  iso: string
  dayNum: number
  weekday: string
  isToday: boolean
  hasEvents: boolean
}

export function formatLocalYmd(d: Date): string {
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-')
}

const WEEKDAYS_ZH = ['一', '二', '三', '四', '五', '六', '日']
const WEEKDAYS_EN = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

/** Compute local Monday-to-Sunday YYYY-MM-DD bounds and elapsed fraction (1/7..7/7) for `anchorDate` (zero UTC shift). */
export function computeLocalWeekBounds(anchorDate: Date): { weekStart: string; weekEnd: string; progress: number } {
  const dow = anchorDate.getDay() // 0=Sun..6=Sat
  const offsetToMon = dow === 0 ? -6 : 1 - dow
  const monIndex = dow === 0 ? 6 : dow - 1 // 0=Mon..6=Sun
  const start = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), anchorDate.getDate() + offsetToMon)
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6)
  return {
    weekStart: formatLocalYmd(start),
    weekEnd: formatLocalYmd(end),
    progress: (monIndex + 1) / 7,
  }
}

/** Build a Monday-to-Sunday 7-day strip for the week containing `anchorDate`. */
export function buildWeekStrip(anchorDate: Date, eventDates: ReadonlySet<string>, lang: Lang): WeekStripDay[] {
  const todayIso = formatLocalYmd(anchorDate)
  const dow = anchorDate.getDay() // 0=Sun..6=Sat
  const offsetToMon = dow === 0 ? -6 : 1 - dow
  const labels = lang === 'zh' ? WEEKDAYS_ZH : WEEKDAYS_EN

  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), anchorDate.getDate() + offsetToMon + i)
    const iso = formatLocalYmd(d)
    return {
      iso,
      dayNum: d.getDate(),
      weekday: labels[i],
      isToday: iso === todayIso,
      hasEvents: eventDates.has(iso),
    }
  })
}

/** Truncate markdown text to at most `maxLines` lines for concise Home embeds. */
export function truncateLines(text: string, maxLines: number): { text: string; truncated: boolean } {
  const lines = text.split('\n')
  if (lines.length <= maxLines) return { text, truncated: false }
  return { text: lines.slice(0, maxLines).join('\n'), truncated: true }
}

/** Resolve initial desktop Today view: explicit `#/today/board` or `#/today/calendar...` deep link wins; otherwise restore persisted preference. */
export function resolveInitialDesktopTodayView(
  param: string | undefined,
  saved: 'focus' | 'board' | 'calendar' | undefined,
): 'focus' | 'board' | 'calendar' {
  if (param === 'calendar' || param?.startsWith('calendar/')) return 'calendar'
  if (param === 'board' || param?.startsWith('board/')) return 'board'
  if (saved === 'calendar' || saved === 'board') return saved
  return 'focus'
}

/**
 * Split verbose todo text (common in AI-extracted tasks) into a scannable title + quiet 1-line subtitle
 * without losing any detail (clicking the row still opens the full TodoDetailSheet).
 */
export function splitTodoDisplay(raw: string): { title: string; subtitle?: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { title: '' }

  const nl = trimmed.indexOf('\n')
  if (nl > 0) {
    const first = trimmed.slice(0, nl).trim()
    const rest = trimmed.slice(nl + 1).replace(/\s*\n\s*/g, ' · ').trim()
    if (first && rest) return { title: first, subtitle: rest }
  }

  if (trimmed.length <= 34) return { title: trimmed }

  const delimiters = ['：', ': ', ' — ', ' - ', '；'] as const
  let bestIdx = -1
  let bestDelim = ''
  for (const delim of delimiters) {
    let from = 6
    while (from <= 40) {
      const idx = trimmed.indexOf(delim, from)
      if (idx === -1 || idx > 40) break
      // Never split inside URL schemes like `https://` or `http://`
      if (delim === ': ' && /https?$/i.test(trimmed.slice(Math.max(0, idx - 5), idx))) {
        from = idx + delim.length
        continue
      }
      const restLen = trimmed.length - (idx + delim.length)
      if (restLen >= 8 && (bestIdx === -1 || idx < bestIdx)) {
        bestIdx = idx
        bestDelim = delim
      }
      break
    }
  }

  if (bestIdx !== -1) {
    const title = trimmed.slice(0, bestIdx).trim()
    const subtitle = trimmed.slice(bestIdx + bestDelim.length).trim()
    if (title && subtitle) return { title, subtitle }
  }

  return { title: trimmed }
}

export interface CompactDueDisplay {
  label: string
  tone: 'overdue' | 'today' | 'soon' | 'normal'
  daysLate: number
}

const EN_MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

function parseYmdParts(ymdStr: string): [number, number, number] | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymdStr.trim())
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

/**
 * Format a compact, scannable due badge for desktop Today todo rows:
 *   - overdue -> `逾期 N 天` / `Nd late`
 *   - today   -> `今天` / `Today`
 *   - <=7d    -> tabular `MM/DD` (or `Dec 10`) with `'soon'` tone
 *   - later   -> tabular `MM/DD` (or `YYYY/MM/DD` across year) with `'normal'` tone
 */
export function formatCompactTodoDue(
  due: string,
  today: string,
  lang: Lang,
  labels: { todayText: string; overdueText: (days: number) => string },
): CompactDueDisplay {
  const dp = parseYmdParts(due)
  const tp = parseYmdParts(today)
  if (!dp || !tp) return { label: due, tone: 'normal', daysLate: 0 }

  const [y, m, d] = dp
  const [ty, tm, td] = tp
  const diffDays = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(ty, tm - 1, td)) / 86_400_000)

  if (diffDays < 0) {
    const daysLate = -diffDays
    return { label: labels.overdueText(daysLate), tone: 'overdue', daysLate }
  }
  if (diffDays === 0) {
    return { label: labels.todayText, tone: 'today', daysLate: 0 }
  }

  const sameYear = y === ty
  const pad2 = (n: number) => String(n).padStart(2, '0')
  const shortDate = lang === 'zh'
    ? (sameYear ? `${pad2(m)}/${pad2(d)}` : `${y}/${pad2(m)}/${pad2(d)}`)
    : (sameYear ? `${EN_MONTHS_SHORT[m - 1] ?? m} ${d}` : `${EN_MONTHS_SHORT[m - 1] ?? m} ${d}, ${y}`)

  return {
    label: shortDate,
    tone: diffDays <= 7 ? 'soon' : 'normal',
    daysLate: 0,
  }
}

const TODO_PRIO_ORDER = { high: 0, medium: 1, low: 2 } as const

export interface StableTodayTodosResult {
  /** Real count of open (`!done`) todos across the whole store (drives header badge). */
  openCount: number
  /** Visible slice (keeps recently checked-off `heldDoneIds` stationary in place to prevent layout jump). */
  visible: TodoItem[]
  /** Remaining open todos outside `visible` (stays stable when an item is checked in place). */
  remaining: number
}

/**
 * Resolve the Today Focus todo slice with calm in-place completion hold:
 *   - Checking off a todo adds its id to `heldDoneIds` so it stays checked & struck-through in its exact slot
 *     with 0px layout shift (allowing effortless instant undo and rapid multi-check without moving targets).
 *   - Unchecking removes the id and keeps the item in the exact same slot.
 *   - Switching filter or leaving Today clears `heldDoneIds`, naturally archiving completed items.
 */
export function resolveStableTodayTodos(input: {
  todos: readonly TodoItem[]
  showWeekFilter: boolean
  filter: 'all' | 'week'
  weekEnd: string
  limit: number
  heldDoneIds?: ReadonlySet<string>
}): StableTodayTodosResult {
  const { todos, showWeekFilter, filter, weekEnd, limit, heldDoneIds } = input
  let openCount = 0
  const pool: TodoItem[] = []
  for (const item of todos) {
    if (!item.done) {
      openCount += 1
      pool.push(item)
    } else if (heldDoneIds?.has(item.id)) {
      pool.push(item)
    }
  }
  pool.sort((a, b) => {
    const ad = a.due ?? '9999-99-99'
    const bd = b.due ?? '9999-99-99'
    if (ad !== bd) return ad < bd ? -1 : 1
    return TODO_PRIO_ORDER[a.priority ?? 'low'] - TODO_PRIO_ORDER[b.priority ?? 'low']
  })
  const filteredPool = showWeekFilter && filter === 'week'
    ? pool.filter((x) => Boolean(x.due && x.due <= weekEnd))
    : pool
  const visible = filteredPool.slice(0, limit)
  const filteredOpenCount = filteredPool.reduce((n, x) => (x.done ? n : n + 1), 0)
  const visibleOpenCount = visible.reduce((n, x) => (x.done ? n : n + 1), 0)
  return {
    openCount,
    visible,
    remaining: Math.max(0, filteredOpenCount - visibleOpenCount),
  }
}
