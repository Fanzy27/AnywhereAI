/**
 * Pure domain model & state-machine helpers for the Desktop / Web Top-Bar Reminder Center.
 * Zero React or DOM dependencies so every routing, merging, deduplication, arrival-detection,
 * and read-map pruning rule is unit-tested directly under `node --test`.
 */
import type { PageId } from '../../lib/router'
import type { InboxItem } from '../../data/types'
import type { TFn } from '../../lib/i18n'
import type { InboxPending } from '../../lib/api/inbox'
import type { Acceptance, ExtractionInboxData } from '../../lib/api/extraction'

const isAcceptanceWaitingAgent = (a: Pick<Acceptance, 'status' | 'turnState'>): boolean =>
  a.status === 'pending' && a.turnState === 'waiting_agent'
const isAcceptanceStaleNoReply = (a: Pick<Acceptance, 'status' | 'turnState'>): boolean =>
  a.status === 'pending' && a.turnState === 'stale_no_reply'
import type { CalendarSyncConflict } from '../../lib/api/calendarSync'
import type { UserNotification } from '../../lib/notificationsPush'
import type { TriggeredReminder } from '../../lib/reminders'
import { formatReminderPlainText, formatReminderSummary } from './reminderSummary.ts'

const pendingKeyOf = (p: Pick<InboxPending, 'sessionId' | 'requestId'>): string => `${p.sessionId}:${p.requestId}`

export type ReminderSource = 'notification' | 'reminder' | 'inbox' | 'extraction' | 'calsync' | 'demo' | 'local'

export type ReminderCategory =
  | 'reminder'
  | 'approval'
  | 'question'
  | 'blocker'
  | 'acceptance'
  | 'reply'
  | 'proposal'
  | 'candidate'
  | 'calendar'
  | 'notice'

export interface ReminderTarget {
  page: PageId
  param?: string
}

export interface ReminderFeedItem {
  /** Stable unique identity across refreshes (used for read state, arrival detection & React keys). */
  id: string
  source: ReminderSource
  category: ReminderCategory
  title: string
  body: string
  /** Optional Markdown-cleaned title preserving clickable `[[path|title]]` wikilinks when present. */
  richTitle?: string
  /** Optional Markdown-cleaned summary preserving clickable `[[path|title]]` wikilinks when present. */
  richBody?: string
  /** Epoch ms; used for recency sorting & relative timestamps. */
  createdAt: number
  /** Visual urgency emphasis (terracotta accent bar & dot). */
  urgent: boolean
  /** Whether the user has read / acknowledged this reminder. */
  read: boolean
  /** In-app navigation target when clicked. */
  target: ReminderTarget
  /** Optional server `user_notifications.id` (for `POST /api/v1/notifications/:id/read`). */
  notificationId?: number
  /** Server notification `kind` when `source === 'notification'`. */
  notificationKind?: string
  /** Optional server `reminders.id`. */
  reminderId?: string
  /** Optional server `acceptances.id` (for `POST /api/v1/acceptances/:id/read` cross-device sync). */
  acceptanceId?: string
  /** Optional compact secondary context (agent / session / calendar provider). */
  meta?: string
}

export interface LocalReminderNotice {
  id: string
  category?: ReminderCategory
  title: string
  body: string
  createdAt: number
  urgent?: boolean
  target?: ReminderTarget
  meta?: string
}

export type ReadTimestampMap = Record<string, number>

export const REMINDER_READ_KEY = 'aa.reminderCenter.read.v1'
export const REMINDER_ANNOUNCED_KEY = 'aa.reminderCenter.announced.v1'
export const DEFAULT_KEEP_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_MAX_MAP = 500
/** Fresh window for unannounced items arriving right before a reload (2 minutes). */
export const FRESH_WINDOW_MS = 2 * 60 * 1000
/** Catch-up window for unannounced unread periodic reports (24 hours: e.g. last night's 23:03 report opened next morning). */
export const REPORT_CATCHUP_WINDOW_MS = 24 * 60 * 60 * 1000

