/**
 * Pure `@` mention search, grouping, quota protection, and structured `sessionId` reference
 * tracking for the chat Composer.
 *
 * Fixes all three `@` mention issues in one testable place:
 * 1. Filters across ALL non-archived sessions (never slices before filtering) by title,
 *    sessionId, project name, cwd/directory name, and agent name, then ranks by relevance + recency.
 * 2. Reserves independent display quotas & grouped sections for Agents and Sessions so
 *    having >= 8 agents never crowds out session candidates.
 * 3. Preserves structured `MessageMentionRef` (real `sessionId`, project, cwd) alongside
 *    clean human-readable `@title` text, reconciling cleanly on edit/delete/chip-removal.
 */
import type { Agent, ProjectView, Session } from '../../data/types'
import type { MessageMentionRef } from '../../lib/api/protocol'
import { isUntitled } from './sessionTitle'
import { basenameOf } from './workspaces'

export const DEFAULT_EMPTY_AGENT_LIMIT = 4
export const DEFAULT_EXPANDED_AGENT_LIMIT = 30
export const DEFAULT_QUERY_AGENT_LIMIT = 10
export const DEFAULT_EMPTY_SESSION_LIMIT = 24
export const DEFAULT_QUERY_SESSION_LIMIT = 40
export const MAX_DRAFT_MENTION_REFS = 20

export interface MentionQueryMatch {
  readonly start: number
  readonly end: number
  readonly query: string
}

export interface MentionCandidate {
  readonly kind: 'agent' | 'session'
  readonly id: string
  /** Clean display label inserted after `@` in the composer textarea. */
  readonly label: string
  /** Disambiguating context badge shown on the row (project name, short dir, device/role). */
  readonly subtitle?: string
  /** Short ID tag shown inline when two visible session candidates share both title & context. */
  readonly shortId?: string
  /** True when two visible session candidates collide on both title and context. */
  readonly showShortId?: boolean
  /** Full hover tooltip with title, project/cwd, and exact ID. */
  readonly titleAttr: string
  /** Structured reference preserved on pick and forwarded to Hub `deliver()`. */
  readonly ref: MessageMentionRef
  readonly score: number
  readonly lastAtMs: number
}

export interface MentionGroup {
  readonly kind: 'agent' | 'session'
  readonly items: readonly MentionCandidate[]
  /** Total matching candidates in this category before display truncation. */
  readonly totalMatching: number
  /** True when more items exist in this category (e.g. collapsed agent browse list). */
  readonly truncated: boolean
}

export interface MentionMenuState {
  readonly start: number
  readonly end: number
  readonly query: string
  readonly groups: readonly MentionGroup[]
  /** Flat selectable list in exact render order (for ArrowUp / ArrowDown / Enter / Tab). */
  readonly items: readonly MentionCandidate[]
}

export interface BuildMentionMenuInput {
  text: string
  caret?: number
  agents: readonly Agent[]
  sessions: readonly Session[]
  projects?: readonly ProjectView[]
  untitledLabel: string
  currentSessionId?: string
  expandAgents?: boolean
  emptyAgentLimit?: number
  expandedAgentLimit?: number
  queryAgentLimit?: number
  emptySessionLimit?: number
  querySessionLimit?: number
}

/** Detect an active `@query` mention token ending at `caret` (defaults to end of `text`). */
export function detectMentionQuery(text: string, caret?: number): MentionQueryMatch | null {
  const pos = Math.max(0, Math.min(caret ?? text.length, text.length))
  const before = text.slice(0, pos)
  const m = /(?:^|\s)@([^\s@]*)$/.exec(before)
  if (!m) return null
  const query = m[1] ?? ''
  return {
    start: pos - query.length - 1,
    end: pos,
    query,
  }
}

function parseTimeMs(iso: string | undefined): number {
  if (!iso) return 0
  const n = Date.parse(iso)
  return Number.isFinite(n) ? n : 0
}

/** Compact disambiguation tag from a session id (`ses_4_sBhgg2dJcl2DAp` -> `cl2DAp`). */
export function shortMentionId(id: string): string {
  const trimmed = id.trim()
  if (trimmed.length <= 8) return trimmed
  return trimmed.slice(-6)
}

