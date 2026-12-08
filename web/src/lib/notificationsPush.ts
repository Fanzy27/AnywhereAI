/**
 * System-notification push for the durable `user_notifications` channel (P2-5 多渠道通知).
 *
 * The hub already stores user-facing notifications (`GET /api/v1/notifications`, read/dismiss/read-all). The settings
 * page renders them, but a notification is only useful if it reaches the user while they are *not* looking at that page.
 * This hook is the shell-level bridge:
 *
 *  - polls `GET /api/v1/notifications?status=unread&limit=20` every 30 s in live mode (demo mode is a no-op);
 *  - shows one OS notification per newly-seen unread id via `notifyNow()` (Electron / Capacitor / Web Notification);
 *  - remembers announced ids in localStorage (`aa.notifications.notified`), so a page refresh never repeats a toast;
 *    entries are pruned after 7 days and the map is capped at 500 ids (same rules as `pendingNotifyPlan`);
 *  - a notification that was marked read / dismissed simply stops being returned by the unread query, so it never
 *    pops again; the id also stays "seen" if it somehow reappears;
 *  - while the app window is in the foreground the toast is still shown by default; a future settings switch can pass
 *    `notifyWhenForeground: false` to keep it quiet (the id is then recorded as handled — the in-app notification center
 *    and the badge are the foreground channel);
 *  - the same poll feeds the Shell's Settings/Notifications badge (unread count), replacing the separate
 *    `limit=1` request the shell used to issue. One poll, one source of truth.
 *
 * Pure planning helpers (`newUnreadNotifications`, `pruneNotified`, `planPushTick`) are exported with no React / DOM so
 * they can be unit-tested by bundling this file with esbuild (see the task report for the ad-hoc check).
 */
import { useEffect, useRef, useSyncExternalStore } from 'react'
import { hubClient, useLiveMode } from './api'
import { clientStream } from './api/clientStream'
import { notifyNow } from './native'
import { isNotificationViewedByTargets, normalizeDocPathKey, notificationTargetHash } from '../features/notifications/reminderCenterModel'
import { claimOsNotificationSlot, getViewedTargets } from '../features/notifications/reminderReadStore'
import { formatReminderPlainText } from '../features/notifications/reminderSummary'

/** localStorage key for announced notification ids. */
export const NOTIFIED_KEY = 'aa.notifications.notified'
/** Poll cadence: matches the Shell's old unread poll and the Core scheduler tick. */
export const PUSH_POLL_MS = 30_000
/** Fetch both unread and recent read rows so the Bell's "All" tab survives page reloads. */
export const PUSH_LIMIT = 40
const KEEP_MS = 7 * 24 * 60 * 60 * 1000
const MAX_SEEN = 500
const FALLBACK_TITLE = 'AnywhereAI'

export interface UserNotification {
  id: number
  kind?: string
  title: string
  body: string
  ref?: string | null
  priority?: number
  agentId?: string | null
  createdAt?: number
  readAt?: number | null
}

/** Announced id → announcement timestamp (ms). Keys are stringified ids because localStorage is string-keyed. */
export type NotifiedMap = Record<string, number>

/**
 * Drop entries older than `keepMs`, cap the map (oldest out) so localStorage cannot grow without bound.
 * Same retention policy as the pending-request notifier: 7 days / 500 ids.
 */
export function pruneNotified(seen: NotifiedMap, now: number, keepMs = KEEP_MS, max = MAX_SEEN): NotifiedMap {
  const out: [string, number][] = []
  for (const [k, at] of Object.entries(seen)) {
    if (Number.isFinite(at) && now - at < keepMs) out.push([k, at])
  }
  out.sort((a, b) => b[1] - a[1])
  return Object.fromEntries(out.slice(0, max))
}

/** Unread notifications this client has never announced. Read/dismissed rows are ignored defensively. */
export function newUnreadNotifications(seen: NotifiedMap, items: readonly UserNotification[]): UserNotification[] {
  const fresh: UserNotification[] = []
  for (const n of items) {
    if (n.readAt != null) continue
    if (seen[String(n.id)] !== undefined) continue
    fresh.push(n)
  }
  return fresh
}

