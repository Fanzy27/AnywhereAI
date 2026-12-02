/**
 * Pure view-model, sorting, grouping, and auto-advance helpers for the 4 mobile inbox layouts:
 *  - 'cards'   (Scheme B, default): independent 1px light cards (NO body summary line) + 91% Bottom Sheet drawer
 *  - 'compact' (Scheme A): 1px hairline inset-grouped message stream + full-screen Push detail
 *  - 'project' (Scheme C): project-grouped cards with fixed-width prefix slot + in-project Push queue
 *  - 'focus'   (Scheme D): horizontal blocking focus rail + minimal timeline + progress-bar triage queue
 *
 * Zero React/DOM dependencies so unit tests exercise every invariant directly.
 */
import type { MobileInboxStyle } from '../settings/prefs'

export type MobileCardTone = 'terra' | 'ok' | 'agent' | 'muted'

export type MobileCardIcon =
  | 'lock'
  | 'scale'
  | 'input'
  | 'terminal'
  | 'help'
  | 'calendar'
  | 'checkCircle'
  | 'zap'
  | 'checkSq'
  | 'fileText'
  | 'alert'

export type MobileInboxFilterId = 'all' | 'decisions' | 'acceptances' | 'proposals' | 'candidates'
export type MobileInboxGroupMode = 'project' | 'type' | 'time'

export interface MobileInboxCardItem {
  key: string
  group: Exclude<MobileInboxFilterId, 'all'>
  blocking: boolean
  batchEligible: boolean
  kindLabel: string
  shortTag: string
  tone: MobileCardTone
  icon: MobileCardIcon
  title: string
  projectId?: string
  projectName?: string
  ownerName?: string
  sourceDisplay: string
  time?: string
  sortTs: number
  /** Compact 1-line metadata signal (artifact counts, command, due/prio, risk) — never a body paragraph. */
  microSignal?: string
  microMono?: boolean
  /** Short action/prompt cue shown ONLY on Scheme D's horizontal blocking focus rail (never on Scheme B cards). */
  focusCue?: string
  focusCueMono?: boolean
  filesCount?: number
  todosCount?: number
  dueText?: string
  hasNewAgentReply?: boolean
  highRisk?: boolean
}

export interface MobileInboxGroup {
  id: string
  name: string
  owner: string
  items: MobileInboxCardItem[]
  blockingCount: number
  latestTs: number
}

export interface MobileClearedHandoff {
  clearedName: string
  nextGroupName: string | null
  nextFirstKey: string | null
  nextKeys: string[]
}

export const OTHER_PROJECT_GROUP_ID = '__other__'

/** Deduplicate `projectName · ownerName` when ownerName already embeds projectName (e.g. `tag_analyze` + `tag_analyze 管家`). */
export function formatCompactSource(projectName?: string, ownerName?: string): string {
  const proj = projectName?.trim() || ''
  const owner = ownerName?.trim() || ''
  if (!proj) return owner
  if (!owner) return proj
  if (owner.toLowerCase().includes(proj.toLowerCase())) return owner
  if (proj.toLowerCase().includes(owner.toLowerCase())) return proj
  return `${proj} · ${owner}`
}

/** Blocking items first, then newest timestamp descending (stable on ties). */
export function sortMobileInboxItems(items: readonly MobileInboxCardItem[]): MobileInboxCardItem[] {
  return items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      if (a.item.blocking !== b.item.blocking) return a.item.blocking ? -1 : 1
      if (a.item.sortTs !== b.item.sortTs) return b.item.sortTs - a.item.sortTs
      return a.idx - b.idx
    })
    .map((x) => x.item)
}

export function sortMobileInboxByTime(items: readonly MobileInboxCardItem[]): MobileInboxCardItem[] {
  return items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      if (a.item.sortTs !== b.item.sortTs) return b.item.sortTs - a.item.sortTs
      return a.idx - b.idx
    })
    .map((x) => x.item)
}

export function filterMobileInboxItems(
  items: readonly MobileInboxCardItem[],
  filter: MobileInboxFilterId,
): MobileInboxCardItem[] {
  const base = filter === 'all' ? items : items.filter((it) => it.group === filter)
  return sortMobileInboxItems(base)
}

export function countMobileInboxFilters(items: readonly MobileInboxCardItem[]) {
  let decisions = 0
  let acceptances = 0
  let proposals = 0
  let candidates = 0
  let blocking = 0
  let eligible = 0
  for (const it of items) {
    if (it.group === 'decisions') decisions++
    else if (it.group === 'acceptances') acceptances++
    else if (it.group === 'proposals') proposals++
    else candidates++
    if (it.blocking) blocking++
    if (it.batchEligible) eligible++
  }
  return {
    all: items.length,
    decisions,
    acceptances,
    proposals,
    candidates,
    blocking,
    eligible,
  }
}