function scoreField(raw: string | undefined, q: string, exact: number, prefix: number, sub: number): number {
  if (!raw || !q) return 0
  const hay = raw.trim().toLowerCase()
  if (!hay) return 0
  if (hay === q) return exact
  if (hay.startsWith(q)) return prefix
  const idx = hay.indexOf(q)
  if (idx < 0) return 0
  const prev = hay[idx - 1]
  if (prev === ' ' || prev === '-' || prev === '_' || prev === '/' || prev === '\\' || prev === '.' || prev === ':') {
    return Math.round((prefix + sub) / 2)
  }
  return sub
}

function formatSessionSubtitle(projectName: string | undefined, cwdShort: string | undefined, agentName: string | undefined): string | undefined {
  if (projectName && cwdShort && cwdShort.toLowerCase() !== projectName.toLowerCase()) {
    return `${projectName} · ${cwdShort}`
  }
  if (projectName) return projectName
  if (cwdShort) return cwdShort
  return agentName || undefined
}

/**
 * Build grouped, ranked `@` mention candidates across all agents and ALL non-archived sessions.
 * Never truncates sessions before filtering, and never lets agents crowd out session candidates.
 */
export function buildMentionMenu(input: BuildMentionMenuInput): MentionMenuState | null {
  const match = detectMentionQuery(input.text, input.caret)
  if (!match) return null

  const q = match.query.trim().toLowerCase()
  const projectById = new Map<string, ProjectView>()
  for (const p of input.projects ?? []) {
    if (p.status === 'archived') continue
    projectById.set(p.id, p)
  }
  const agentById = new Map<string, Agent>()
  for (const a of input.agents) {
    agentById.set(a.id, a)
  }

  // 1) Filter & rank ALL non-archived, normal-privacy sessions (zero pre-truncation).
  const matchedSessions: MentionCandidate[] = []
  for (const s of input.sessions) {
    if (s.state === 'archived') continue
    if (s.privacy && s.privacy !== 'normal') continue
    const label = isUntitled(s.title) ? input.untitledLabel : s.title.trim()
    const ownProject = (!s.noProject && s.projectPin !== 'detached' && s.projectId)
      ? projectById.get(s.projectId)
      : undefined
    const projectName = ownProject?.name?.trim() || undefined
    const cwd = s.cwd?.trim() || undefined
    const cwdShort = cwd ? basenameOf(cwd) : undefined
    const ownerAgent = agentById.get(s.agentId)
    const agentName = ownerAgent?.name?.trim() || undefined
    const deviceName = ownerAgent?.deviceName?.trim() || undefined

    let score = 0
    if (q === '') {
      // Keep current session searchable, but rank other sessions ahead when browsing with empty `@`.
      score = input.currentSessionId && s.id === input.currentSessionId ? 1 : 2
    } else {
      score = Math.max(
        scoreField(label, q, 100, 86, 72),
        scoreField(s.title, q, 100, 86, 72),
        scoreField(s.id, q, 96, 82, 68),
        scoreField(projectName, q, 64, 58, 50),
        scoreField(cwdShort, q, 56, 52, 45),
        scoreField(cwd, q, 44, 40, 36),
        scoreField(agentName, q, 38, 34, 28),
      )
      if (score <= 0) continue
    }

    const subtitle = formatSessionSubtitle(projectName, cwdShort, agentName)
    const shortId = shortMentionId(s.id)
    const titleParts = [label, projectName, cwd, s.id].filter(Boolean)
    matchedSessions.push({
      kind: 'session',
      id: s.id,
      label,
      ...(subtitle ? { subtitle } : {}),
      shortId,
      titleAttr: titleParts.join(' · '),
      ref: {
        kind: 'session',
        id: s.id,
        label,
        ...(ownProject ? { projectId: ownProject.id, projectName: ownProject.name } : {}),
        ...(cwd ? { cwd } : {}),
        ...(s.agentId ? { agentId: s.agentId } : {}),
        ...(agentName ? { agentName } : {}),
        ...(deviceName ? { deviceName } : {}),
      },
      score,
      lastAtMs: parseTimeMs(s.lastAt),
    })
  }

  matchedSessions.sort((a, b) => (
    b.score - a.score
    || b.lastAtMs - a.lastAtMs
    || a.id.localeCompare(b.id)
  ))

  const sessionLimit = q === ''
    ? (input.emptySessionLimit ?? DEFAULT_EMPTY_SESSION_LIMIT)
    : (input.querySessionLimit ?? DEFAULT_QUERY_SESSION_LIMIT)
  const rawVisibleSessions = matchedSessions.slice(0, sessionLimit)

  // Mark shortId visible inline whenever two visible sessions collide on both title and subtitle.
  const collisionCounts = new Map<string, number>()
  for (const item of rawVisibleSessions) {
    const key = `${item.label.toLowerCase()}\0${(item.subtitle ?? '').toLowerCase()}`
    collisionCounts.set(key, (collisionCounts.get(key) ?? 0) + 1)
  }
  const visibleSessions = rawVisibleSessions.map((item) => {
    const key = `${item.label.toLowerCase()}\0${(item.subtitle ?? '').toLowerCase()}`
    return (collisionCounts.get(key) ?? 0) > 1 ? { ...item, showShortId: true } : item
  })

  // 2) Filter & rank ALL visible agents independently (never crowds out sessions).
  const matchedAgents: Array<MentionCandidate & { order: number }> = []
  input.agents.forEach((a, order) => {
    if (a.botStatus === 'deleted') return
    const label = a.name.trim() || a.id
    const ownProject = a.projectId ? projectById.get(a.projectId) : undefined
    const projectName = ownProject?.name?.trim() || undefined
    const deviceName = a.deviceName?.trim() || undefined
    const role = a.role?.trim() || undefined

    let score = 0
    if (q === '') {
      score = 1
    } else {
      score = Math.max(
        scoreField(label, q, 100, 86, 72),
        scoreField(a.id, q, 90, 76, 60),
        scoreField(projectName, q, 58, 54, 46),
        scoreField(deviceName, q, 50, 48, 40),
        scoreField(role, q, 36, 34, 32),
      )
      if (score <= 0) return
    }

    const subtitle = projectName || deviceName || role || undefined
    const titleParts = [label, projectName, deviceName, role, a.id].filter(Boolean)
    matchedAgents.push({
      kind: 'agent',
      id: a.id,
      label,
      ...(subtitle ? { subtitle } : {}),
      titleAttr: titleParts.join(' · '),
      ref: {
        kind: 'agent',
        id: a.id,
        label,
        ...(ownProject ? { projectId: ownProject.id, projectName: ownProject.name } : {}),
        ...(deviceName ? { deviceName } : {}),
      },
      score,
      lastAtMs: 0,
      order,
    })
  })

  if (q !== '') {
    matchedAgents.sort((a, b) => b.score - a.score || a.order - b.order)
  }

  const emptyAgentCap = matchedSessions.length > 0 && !input.expandAgents
    ? (input.emptyAgentLimit ?? DEFAULT_EMPTY_AGENT_LIMIT)
    : (input.expandedAgentLimit ?? DEFAULT_EXPANDED_AGENT_LIMIT)
  const agentLimit = q === ''
    ? emptyAgentCap
    : (input.queryAgentLimit ?? DEFAULT_QUERY_AGENT_LIMIT)
  const visibleAgents: MentionCandidate[] = matchedAgents.slice(0, agentLimit).map(({ order: _o, ...rest }) => rest)

  // 3) Assemble groups; on non-empty query, place the higher-scoring category first.
  const agentGroup: MentionGroup | null = visibleAgents.length > 0
    ? {
        kind: 'agent',
        items: visibleAgents,
        totalMatching: matchedAgents.length,
        truncated: matchedAgents.length > visibleAgents.length,
      }
    : null
  const sessionGroup: MentionGroup | null = visibleSessions.length > 0
    ? {
        kind: 'session',
        items: visibleSessions,
        totalMatching: matchedSessions.length,
        truncated: matchedSessions.length > visibleSessions.length,
      }
    : null

  const groups: MentionGroup[] = []
  const topAgentScore = visibleAgents[0]?.score ?? -1
  const topSessionScore = visibleSessions[0]?.score ?? -1
  const sessionsFirst = q !== '' && sessionGroup !== null && topSessionScore > topAgentScore

  if (sessionsFirst) {
    if (sessionGroup) groups.push(sessionGroup)
    if (agentGroup) groups.push(agentGroup)
  } else {
    if (agentGroup) groups.push(agentGroup)
    if (sessionGroup) groups.push(sessionGroup)
  }

  const items = groups.flatMap((g) => g.items)
  if (items.length === 0) return null
  return {
    start: match.start,
    end: match.end,
    query: match.query,
    groups,
    items,
  }
}