/** Text actually shown by the OS. Server-supplied title/body cleaned of Markdown & raw wikilinks. */
export function notificationText(n: UserNotification): { title: string; body: string } {
  const title = formatReminderPlainText(n.title, 200) || FALLBACK_TITLE
  return { title, body: formatReminderPlainText(n.body, 500) }
}

export interface PushTickOptions {
  now: number
  /** App window in the foreground? (document.visibilityState === 'visible'). */
  foreground?: boolean
  /** Show OS toasts while the app is focused. Default true; a future settings switch may turn this off. */
  notifyWhenForeground?: boolean
}

export interface PushTickPlan {
  /** Fresh unread ids handled by this tick (announced or recorded as handled under the foreground policy). */
  handled: UserNotification[]
  /** Notifications to hand to `notifyNow`, in server order (newest first). */
  notify: UserNotification[]
  /** Seen map after recording this tick's fresh ids (and pruning). Persist it when `handled` is non-empty. */
  seen: NotifiedMap
}

/**
 * Decide one poll's side effects. Pure: the hook only performs the I/O. Every fresh unread id is recorded as handled,
 * even when the foreground policy suppressed the toast — that keeps "one notification per id" true and stops stale
 * toasts from piling up for when the window is backgrounded.
 */
export function planPushTick(seen: NotifiedMap, items: readonly UserNotification[], opts: PushTickOptions): PushTickPlan {
  const fresh = newUnreadNotifications(seen, items)
  const suppressed = (opts.foreground ?? false) && opts.notifyWhenForeground === false
  const next: NotifiedMap = { ...seen }
  for (const n of fresh) next[String(n.id)] = opts.now
  return { handled: fresh, notify: suppressed ? [] : fresh, seen: pruneNotified(next, opts.now) }
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch { return null }
}

/** Previously announced ids; {} when nothing is stored / storage is unavailable. */
export function loadNotified(): NotifiedMap {
  try {
    const raw = storage()?.getItem(NOTIFIED_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    const out: NotifiedMap = {}
    for (const [k, at] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof at === 'number' && Number.isFinite(at)) out[k] = at
    }
    return out
  } catch { return {} }
}

export function saveNotified(seen: NotifiedMap): void {
  try { storage()?.setItem(NOTIFIED_KEY, JSON.stringify(seen)) } catch { /* storage full/unavailable: best effort */ }
}

/** True when the app window is visible (and not minimised). SSR/node-safe. */
export function appInForeground(): boolean {
  return typeof document === 'undefined' ? false : document.visibilityState === 'visible'
}

export interface NotificationPushOptions {
  /** Poll cadence in ms; default 30 s. */
  intervalMs?: number
  /** Unread rows to fetch per poll; default 20. */
  limit?: number
  /** Show OS notifications while the window is focused; default true (a future settings item can pass false). */
  notifyWhenForeground?: boolean
}

/* Shared unread snapshot so TopBarNotifications, Settings > Notifications & Shell nav stay immediately in sync. */
export interface NotificationStoreSnapshot {
  items: UserNotification[]
  unread: number
  hydrated: boolean
}
const EMPTY_NOTIFICATION_SNAPSHOT: NotificationStoreSnapshot = { items: [], unread: 0, hydrated: false }
let sharedSnapshot: NotificationStoreSnapshot = EMPTY_NOTIFICATION_SNAPSHOT
const unreadSubs = new Set<() => void>()
const subscribeUnread = (fn: () => void) => { unreadSubs.add(fn); return () => { unreadSubs.delete(fn) } }
const emitUnread = () => { unreadSubs.forEach((fn) => fn()) }
let activeRefresh: (() => Promise<void>) | null = null

function sameNotifications(a: readonly UserNotification[], b: readonly UserNotification[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!
    if (x.id !== y.id || x.readAt !== y.readAt || x.title !== y.title || x.body !== y.body || x.kind !== y.kind || x.ref !== y.ref) return false
  }
  return true
}

export function setNotificationUnread(n: number): void {
  const next = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  if (next === sharedSnapshot.unread && (next > 0 || sharedSnapshot.items.every((x) => x.readAt != null))) return
  const now = Date.now()
  sharedSnapshot = {
    items: next === 0 ? sharedSnapshot.items.map((x) => (x.readAt == null ? { ...x, readAt: now } : x)) : sharedSnapshot.items,
    unread: next,
    hydrated: sharedSnapshot.hydrated,
  }
  emitUnread()
}