const VALID_PAGES: ReadonlySet<string> = new Set<PageId>(['today', 'inbox', 'chat', 'calendar', 'docs', 'console', 'sources', 'settings'])

export const REPORT_NOTIFICATION_KINDS: ReadonlySet<string> = new Set([
  'report_handoff',
  'daily_digest',
  'morning_brief',
  'evening_brief',
  'weekly_review',
  'monthly_review',
])

export function isReportNotificationKind(kind?: string | null): boolean {
  return typeof kind === 'string' && REPORT_NOTIFICATION_KINDS.has(kind.trim())
}

const URGENT_NOTIFICATION_KINDS = new Set([
  'reminder_due',
  'calendar_soon',
  'todo_due',
  'approval_waiting',
  'task_failed',
  'agent_stuck',
  'task_stall',
  'task_review',
  'acceptance_stale',
  ...REPORT_NOTIFICATION_KINDS,
])

const cleanText = (v: string | undefined | null, max = 240): string =>
  formatReminderPlainText(v, max)

function summaryFields(
  rawTitle: string | undefined | null,
  fallbackTitle: string,
  rawBody: string | undefined | null,
  fallbackBody = '',
): Pick<ReminderFeedItem, 'title' | 'body' | 'richTitle' | 'richBody'> {
  const titleFmt = formatReminderSummary(rawTitle, 160)
  const bodyFmt = formatReminderSummary(rawBody, 280)
  return {
    title: titleFmt.plain || fallbackTitle,
    body: bodyFmt.plain || fallbackBody,
    ...(titleFmt.rich ? { richTitle: titleFmt.rich } : {}),
    ...(bodyFmt.rich ? { richBody: bodyFmt.rich } : {}),
  }
}

/** Convert an in-app `ReminderTarget` to the canonical hash URL matching `lib/router.tsx`. */
export function targetToHash(target: ReminderTarget): string {
  return `#/${target.page}${target.param ? '/' + encodeURIComponent(target.param).replace(/%2F/g, '/') : ''}`
}

/** Parse an internal hash like `#/docs/projects/a` or `#/chat/ses_123` into a safe `ReminderTarget`. */
export function parseHashTarget(hash: string): ReminderTarget | null {
  const trimmed = hash.trim()
  if (!trimmed.startsWith('#/')) return null
  const pathOnly = trimmed.slice(2).split('?')[0] ?? ''
  const [page, ...rest] = pathOnly.split('/')
  if (!page || !VALID_PAGES.has(page)) return null
  const param = rest.length ? decodeURIComponent(rest.join('/')) : undefined
  return param ? { page: page as PageId, param } : { page: page as PageId }
}

/**
 * Resolve where clicking a server `user_notification` should navigate.
 * Mirrors backend `mapPushNotification` (`server/core/src/notifications/service.ts`) plus exact inbox card deep links.
 */
export function resolveNotificationTarget(n: Pick<UserNotification, 'id' | 'kind' | 'ref'>): ReminderTarget {
  const ref = typeof n.ref === 'string' ? n.ref.trim() : ''
  const kind = (n.kind ?? '').trim()

  if (ref.startsWith('#/')) {
    const parsed = parseHashTarget(ref)
    if (parsed) return parsed
  }

  const docTarget: ReminderTarget | undefined = ref.startsWith('doc:') && ref.length > 4
    ? { page: 'docs', param: ref.slice(4) }
    : undefined
  const sessionTarget: ReminderTarget | undefined = ref === 'se_chief' || ref.startsWith('ses_')
    ? { page: 'chat', param: ref }
    : undefined

  if (kind === 'task_review') return { page: 'inbox', param: `rev:${n.id}` }
  if (kind === 'acceptance_stale') return { page: 'inbox' }
  if (kind === 'reminder_due') return docTarget ?? sessionTarget ?? { page: 'today' }
  if (kind === 'calendar_soon') return docTarget ?? { page: 'calendar' }
  if (kind === 'todo_due') return docTarget ?? { page: 'today' }
  if (kind === 'approval_waiting') return sessionTarget ?? { page: 'inbox' }
  if (kind === 'agent_stuck' || kind === 'task_failed' || kind === 'task_stall') {
    return sessionTarget ?? docTarget ?? { page: 'inbox' }
  }
  if (isReportNotificationKind(kind)) {
    return docTarget ?? sessionTarget ?? { page: 'chat', param: 'se_chief' }
  }
  return docTarget ?? sessionTarget ?? { page: 'settings', param: 'notifications' }
}

