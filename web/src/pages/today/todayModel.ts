/**
 * Pure layout & cap model for Home (Today):
 *   - Desktop = Scheme A (centered single-column focus stream + 7-day strip + bottom tabbed workspace)
 *   - Phone   = Scheme C (iOS segmented control: Today + secondary pack tabs, ~1 screen per view)
 *   - Retired widgets (`agents`, `weekly_digest`, `calendar`) are always omitted on Home so existing
 *     user `system/home` docs stay clean without surfacing validation errors.
 */
import type { Lang } from '../../data/types.ts'
import { HOME_LIMITS, widgetSpec, type CardBlock, type HomeCard, type WidgetId, type WorkbenchLayout } from '../../lib/workbench.ts'
import { soleWidget } from '../../lib/workbenchDoc.ts'
import { stripTemplatePlaceholderLines } from '../../lib/templates.ts'

/** Widgets retired from the Home surface (still parse-valid in system/home to avoid errors on legacy vaults). */
export const HOME_RETIRED_WIDGETS: ReadonlySet<WidgetId> = new Set(['agents', 'weekly_digest', 'calendar'])

/** Hard display caps so neither desktop nor phone ever grows into an overwhelming wall of items. */
export const HOME_CAPS = {
  desktop: {
    schedule: 4,
    todos: 5,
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