export function setNotificationState(items: readonly UserNotification[], unread?: number, hydrated = true): void {
  const incomingUnread = items.filter((n) => n.readAt == null)
  const nextUnread = unread !== undefined && Number.isFinite(unread) ? Math.max(0, Math.floor(unread)) : incomingUnread.length
  const incomingIds = new Set(items.map((n) => n.id))
  const isUnreadOnlyBatch = items.every((n) => n.readAt == null)
  const now = Date.now()

  // Preserve recently-read items in memory so the "All" tab in the Menu Bar popover and Web Notification Center
  // still lets users review & open notifications they just marked read, without altering the unread poll query.
  const preservedRead: UserNotification[] = []
  for (const prev of sharedSnapshot.items) {
    if (incomingIds.has(prev.id)) continue
    if (prev.readAt != null) preservedRead.push(prev)
    else if (isUnreadOnlyBatch) preservedRead.push({ ...prev, readAt: now })
  }

  const combined = [...items, ...preservedRead]
  combined.sort((a, b) => {
    const aRead = a.readAt != null ? 1 : 0
    const bRead = b.readAt != null ? 1 : 0
    if (aRead !== bRead) return aRead - bRead
    return (b.createdAt ?? 0) - (a.createdAt ?? 0) || b.id - a.id
  })
  const capped = combined.slice(0, Math.max(30, incomingUnread.length))

  if (
    sharedSnapshot.unread === nextUnread
    && sharedSnapshot.hydrated === hydrated
    && sameNotifications(sharedSnapshot.items, capped)
  ) return
  sharedSnapshot = { items: capped, unread: nextUnread, hydrated }
  emitUnread()
}

export function markNotificationReadLocal(id: number): void {
  const target = sharedSnapshot.items.find((n) => n.id === id)
  const wasUnread = Boolean(target && target.readAt == null)
  if (!wasUnread && sharedSnapshot.unread <= 0) return
  const now = Date.now()
  const nextItems = sharedSnapshot.items.map((n) => (n.id === id ? { ...n, readAt: n.readAt ?? now } : n))
  const nextUnread = wasUnread ? Math.max(0, sharedSnapshot.unread - 1) : sharedSnapshot.unread
  sharedSnapshot = { items: nextItems, unread: nextUnread, hydrated: sharedSnapshot.hydrated }
  emitUnread()
}

export async function markUserNotificationRead(id: number): Promise<boolean> {
  const prev = sharedSnapshot
  markNotificationReadLocal(id)
  try {
    await hubClient.post(`/api/v1/notifications/${id}/read`, {})
    return true
  } catch {
    sharedSnapshot = prev
    emitUnread()
    return false
  }
}

export async function markAllUserNotificationsRead(): Promise<boolean> {
  const prev = sharedSnapshot
  const now = Date.now()
  sharedSnapshot = {
    items: prev.items.map((n) => (n.readAt == null ? { ...n, readAt: now } : n)),
    unread: 0,
    hydrated: prev.hydrated,
  }
  emitUnread()
  try {
    await hubClient.post('/api/v1/notifications/read-all', {})
    return true
  } catch {
    sharedSnapshot = prev
    emitUnread()
    return false
  }
}

export async function refreshUserNotifications(): Promise<void> {
  if (activeRefresh) await activeRefresh()
}

export function useNotificationState(): NotificationStoreSnapshot {
  const live = useLiveMode()
  const snap = useSyncExternalStore(subscribeUnread, () => sharedSnapshot)
  return live ? snap : EMPTY_NOTIFICATION_SNAPSHOT
}

export function useNotificationUnread(): number {
  const live = useLiveMode()
  const n = useSyncExternalStore(subscribeUnread, () => sharedSnapshot.unread)
  return live ? n : 0
}

/**
 * Mount once in the Shell. Polls unread `user_notifications` in live mode, pushes new ones as OS notifications and
 * returns the current unread count for the nav badge. Returns 0 in demo mode / without a hub.
 */