/** Find the first occurrence of `needle` in `haystack` whose span does not overlap any claimed `[start, end)`. */
function findUnclaimedOccurrence(
  haystack: string,
  needle: string,
  claimed: ReadonlyArray<readonly [number, number]>,
): number {
  if (!needle) return -1
  let pos = 0
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos)
    if (idx < 0) return -1
    const end = idx + needle.length
    const overlaps = claimed.some(([s, e]) => idx < e && end > s)
    if (!overlaps) return idx
    pos = idx + 1
  }
  return -1
}

/** Assign each reference its exact non-overlapping `[start, end)` span in `text`, matching longer labels first. */
function assignMentionSpans(
  text: string,
  refs: readonly MessageMentionRef[],
): Map<number, readonly [number, number]> {
  const orderByLen = refs
    .map((r, idx) => ({ r, idx, token: `@${r.label}` }))
    .sort((a, b) => b.token.length - a.token.length || a.idx - b.idx)

  const claimed: Array<readonly [number, number]> = []
  const spans = new Map<number, readonly [number, number]>()

  for (const item of orderByLen) {
    const at = findUnclaimedOccurrence(text, item.token, claimed)
    if (at >= 0) {
      const span: readonly [number, number] = [at, at + item.token.length]
      claimed.push(span)
      spans.set(item.idx, span)
    }
  }
  return spans
}