/** Resolve the exact hash URL for OS / browser / mobile notification click routing. */
export function notificationTargetHash(n: Pick<UserNotification, 'id' | 'kind' | 'ref'>): string {
  return targetToHash(resolveNotificationTarget(n))
}

/** Map a server notification `kind` to a user-facing ReminderCategory. */
export function categoryOfNotification(kind?: string): ReminderCategory {
  switch ((kind ?? '').trim()) {
    case 'reminder_due':
    case 'todo_due':
      return 'reminder'
    case 'calendar_soon':
      return 'calendar'
    case 'task_review':
      return 'acceptance'
    case 'approval_waiting':
      return 'approval'
    case 'agent_stuck':
    case 'task_failed':
    case 'task_stall':
    case 'acceptance_stale':
      return 'blocker'
    default:
      return 'notice'
  }
}

/** Drop entries older than `keepMs` and cap the map (oldest out) so storage stays bounded. */
export function pruneTimestampMap(
  map: ReadTimestampMap,
  now: number,
  keepMs = DEFAULT_KEEP_MS,
  max = DEFAULT_MAX_MAP,
): ReadTimestampMap {
  const out: [string, number][] = []
  for (const [k, at] of Object.entries(map)) {
    if (Number.isFinite(at) && now - at < keepMs) out.push([k, at])
  }
  out.sort((a, b) => b[1] - a[1])
  return Object.fromEntries(out.slice(0, max))
}

export interface BuildLiveFeedInput {
  notifications: readonly UserNotification[]
  triggeredReminders: readonly TriggeredReminder[]
  liveInbox: readonly InboxPending[]
  extraction: ExtractionInboxData
  calendarConflicts: readonly CalendarSyncConflict[]
  localNotices: readonly LocalReminderNotice[]
  readMap: ReadTimestampMap
  t: TFn
  providerLabel?: (provider: CalendarSyncConflict['provider']) => string
}

/**
 * Merge all live-mode reminder/notification sources into a single sorted, deduplicated feed.
 * Order: unread first (newest first), then read (newest first).
 */