export function useNotificationPush(opts: NotificationPushOptions = {}): number {
  const live = useLiveMode()
  const { intervalMs = PUSH_POLL_MS, limit = PUSH_LIMIT, notifyWhenForeground = true } = opts
  const unread = useNotificationUnread()
  const seen = useRef<NotifiedMap | null>(null)
  // Options are read through refs so changing them does not restart the poll (a new poll would re-notify nothing extra,
  // but it would reset the badge to 0 while the first request is in flight).
  const fgPolicy = useRef(notifyWhenForeground)
  useEffect(() => { fgPolicy.current = notifyWhenForeground }, [notifyWhenForeground])

  useEffect(() => {
    if (!live) {
      sharedSnapshot = EMPTY_NOTIFICATION_SNAPSHOT
      emitUnread()
      return
    }
    let stopped = false
    let inFlight = false
    let pendingAgain = false
    let pushTimer: ReturnType<typeof setTimeout> | null = null
    seen.current ??= loadNotified()
    const tick = async () => {
      if (stopped) return
      if (inFlight) { pendingAgain = true; return }
      inFlight = true
      try {
        const r = await hubClient.get<{ notifications?: UserNotification[]; unread?: number }>('/api/v1/notifications', {
          query: { status: 'all', limit },
        })
        if (stopped) return
        const list = Array.isArray(r?.notifications) ? r.notifications : []
        const count = Number.isFinite(r?.unread) ? Number(r.unread) : list.filter((x) => x.readAt == null).length
        setNotificationState(list, count, true)
        const plan = planPushTick(seen.current ?? {}, list, {
          now: Date.now(),
          foreground: appInForeground(),
          notifyWhenForeground: fgPolicy.current,
        })
        seen.current = plan.seen
        if (plan.handled.length > 0) saveNotified(plan.seen)
        const viewedTargets = getViewedTargets()
        for (const n of plan.notify) {
          // Foreground viewing guard: never flash an OS popup if the user is already focused on that exact page/doc/session.
          if (isNotificationViewedByTargets(n, viewedTargets)) continue
          const ref = typeof n.ref === 'string' ? n.ref.trim() : ''
          // Cross-hook OS dedupe slots shared with `usePendingNotifications` & `useReminderAlerts`.
          if (n.kind === 'approval_waiting' && ref.startsWith('sac_') && !claimOsNotificationSlot(`conf:${ref}`)) continue
          if (n.kind === 'calendar_conflict' && ref.startsWith('doc:')) {
            const normDoc = normalizeDocPathKey(ref.slice(4))
            if (normDoc && !claimOsNotificationSlot(`calconf:${normDoc}`)) continue
          }
          if (n.kind === 'reminder_due' && !claimOsNotificationSlot(`rem_title:${n.title.trim().slice(0, 80)}`, 120_000)) continue
          const { title, body } = notificationText(n)
          const hash = notificationTargetHash(n)
          const key = `notif:${n.id}`
          const tags = [key]
          if (n.kind === 'acceptance_stale' && ref.startsWith('#/inbox/')) {
            tags.push(`acc:${ref.slice('#/inbox/'.length)}`)
          }
          const category = n.kind === 'daily_report' || n.kind === 'weekly_report' || n.kind === 'monthly_report' || n.kind === 'brief'
            ? 'reports'
            : n.kind === 'approval_waiting' || n.kind === 'calendar_conflict'
              ? 'approval'
              : (typeof n.priority === 'number' && n.priority >= 2)
                ? 'urgent'
                : 'proactive'
          void notifyNow(title, body, { hash, key, tags, category })
        }
      } catch { /* offline / hub gone: keep the last good unread count and retry next tick */ } finally {
        inFlight = false
        if (!stopped && pendingAgain) {
          pendingAgain = false
          void tick()
        }
      }
    }
    activeRefresh = tick
    void tick()
    const timer = setInterval(() => { void tick() }, Math.max(5_000, intervalMs))
    // Also react promptly when the hub emits `inbox_changed` (e.g. task_review / proactive alerts) instead of waiting 30 s.
    const unsubInbox = clientStream().subscribeInbox(() => {
      if (stopped || pushTimer !== null) return
      pushTimer = setTimeout(() => {
        pushTimer = null
        void tick()
      }, 300)
    })
    return () => {
      stopped = true
      if (activeRefresh === tick) activeRefresh = null
      clearInterval(timer)
      if (pushTimer !== null) clearTimeout(pushTimer)
      unsubInbox()
    }
  }, [live, intervalMs, limit])

  return live ? unread : 0
}
