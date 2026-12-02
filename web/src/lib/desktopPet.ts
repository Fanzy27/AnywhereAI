/**
 * Desktop Pet bridge types & pure snapshot builder (zero React dependencies; unit-tested in `web/test/desktop-pet.test.ts`).
 *
 * Bridges AnywhereAI's live/demo stores (todos, calendar events, server reminders, pending approvals/questions,
 * running agents, Super Agent `Anywhere` transcript, incoming messages, quiet hours, theme & language) to the
 * Electron transparent Quiet Cat window (`window.aaPet`).
 */
import type { AccentId, Agent, CalEvent, InboxItem, Lang, Session, ThemePref, TodoItem } from '../data/types'
import type { TNode } from './agentEvents'
import type { InboxPending } from './api/inbox'
import type { ServerReminder } from './reminders'

export type DesktopPetScale = 'sm' | 'md' | 'lg'
export type DesktopPetDock = 'bottom' | 'left' | 'right' | 'free'
export type DesktopPetMood = 'idle' | 'working' | 'thinking' | 'waiting' | 'done' | 'sleep'

export interface DesktopPetConfig {
  enabled: boolean
  configured?: boolean
  dock: DesktopPetDock
  scale: DesktopPetScale
  autoSleep: boolean
  showProactivePill: boolean
  anchorX?: number | null
  anchorY?: number | null
}

export interface DesktopPetConfigPatch {
  enabled?: boolean
  scale?: DesktopPetScale
  autoSleep?: boolean
  showProactivePill?: boolean
}

export interface PetWaitingOption {
  id: string
  label: string
  kind: string
}

export interface PetWaitingEntry {
  id: string
  kind: 'approval' | 'question' | 'item'
  source: 'live' | 'demo'
  sessionId: string
  requestId: string
  title: string
  detail: string
  agentName: string
  options: PetWaitingOption[]
  questionId: string
  questionText: string
  allowFreeText: boolean
}

export interface PetTodoEntry {
  id: string
  text: string
  due: string
  overdue: boolean
  priority?: 'high' | 'medium' | 'low'
  project: string
  docPath: string
}

export interface PetEventEntry {
  id: string
  title: string
  start: string
  end: string
  timeLabel: string
  countdownLabel: string
  minutesUntil: number | null
  ongoing: boolean
  allDay: boolean
  location: string
}

export interface PetReminderEntry {
  id: string
  title: string
  body: string
  timeLabel: string
  dueSoon: boolean
}

export interface PetChatAttachmentSummary {
  name: string
  kind: 'image' | 'file'
}

export interface PetChatMessage {
  id: string
  role: 'user' | 'agent'
  text: string
  streaming?: boolean
  at: number
  attachments?: PetChatAttachmentSummary[]
}

export interface PetIncomingMessage {
  id: string
  sessionId: string
  agentName: string
  text: string
  at: number
  isChief?: boolean
}

export interface PetUploadAttachment {
  name: string
  kind: 'image' | 'file'
  mediaType: string
  size?: number
  dataBase64: string
}

export interface DesktopPetSnapshot {
  lang: Lang
  theme: 'light' | 'dark'
  accent: string
  accentHi: string
  live: boolean
  petMood: DesktopPetMood
  quietNow: boolean
  workingCount: number
  waitingCount: number
  openTodoCount: number
  todayEventCount: number
  chiefSessionId: string
  chiefLabel: string
  activeReplySessionId: string
  activeReplyLabel: string
  upcomingAlert: { id: string; title: string; label: string; kind: 'event' | 'reminder' } | null
  waiting: PetWaitingEntry[]
  todos: PetTodoEntry[]
  events: PetEventEntry[]
  reminders: PetReminderEntry[]
  chiefMessages: PetChatMessage[]
  incomingMessages: PetIncomingMessage[]
}

export type DesktopPetAction =
  | { type: 'toggleTodo'; reqId?: string; id: string }
  | { type: 'addTodo'; reqId?: string; text: string }
  | { type: 'quickCapture'; reqId?: string; text: string }
  | { type: 'quickReply'; reqId?: string; text: string; sessionId?: string }
  | { type: 'chatAnywhere'; reqId?: string; text: string; attachments?: PetUploadAttachment[] }
  | {
      type: 'answerPending'
      reqId?: string
      id: string
      source: 'live' | 'demo'
      sessionId?: string
      requestId?: string
      decision?: 'allow_once' | 'allow_always' | 'deny'
      optionId?: string
      optionLabel?: string
      questionId?: string
      message?: string
    }