export function buildLiveReminderFeed(input: BuildLiveFeedInput): ReminderFeedItem[] {
  const {
    notifications,
    triggeredReminders,
    liveInbox,
    extraction,
    calendarConflicts,
    localNotices,
    readMap,
    t,
    providerLabel,
  } = input
  const items: ReminderFeedItem[] = []
  const seenIds = new Set<string>()
  const push = (item: ReminderFeedItem) => {
    if (seenIds.has(item.id)) return
    seenIds.add(item.id)
    items.push(item)
  }

  // 1. Local / explicit in-app alerts (e.g. Settings "Test notification")
  for (const loc of localNotices) {
    const id = `local:${loc.id}`
    push({
      id,
      source: 'local',
      category: loc.category ?? 'reminder',
      ...summaryFields(loc.title, t('reminders.notify.title'), loc.body),
      createdAt: loc.createdAt,
      urgent: loc.urgent ?? true,
      read: readMap[id] !== undefined,
      target: loc.target ?? { page: 'settings', param: 'notifications' },
      ...(loc.meta ? { meta: loc.meta } : {}),
    })
  }

  // 2. Due server reminders captured by `useReminderAlerts`
  for (const r of triggeredReminders) {
    const id = `rem:${r.id}`
    push({
      id,
      source: 'reminder',
      category: 'reminder',
      ...summaryFields(r.title, t('reminders.notify.title'), r.body),
      createdAt: r.triggeredAt || r.dueAt || r.createdAt || 0,
      urgent: true,
      read: readMap[id] !== undefined,
      target: r.sessionId ? { page: 'chat', param: r.sessionId } : { page: 'today' },
      reminderId: r.id,
    })
  }

  // 3. Durable server `user_notifications`
  for (const n of notifications) {
    const id = `notif:${n.id}`
    const kind = (n.kind ?? '').trim()
    const isRead = n.readAt != null || readMap[id] !== undefined
    push({
      id,
      source: 'notification',
      category: categoryOfNotification(kind),
      ...summaryFields(n.title, t('notifCenter.fallbackTitle'), n.body),
      createdAt: typeof n.createdAt === 'number' && Number.isFinite(n.createdAt) ? n.createdAt : 0,
      urgent: (typeof n.priority === 'number' && n.priority >= 80) || URGENT_NOTIFICATION_KINDS.has(kind),
      read: isRead,
      target: resolveNotificationTarget(n),
      notificationId: n.id,
      notificationKind: kind || undefined,
    })
  }

  // 4. Live pending agent approvals & questions (`GET /api/v1/inbox`)
  for (const p of liveInbox) {
    const key = pendingKeyOf(p)
    const id = `inbox:${key}`
    const firstQ = p.questions?.[0]?.text
    push({
      id,
      source: 'inbox',
      category: p.kind === 'question' ? 'question' : 'approval',
      ...summaryFields(
        p.title,
        t('inbox.live.untitled'),
        p.action ?? p.detail ?? firstQ,
        t(p.kind === 'question' ? 'inbox.live.kind.question' : 'inbox.live.kind.approval'),
      ),
      createdAt: p.askedAt || 0,
      urgent: true,
      read: readMap[id] !== undefined,
      target: { page: 'inbox', param: key },
      ...(p.agentId ? { meta: p.agentId } : {}),
    })
  }

  // 5. Extraction queue: proposals, acceptances / blockers / agent replies, candidates, session confirmations
  for (const p of extraction.proposals) {
    const id = `ext:prop:${p.id}`
    push({
      id,
      source: 'extraction',
      category: 'proposal',
      ...summaryFields(p.title, t('inbox.notify.ext.proposal'), p.goal || p.message),
      createdAt: p.updatedAt || p.createdAt || 0,
      urgent: p.risk === 'high',
      read: readMap[id] !== undefined,
      target: { page: 'inbox', param: p.id },
    })
  }

  for (const a of extraction.acceptances) {
    // Waiting-on-assistant cards are inactive (must not nag user or count in unread badges).
    // Stale no-reply cards surface via their single durable server `acceptance_stale` notification
    // (avoiding duplicates and preserving server-authoritative cross-device read state).
    if (isAcceptanceWaitingAgent(a) || isAcceptanceStaleNoReply(a)) continue
    const isBlocker = a.cardKind === 'blocker'
    const lastAgentReply = a.replies && a.replies.length > 0
      ? [...a.replies].reverse().find((r) => r.by === 'agent')
      : undefined
    const rawBaseTitle = a.title ?? a.actionNeeded ?? a.summary
    const fallbackTitle = t(isBlocker ? 'inbox.notify.ext.blocker' : 'inbox.notify.ext.acceptance')
    if (lastAgentReply) {
      const id = `ext:acc:${a.id}:rep:${lastAgentReply.id}`
      const owner = cleanText(a.ownerName, 40) || 'Anywhere'
      const activeAt = lastAgentReply.createdAt || a.updatedAt || a.createdAt || 0
      const serverRead = a.readAt !== undefined && a.readAt >= activeAt
      push({
        id,
        source: 'extraction',
        category: 'reply',
        ...summaryFields(rawBaseTitle, fallbackTitle, `${owner}：${lastAgentReply.text}`),
        createdAt: activeAt,
        urgent: true,
        read: serverRead || readMap[id] !== undefined,
        target: { page: 'inbox', param: a.id },
        acceptanceId: a.id,
        ...(a.projectName ? { meta: a.projectName } : {}),
      })
    } else {
      const id = `ext:acc:${a.id}`
      const rawBody = isBlocker ? (a.actionNeeded || a.context || a.summary) : (a.summary || a.context)
      const activeAt = a.updatedAt || a.createdAt || 0
      const serverRead = a.readAt !== undefined && a.readAt >= activeAt
      push({
        id,
        source: 'extraction',
        category: isBlocker ? 'blocker' : 'acceptance',
        ...summaryFields(rawBaseTitle, fallbackTitle, rawBody),
        createdAt: activeAt,
        urgent: isBlocker,
        read: serverRead || readMap[id] !== undefined,
        target: { page: 'inbox', param: a.id },
        acceptanceId: a.id,
        ...(a.projectName ? { meta: a.projectName } : a.ownerName ? { meta: a.ownerName } : {}),
      })
    }
  }

  for (const c of extraction.confirmations ?? []) {
    const id = `ext:conf:${c.id}`
    const title = c.privacy === 'normal'
      ? (cleanText(c.sessionTitle, 160) || t('inbox.live.untitled'))
      : t('inbox.extract.confirm.privateTitle')
    const actionLabel = t(c.action === 'agent_stop' ? 'inbox.extract.confirm.agentStop' : 'inbox.extract.confirm.sessionArchive')
    push({
      id,
      source: 'extraction',
      category: 'approval',
      title,
      body: actionLabel,
      createdAt: c.createdAt || 0,
      urgent: true,
      read: readMap[id] !== undefined,
      target: { page: 'inbox', param: c.id },
    })
  }

  for (const c of extraction.candidates.filter((x) => x.kind !== 'task')) {
    const id = `ext:cand:${c.id}`
    push({
      id,
      source: 'extraction',
      category: 'candidate',
      ...summaryFields(c.title, t('inbox.notify.ext.candidate'), c.evidence?.[0]?.quote),
      createdAt: c.createdAt || 0,
      urgent: false,
      read: readMap[id] !== undefined,
      target: { page: 'inbox', param: c.id },
    })
  }

  // 6. Calendar sync conflicts
  for (const c of calendarConflicts) {
    const id = `calsync:${c.id}`
    const title = cleanText(c.remote.title || c.local.title, 160) || t('inbox.sync.kind')
    const provider = c.connectionName || (providerLabel ? providerLabel(c.provider) : c.provider)
    push({
      id,
      source: 'calsync',
      category: 'calendar',
      title,
      body: t('inbox.notify.sync.body', { title, provider }),
      createdAt: c.createdAt || 0,
      urgent: true,
      read: readMap[id] !== undefined,
      target: { page: 'inbox', param: c.id },
      meta: provider,
    })
  }

  return sortFeed(items)
}