export function groupMobileInboxByProject(
  items: readonly MobileInboxCardItem[],
  fallbackName: string,
  fallbackOwner: string,
): MobileInboxGroup[] {
  const map = new Map<string, MobileInboxGroup>()
  for (const it of items) {
    const hasProj = Boolean(it.projectId || it.projectName)
    const gid = hasProj ? (it.projectId || `name:${it.projectName}`) : OTHER_PROJECT_GROUP_ID
    let g = map.get(gid)
    if (!g) {
      g = {
        id: gid,
        name: hasProj ? (it.projectName || it.projectId || fallbackName) : fallbackName,
        owner: hasProj ? (it.ownerName || '') : fallbackOwner,
        items: [],
        blockingCount: 0,
        latestTs: 0,
      }
      map.set(gid, g)
    }
    if (hasProj && !g.owner && it.ownerName) g.owner = it.ownerName
    g.items.push(it)
  }
  const groups = [...map.values()].map((g) => {
    g.items = sortMobileInboxItems(g.items)
    g.blockingCount = g.items.filter((i) => i.blocking).length
    g.latestTs = g.items.reduce((mx, i) => Math.max(mx, i.sortTs), 0)
    return g
  })
  groups.sort((a, b) => {
    if (a.id === OTHER_PROJECT_GROUP_ID && b.id !== OTHER_PROJECT_GROUP_ID) return 1
    if (b.id === OTHER_PROJECT_GROUP_ID && a.id !== OTHER_PROJECT_GROUP_ID) return -1
    if ((a.blockingCount > 0) !== (b.blockingCount > 0)) return a.blockingCount > 0 ? -1 : 1
    if (a.latestTs !== b.latestTs) return b.latestTs - a.latestTs
    return a.name.localeCompare(b.name)
  })
  return groups
}

export function groupMobileInboxByType(
  items: readonly MobileInboxCardItem[],
  labels: Record<Exclude<MobileInboxFilterId, 'all'>, { name: string; owner: string }>,
): MobileInboxGroup[] {
  const order: Exclude<MobileInboxFilterId, 'all'>[] = ['decisions', 'acceptances', 'proposals', 'candidates']
  const out: MobileInboxGroup[] = []
  for (const id of order) {
    const list = sortMobileInboxItems(items.filter((i) => i.group === id))
    if (list.length === 0) continue
    out.push({
      id,
      name: labels[id].name,
      owner: labels[id].owner,
      items: list,
      blockingCount: list.filter((i) => i.blocking).length,
      latestTs: list.reduce((mx, i) => Math.max(mx, i.sortTs), 0),
    })
  }
  return out
}

/** Mutually exclusive split for Scheme D: blocking items on the top horizontal rail, non-blocking below. */
export function splitFocusItems(items: readonly MobileInboxCardItem[]): {
  urgent: MobileInboxCardItem[]
  rest: MobileInboxCardItem[]
} {
  const urgent: MobileInboxCardItem[] = []
  const rest: MobileInboxCardItem[] = []
  for (const it of items) {
    if (it.blocking) urgent.push(it)
    else rest.push(it)
  }
  return {
    urgent: sortMobileInboxByTime(urgent),
    rest: sortMobileInboxByTime(rest),
  }
}

/**
 * Resolve what the detail view should show right after the currently-open item disappears (approved / answered / dismissed).
 *  - Advances to the next remaining item in the active queue.
 *  - In Scheme C ('project') when the active project queue finishes and other projects remain, produces a smooth project-cleared handoff.
 *  - Otherwise closes the detail overlay (`nextKey: null, clearedGroup: null`).
 */
export function resolveNextAfterRemoval(opts: {
  removedKey: string
  prevQueueKeys: readonly string[]
  remainingItems: readonly MobileInboxCardItem[]
  style: MobileInboxStyle
  contextLabel: string | null
  groupMode: MobileInboxGroupMode
  fallbackGroupName: string
  fallbackGroupOwner: string
}): { nextKey: string | null; clearedGroup: MobileClearedHandoff | null } {
  const {
    removedKey,
    prevQueueKeys,
    remainingItems,
    style,
    contextLabel,
    groupMode,
    fallbackGroupName,
    fallbackGroupOwner,
  } = opts
  const liveSet = new Set(remainingItems.map((i) => i.key))
  const oldIdx = prevQueueKeys.indexOf(removedKey)
  const remInQueue = prevQueueKeys.filter((k) => k !== removedKey && liveSet.has(k))
  if (remInQueue.length > 0) {
    const nextIdx = oldIdx >= 0 ? Math.min(oldIdx, remInQueue.length - 1) : 0
    return { nextKey: remInQueue[nextIdx] ?? null, clearedGroup: null }
  }
  if (style === 'project' && groupMode === 'project' && contextLabel && remainingItems.length > 0) {
    const nextGroups = groupMobileInboxByProject(remainingItems, fallbackGroupName, fallbackGroupOwner)
    const nextG = nextGroups[0]
    return {
      nextKey: null,
      clearedGroup: {
        clearedName: contextLabel,
        nextGroupName: nextG?.name ?? null,
        nextFirstKey: nextG?.items[0]?.key ?? null,
        nextKeys: nextG ? nextG.items.map((x) => x.key) : [],
      },
    }
  }
  return { nextKey: null, clearedGroup: null }
}