export interface ElectronPetBridge {
  status(): Promise<{ ok: boolean; value?: DesktopPetConfig }>
  configure(patch: DesktopPetConfigPatch): Promise<{ ok: boolean; value?: DesktopPetConfig }>
  resetPosition(): Promise<{ ok: boolean; value?: DesktopPetConfig }>
  syncSnapshot(snapshot: DesktopPetSnapshot): void
  notifyResult(result: { reqId?: string; ok: boolean; message?: string; celebrate?: boolean }): void
  onAction(cb: (action: DesktopPetAction) => void): () => void
  onConfig(cb: (config: DesktopPetConfig) => void): () => void
}

declare global {
  interface Window {
    aaPet?: ElectronPetBridge
  }
}

export const electronPet = (): ElectronPetBridge | undefined =>
  (typeof window === 'undefined' ? undefined : window.aaPet)

const ACCENT_HEX: Record<AccentId, { hex: string; hi: string }> = {
  ink: { hex: '#d97757', hi: '#f2a88c' },
  terracotta: { hex: '#d97757', hi: '#f2a88c' },
  sage: { hex: '#3d7a60', hi: '#74bf9e' },
  cobalt: { hex: '#43668e', hi: '#7fa7d4' },
  iris: { hex: '#7662b0', hi: '#ae9be3' },
}

export function resolvePetTheme(theme: ThemePref, prefersDark = false): 'light' | 'dark' {
  if (theme === 'dark') return 'dark'
  if (theme === 'light') return 'light'
  return prefersDark ? 'dark' : 'light'
}

function parseHM(hm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hm.trim())
  if (!m) return null
  const h = Number(m[1]), min = Number(m[2])
  if (h < 0 || h > 23 || min < 0 || min > 59) return null
  return h * 60 + min
}

export function isWithinQuietHours(now: Date, quietHours?: { from: string; to: string }): boolean {
  if (!quietHours) return false
  const from = parseHM(quietHours.from)
  const to = parseHM(quietHours.to)
  if (from === null || to === null || from === to) return false
  const cur = now.getHours() * 60 + now.getMinutes()
  return from < to ? (cur >= from && cur < to) : (cur >= from || cur < to)
}