export interface BuildDemoFeedInput {
  demoInbox: readonly InboxItem[]
  localNotices: readonly LocalReminderNotice[]
  readMap: ReadTimestampMap
  t: TFn
}

export function buildDemoReminderFeed(input: BuildDemoFeedInput): ReminderFeedItem[] {
  const { demoInbox, localNotices, readMap, t } = input
  const items: ReminderFeedItem[] = []
  const seenIds = new Set<string>()
  const push = (item: ReminderFeedItem) => {
    if (seenIds.has(item.id)) return
    seenIds.add(item.id)
    items.push(item)
  }

  for (const loc of localNotices) {
    const id = `local:${loc.id}`
    push({
      id,
      source: 'local',
      category: loc.category ?? 'reminder',
      ...summaryFields(loc.title, t('reminders.notify.title'), loc.body),
      createdAt: loc.createdAt,
      urgent: loc.urgent ?? true,
      read: readMap[id] !== undefined,
      target: loc.target ?? { page: 'inbox' },
      ...(loc.meta ? { meta: loc.meta } : {}),
    })
  }

  for (const item of demoInbox) {
    const id = `demo:${item.id}`
    const ts = Date.parse(item.createdAt)
    const category: ReminderCategory =
      item.kind === 'question' ? 'question'
      : item.kind === 'conflict' ? 'calendar'
      : item.kind === 'proposal' ? 'proposal'
      : item.kind === 'confirm' ? 'approval'
      : 'candidate'
    push({
      id,
      source: 'demo',
      category,
      ...summaryFields(item.title, '', item.why || item.source?.quote),
      createdAt: Number.isFinite(ts) ? ts : 0,
      urgent: item.urgency === 'blocking',
      read: readMap[id] !== undefined,
      target: { page: 'inbox', param: item.id },
      ...(item.source?.source ? { meta: item.source.source } : {}),
    })
  }

  return sortFeed(items)
}