/**
 * Reconcile structured mention references against the current composer text so editing or
 * deleting `@label` in the textarea automatically drops stale references without ever losing
 * duplicate-title references that are still present in the text.
 *
 * Longer labels claim spans before shorter prefix labels (e.g. `@登录改造` claims its span before
 * `@登录` can falsely match it), while preserving original reference order.
 * Returns the original array reference when unchanged (React render stability).
 */
export function reconcileMentionReferences(
  text: string,
  refs: readonly MessageMentionRef[] | undefined,
): MessageMentionRef[] {
  if (!refs || refs.length === 0) return []
  const spans = assignMentionSpans(text, refs)
  if (spans.size === refs.length) return refs as MessageMentionRef[]
  return refs.filter((_, idx) => spans.has(idx))
}

/**
 * Apply selecting a `@` candidate: inserts clean `@label ` into the textarea while preserving
 * the exact structured `MessageMentionRef` (including `sessionId` for cross-project same-title sessions)
 * in exact left-to-right text occurrence order (even on mid-text insertion before an existing duplicate title).
 */
export function applyMentionPick(
  text: string,
  mention: Pick<MentionMenuState, 'start' | 'end'>,
  candidate: MentionCandidate,
  prevRefs: readonly MessageMentionRef[] | undefined,
): { text: string; caret: number; references: MessageMentionRef[] } {
  const before = text.slice(0, mention.start)
  const after = text.slice(mention.end)
  const needsTrailingSpace = !/^\s/.test(after)
  const inserted = needsTrailingSpace ? `@${candidate.label} ` : `@${candidate.label}`
  const nextText = `${before}${inserted}${after}`
  const caret = before.length + inserted.length + (needsTrailingSpace ? 0 : 1)

  const prev = [...(prevRefs ?? [])]
  const prevSpans = assignMentionSpans(text, prev)
  const existingIdx = prev.findIndex((r) => r.kind === candidate.ref.kind && r.id === candidate.ref.id)

  let ordered: MessageMentionRef[]
  if (existingIdx >= 0) {
    prev[existingIdx] = candidate.ref
    ordered = prev
  } else if (prev.length < MAX_DRAFT_MENTION_REFS) {
    let insertAt = prev.length
    for (let i = 0; i < prev.length; i++) {
      const span = prevSpans.get(i)
      if (span && span[0] >= mention.start) {
        insertAt = i
        break
      }
    }
    ordered = [...prev.slice(0, insertAt), candidate.ref, ...prev.slice(insertAt)]
  } else {
    ordered = prev
  }

  const references = reconcileMentionReferences(nextText, ordered)
  return { text: nextText, caret: Math.min(caret, nextText.length), references }
}