function localYmd(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function fmtHM(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function formatCountdown(mins: number, lang: Lang): string {
  if (mins <= 0) return lang === 'zh' ? '即将开始' : 'Starting now'
  if (mins < 60) return lang === 'zh' ? `${mins} 分钟后` : `in ${mins}m`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  if (lang === 'zh') return m ? `${h} 小时 ${m} 分后` : `${h} 小时后`
  return m ? `in ${h}h ${m}m` : `in ${h}h`
}

/** Extract compact human + assistant message bubbles from a folded `Transcript.nodes` list for the pet Spotlight stream. */
export function extractPetChatMessages(nodes: readonly TNode[], limit = 8): PetChatMessage[] {
  const out: PetChatMessage[] = []
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!
    if (n.k === 'user') {
      const text = (n.text || '').trim()
      const atts: PetChatAttachmentSummary[] = (n.attachments ?? []).slice(0, 4).map((a) => ({
        name: a.name || 'file',
        kind: a.kind === 'image' || (a.mediaType ?? '').startsWith('image/') ? 'image' : 'file',
      }))
      if (!text && atts.length === 0) continue
      out.push({
        id: n.id,
        role: 'user',
        text: text.slice(0, 800),
        at: n.at || 0,
        ...(atts.length ? { attachments: atts } : {}),
      })
    } else if (n.k === 'assistant') {
      const text = (n.text || '').trim()
      if (!text && !n.streaming) continue
      out.push({
        id: n.id,
        role: 'agent',
        text: text.slice(0, 800),
        streaming: Boolean(n.streaming),
        at: n.at || 0,
      })
    }
  }
  return out.slice(-Math.max(1, limit))
}

const PRIO_RANK: Record<string, number> = { high: 0, medium: 1, low: 2 }

export interface BuildPetSnapshotInput {
  now?: Date
  lang: Lang
  theme: ThemePref
  prefersDark?: boolean
  accent: AccentId
  live: boolean
  quietHours?: { from: string; to: string }
  agents: readonly Agent[]
  sessions: readonly Session[]
  todos: readonly TodoItem[]
  events: readonly CalEvent[]
  demoInbox: readonly InboxItem[]
  liveInbox: readonly InboxPending[]
  serverReminders: readonly ServerReminder[]
  chiefMessages?: readonly PetChatMessage[]
  incomingMessages?: readonly PetIncomingMessage[]
}

export function buildDesktopPetSnapshot(input: BuildPetSnapshotInput): DesktopPetSnapshot {
  const now = input.now ?? new Date()
  const todayStr = localYmd(now)
  const nowMs = now.getTime()
  const agentNameById = new Map(input.agents.map((a) => [a.id, a.name]))
  const tone = ACCENT_HEX[input.accent] ?? ACCENT_HEX.ink

  // 1. Waiting items (live pending approvals/questions OR demo inbox items)
  const waiting: PetWaitingEntry[] = input.live
    ? input.liveInbox.slice(0, 8).map((item): PetWaitingEntry => {
        const firstQ = item.questions?.[0]
        const opts: PetWaitingOption[] = item.kind === 'approval' && item.options?.length
          ? item.options.map((o) => ({ id: o.id, label: o.name, kind: o.kind }))
          : firstQ?.options?.length
            ? firstQ.options.map((o) => ({ id: o.id, label: o.label, kind: 'option' }))
            : []
        return {
          id: `${item.sessionId}:${item.requestId}`,
          kind: item.kind === 'approval' ? 'approval' : item.kind === 'question' ? 'question' : 'item',
          source: 'live',
          sessionId: item.sessionId,
          requestId: item.requestId,
          title: item.action || item.title || firstQ?.text || '',
          detail: item.detail || item.title || '',
          agentName: agentNameById.get(item.agentId) || item.agentId || '',
          options: opts,
          questionId: firstQ?.id || '',
          questionText: firstQ?.text || '',
          allowFreeText: item.kind === 'question' && firstQ?.allowOther !== false,
        }
      })
    : input.demoInbox.slice(0, 8).map((item): PetWaitingEntry => {
        const isQ = item.kind === 'question'
        const opts: PetWaitingOption[] = isQ && item.options?.length
          ? item.options.map((label, i) => ({ id: `opt_${i}`, label, kind: 'option' }))
          : [
              { id: 'approve', label: input.lang === 'zh' ? '批准' : 'Approve', kind: 'allow_once' },
              { id: 'reject', label: input.lang === 'zh' ? '拒绝' : 'Reject', kind: 'deny' },
            ]
        return {
          id: item.id,
          kind: isQ ? 'question' : 'approval',
          source: 'demo',
          sessionId: '',
          requestId: item.id,
          title: item.title,
          detail: item.why,
          agentName: agentNameById.get(item.agentId) || '',
          options: opts,
          questionId: isQ ? item.id : '',
          questionText: isQ ? item.why || item.title : '',
          allowFreeText: isQ,
        }
      })

  // 2. Open Todos sorted: overdue -> due today -> priority -> due date
  const openTodos = input.todos.filter((td) => !td.done && td.state !== 'done' && td.state !== 'cancelled')
  const sortedTodos = [...openTodos].sort((a, b) => {
    const aOver = Boolean(a.due && a.due < todayStr)
    const bOver = Boolean(b.due && b.due < todayStr)
    if (aOver !== bOver) return aOver ? -1 : 1
    const aToday = a.due === todayStr
    const bToday = b.due === todayStr
    if (aToday !== bToday) return aToday ? -1 : 1
    const ap = PRIO_RANK[a.priority ?? ''] ?? 3
    const bp = PRIO_RANK[b.priority ?? ''] ?? 3
    if (ap !== bp) return ap - bp
    if (a.due && b.due) return a.due.localeCompare(b.due)
    if (a.due) return -1
    if (b.due) return 1
    return 0
  })

  const todos: PetTodoEntry[] = sortedTodos.slice(0, 8).map((td) => ({
    id: td.id,
    text: td.text,
    due: td.due === todayStr ? (input.lang === 'zh' ? '今天' : 'Today') : (td.due || ''),
    overdue: Boolean(td.due && td.due < todayStr),
    ...(td.priority ? { priority: td.priority } : {}),
    project: td.project || '',
    docPath: td.detailDoc || (typeof td.doc === 'string' ? td.doc : td.doc?.path || ''),
  }))

  // 3. Today's calendar events + imminent schedule alert (within 15 min)
  const dayStartMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0).getTime()
  const dayEndMs = dayStartMs + 24 * 60 * 60 * 1000
  const todayEventsRaw = input.events
    .filter((ev) => {
      if (ev.status === 'cancelled') return false
      const st = new Date(ev.start).getTime()
      const en = new Date(ev.end).getTime()
      if (!Number.isFinite(st)) return false
      const endSafe = Number.isFinite(en) ? en : st + 30 * 60_000
      return st < dayEndMs && endSafe > dayStartMs
    })
    .sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime())

  const events: PetEventEntry[] = []
  let upcomingAlert: DesktopPetSnapshot['upcomingAlert'] = null

  for (const ev of todayEventsRaw) {
    const st = new Date(ev.start)
    const en = new Date(ev.end)
    const stMs = st.getTime()
    const enMs = Number.isFinite(en.getTime()) ? en.getTime() : stMs + 30 * 60_000
    const ongoing = !ev.allDay && stMs <= nowMs && enMs > nowMs
    if (!ev.allDay && enMs <= nowMs) continue
    const minsUntil = ev.allDay ? null : Math.ceil((stMs - nowMs) / 60_000)
    const countdownLabel = !ev.allDay && !ongoing && minsUntil !== null && minsUntil >= 0 && minsUntil <= 60
      ? formatCountdown(minsUntil, input.lang)
      : ''

    if (!upcomingAlert && !ev.allDay && !ongoing && minsUntil !== null && minsUntil >= 0 && minsUntil <= 15) {
      upcomingAlert = {
        id: `ev:${ev.id}:${todayStr}`,
        title: ev.title,
        label: formatCountdown(minsUntil, input.lang),
        kind: 'event',
      }
    }

    events.push({
      id: ev.id,
      title: ev.title,
      start: ev.start,
      end: ev.end,
      timeLabel: ev.allDay ? '' : `${fmtHM(st)}–${fmtHM(en)}`,
      countdownLabel,
      minutesUntil: minsUntil,
      ongoing,
      allDay: Boolean(ev.allDay),
      location: ev.location || '',
    })
  }

  // 4. Server reminders (today or within next 24h)
  const reminders: PetReminderEntry[] = input.serverReminders
    .filter((r) => r.status === 'pending' && r.dueAt >= nowMs - 5 * 60_000 && r.dueAt <= dayEndMs)
    .sort((a, b) => a.dueAt - b.dueAt)
    .slice(0, 6)
    .map((r) => {
      const mins = Math.ceil((r.dueAt - nowMs) / 60_000)
      const dueSoon = mins <= 10
      if (!upcomingAlert && dueSoon) {
        upcomingAlert = {
          id: `rem:${r.id}`,
          title: r.title,
          label: formatCountdown(Math.max(0, mins), input.lang),
          kind: 'reminder',
        }
      }
      return {
        id: r.id,
        title: r.title,
        body: r.body,
        timeLabel: fmtHM(new Date(r.dueAt)),
        dueSoon,
      }
    })

  // 5. Agent activity, mood & Super Agent (Anywhere) session resolution
  const workingCount = input.agents.filter((a) => a.state === 'working').length +
    input.sessions.filter((s) => s.state === 'running').length
  const queuedCount = input.sessions.filter((s) => s.state === 'queued').length
  const quietNow = isWithinQuietHours(now, input.quietHours)

  const chiefMessages = (input.chiefMessages ?? []).slice(-8).map((m) => ({ ...m }))
  const incomingMessages = (input.incomingMessages ?? []).slice(0, 6).map((m) => ({ ...m }))

  let petMood: DesktopPetMood = 'idle'
  if (waiting.length > 0 || upcomingAlert) petMood = 'waiting'
  else if (workingCount > 0 || chiefMessages.some((m) => m.streaming)) petMood = 'working'
  else if (queuedCount > 0) petMood = 'thinking'
  else if (quietNow) petMood = 'sleep'

  const superAgent = input.agents.find((a) => a.kind === 'super')
  const chiefCandidates = superAgent
    ? input.sessions.filter((s) => s.agentId === superAgent.id && s.state !== 'archived')
    : []
  const chiefSession = chiefCandidates.sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || ''))[0]
  const waitingSessionId = waiting[0]?.sessionId || ''
  const activeSession = waitingSessionId
    ? input.sessions.find((s) => s.id === waitingSessionId)
    : chiefSession || input.sessions.find((s) => s.state !== 'archived')

  return {
    lang: input.lang,
    theme: resolvePetTheme(input.theme, input.prefersDark),
    accent: tone.hex,
    accentHi: tone.hi,
    live: input.live,
    petMood,
    quietNow,
    workingCount,
    waitingCount: waiting.length,
    openTodoCount: openTodos.length,
    todayEventCount: events.length,
    chiefSessionId: chiefSession?.id || '',
    chiefLabel: superAgent?.name || 'Anywhere',
    activeReplySessionId: activeSession?.id || chiefSession?.id || '',
    activeReplyLabel: activeSession?.title || superAgent?.name || 'Anywhere',
    upcomingAlert,
    waiting,
    todos,
    events: events.slice(0, 8),
    reminders,
    chiefMessages,
    incomingMessages,
  }
}