function sortFeed(items: ReminderFeedItem[]): ReminderFeedItem[] {
  return [...items].sort((a, b) => {
    if (a.read !== b.read) return a.read ? 1 : -1
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt
    if (a.urgent !== b.urgent) return a.urgent ? -1 : 1
    return a.id.localeCompare(b.id)
  })
}

export interface ArrivalComputation {
  /** Newly arrived unread items that should pop the Top-Bar Notification Box right now. */
  arrivals: ReminderFeedItem[]
  /** Next in-memory known IDs set (contains every item seen in hydrated sources). */
  nextKnownIds: Set<string>
  /** Next persisted announced map (only updated when `arrivals.length > 0`). */
  nextAnnouncedMap: ReadTimestampMap
  announcedChanged: boolean
}

/**
 * Pure arrival detector:
 * - While a source is still hydrating its initial snapshot, its existing items are seeded silently into `knownIds`
 *   so cold-booting with old unread reminders lights up the top-bar badge without blasting a popup.
 *   Exception: an unannounced item created very recently (`now - createdAt <= freshWindowMs`) or explicitly pushed
 *   via the `local` / freshly-triggered `reminder` channel still surfaces once.
 * - Once a source has seeded, ANY new unread item ID not yet in `knownIds` pops the Top-Bar Notification Box!
 */
export function computeArrivalBatch(opts: {
  items: readonly ReminderFeedItem[]
  knownIds: ReadonlySet<string>
  announcedMap: ReadTimestampMap
  seededSources: ReadonlySet<ReminderSource>
  now: number
  mountTime: number
  freshWindowMs?: number
}): ArrivalComputation {
  const { items, knownIds, announcedMap, seededSources, now, mountTime, freshWindowMs = FRESH_WINDOW_MS } = opts
  const nextKnownIds = new Set(knownIds)
  const arrivals: ReminderFeedItem[] = []
  let announcedChanged = false
  let nextAnnouncedMap = announcedMap

  for (const item of items) {
    const alreadyKnown = knownIds.has(item.id)
    nextKnownIds.add(item.id)
    if (alreadyKnown || item.read) continue

    const isSeeded = seededSources.has(item.source)
    const alreadyAnnounced = announcedMap[item.id] !== undefined
    const isFreshRecent = !alreadyAnnounced && item.createdAt > 0 && now - item.createdAt >= -30_000 && now - item.createdAt <= freshWindowMs
    // Unannounced unread periodic reports (or quiet-digest summaries pointing to a report doc) generated while the user
    // was away (e.g. 23:03 / 07:30) still surface ONCE on app open within 24 hours so users never miss their daily report.
    const isUnannouncedReport =
      !alreadyAnnounced
      && item.source === 'notification'
      && (isReportNotificationKind(item.notificationKind) || (item.notificationKind === 'quiet_digest' && item.target.page === 'docs'))
      && item.createdAt > 0
      && now - item.createdAt >= -30_000
      && now - item.createdAt <= REPORT_CATCHUP_WINDOW_MS
    const isImmediateChannel =
      item.source === 'local'
      || (item.source === 'reminder' && item.createdAt >= mountTime)

    if (isSeeded || isImmediateChannel || isFreshRecent || isUnannouncedReport) {
      arrivals.push(item)
      if (!alreadyAnnounced) {
        if (!announcedChanged) nextAnnouncedMap = { ...announcedMap }
        nextAnnouncedMap[item.id] = now
        announcedChanged = true
      }
    }
  }

  if (announcedChanged) {
    nextAnnouncedMap = pruneTimestampMap(nextAnnouncedMap, now)
  }

  return { arrivals, nextKnownIds, nextAnnouncedMap, announcedChanged }
}