/**
 * Remove one specific structured reference (e.g. clicking `×` on a session reference chip)
 * and remove its exact claimed `@label` span in the textarea without corrupting longer prefix mentions
 * (e.g. removing `@登录` never slices inside `@登录改造`).
 */
export function removeMentionReference(
  text: string,
  refs: readonly MessageMentionRef[] | undefined,
  target: Pick<MessageMentionRef, 'kind' | 'id'>,
): { text: string; references: MessageMentionRef[] } {
  if (!refs || refs.length === 0) return { text, references: [] }
  const targetIdx = refs.findIndex((r) => r.kind === target.kind && r.id === target.id)
  if (targetIdx < 0) return { text, references: [...refs] }

  const spans = assignMentionSpans(text, refs)
  const targetSpan = spans.get(targetIdx)
  const nextRefs = refs.filter((_, idx) => idx !== targetIdx)

  if (!targetSpan) {
    return { text, references: reconcileMentionReferences(text, nextRefs) }
  }

  let cutStart = targetSpan[0]
  let cutEnd = targetSpan[1]
  if (text[cutEnd] === ' ') {
    cutEnd += 1
  } else if (cutStart > 0 && text[cutStart - 1] === ' ' && (cutEnd === text.length || /\s/.test(text[cutEnd]!))) {
    cutStart -= 1
  }
  const nextText = text.slice(0, cutStart) + text.slice(cutEnd)
  return {
    text: nextText,
    references: reconcileMentionReferences(nextText, nextRefs),
  }
}

/** Normalize persisted mention refs loaded from localStorage/sessionStorage. */
export function normalizeMentionRefs(raw: unknown): MessageMentionRef[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: MessageMentionRef[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const kind = rec.kind === 'session' || rec.kind === 'agent' ? rec.kind : null
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    const label = typeof rec.label === 'string' ? rec.label.trim() : ''
    if (!kind || !id || !label) continue
    const key = `${kind}\0${id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      kind,
      id,
      label,
      ...(typeof rec.projectId === 'string' && rec.projectId.trim() ? { projectId: rec.projectId.trim() } : {}),
      ...(typeof rec.projectName === 'string' && rec.projectName.trim() ? { projectName: rec.projectName.trim() } : {}),
      ...(typeof rec.cwd === 'string' && rec.cwd.trim() ? { cwd: rec.cwd.trim() } : {}),
      ...(typeof rec.agentId === 'string' && rec.agentId.trim() ? { agentId: rec.agentId.trim() } : {}),
      ...(typeof rec.agentName === 'string' && rec.agentName.trim() ? { agentName: rec.agentName.trim() } : {}),
      ...(typeof rec.deviceName === 'string' && rec.deviceName.trim() ? { deviceName: rec.deviceName.trim() } : {}),
    })
    if (out.length >= MAX_DRAFT_MENTION_REFS) break
  }
  return out
}

/** Display metadata for one referenced-session chip in the Composer. */
export function sessionRefChipMeta(
  ref: MessageMentionRef,
  allRefs: readonly MessageMentionRef[],
): { label: string; context?: string; shortId?: string; titleAttr: string } {
  const cwdShort = ref.cwd ? basenameOf(ref.cwd) : undefined
  const context = formatSessionSubtitle(ref.projectName, cwdShort, ref.agentName)
  const sameLabelAndContext = allRefs.filter((other) => {
    if (other.kind !== 'session') return false
    const otherCtx = formatSessionSubtitle(other.projectName, other.cwd ? basenameOf(other.cwd) : undefined, other.agentName)
    return other.label.toLowerCase() === ref.label.toLowerCase()
      && (otherCtx ?? '').toLowerCase() === (context ?? '').toLowerCase()
  }).length > 1

  const shortId = sameLabelAndContext ? shortMentionId(ref.id) : undefined
  const titleAttr = [ref.label, ref.projectName, ref.cwd, ref.id].filter(Boolean).join(' · ')
  return {
    label: ref.label,
    ...(context ? { context } : {}),
    ...(shortId ? { shortId } : {}),
    titleAttr,
  }
}
