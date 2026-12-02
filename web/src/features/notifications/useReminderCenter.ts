/**
 * React hook powering the Top-Bar Reminder Center & Arrival Notification Box.
 * Aggregates existing live/demo stores (zero duplicate polling, zero backend changes)
 * and tracks read state, newly-arrived notification popups, and click-to-navigate actions.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PageId } from '../../lib/router'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { useLiveInbox } from '../../lib/api/inbox'
import { activeAcceptancesOf, markAcceptanceRead, useExtractionInbox } from '../../lib/api/extraction'
import { syncProviderName, useCalendarSync } from '../../lib/api/calendarSync'
import {
  markAllUserNotificationsRead,
  markUserNotificationRead,
  refreshUserNotifications,
  useNotificationState,
} from '../../lib/notificationsPush'
import { useTriggeredReminders } from '../../lib/reminders'
import { useLocalReminders } from './localReminderBus'
import {
  buildDemoReminderFeed,
  buildLiveReminderFeed,
  computeArrivalBatch,
  pruneTimestampMap,
  REMINDER_ANNOUNCED_KEY,
  REMINDER_READ_KEY,
  type ReadTimestampMap,
  type ReminderFeedItem,
  type ReminderSource,
} from './reminderCenterModel'

function loadMap(key: string): ReadTimestampMap {
  try {
    if (typeof localStorage === 'undefined') return {}
    const raw = localStorage.getItem(key)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    const out: ReadTimestampMap = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
    }
    return pruneTimestampMap(out, Date.now())
  } catch { return {} }
}

function saveMap(key: string, map: ReadTimestampMap): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, JSON.stringify(map))
  } catch { /* best effort */ }
}

export interface ArrivalBannerState {
  items: ReminderFeedItem[]
  arrivedAt: number
  seq: number
}

export interface ReminderCenterController {
  items: ReminderFeedItem[]
  unreadItems: ReminderFeedItem[]
  unreadCount: number
  /** Server-unread count for user_notifications + triggered reminders (helps Shell badge stay accurate). */
  extraUnreadCount: number
  arrivalBanner: ArrivalBannerState | null
  pulseSeq: number
  markRead: (item: ReminderFeedItem, opts?: { localOnly?: boolean }) => void
  markAllRead: () => void
  openItem: (item: ReminderFeedItem, go: (page: PageId, param?: string) => void) => void
  dismissArrival: () => void
  refresh: () => void
}

export function useReminderCenter(opts: { enabled?: boolean } = {}): ReminderCenterController {
  const { enabled = true } = opts
  const live = useLiveMode()
  const t = useT()
  const { inbox: demoInbox } = useStore()
  const notifState = useNotificationState()
  const triggeredReminders = useTriggeredReminders()
  const liveInbox = useLiveInbox()
  const ext = useExtractionInbox()
  const calSync = useCalendarSync()
  const localNotices = useLocalReminders()

  const [readMap, setReadMap] = useState<ReadTimestampMap>(() => loadMap(REMINDER_READ_KEY))
  const [arrivalBanner, setArrivalBanner] = useState<ArrivalBannerState | null>(null)
  const [pulseSeq, setPulseSeq] = useState(0)

  const mountTimeRef = useRef(Date.now())
  const knownIdsRef = useRef<Set<string>>(new Set())
  const announcedMapRef = useRef<ReadTimestampMap | null>(null)
  const seededSourcesRef = useRef<Set<ReminderSource>>(new Set())
  const seqRef = useRef(0)
  // Track per-source loading transitions so we only mark live async stores as seeded once their first load settles.
  const sawLoadingRef = useRef({ inbox: false, extraction: false, calsync: false })

  // Reset hydration tracking when switching between Demo and Live mode.
  const prevLiveRef = useRef(live)
  useEffect(() => {
    if (prevLiveRef.current === live) return
    prevLiveRef.current = live
    mountTimeRef.current = Date.now()
    knownIdsRef.current = new Set()
    seededSourcesRef.current = new Set()
    sawLoadingRef.current = { inbox: false, extraction: false, calsync: false }
    setArrivalBanner(null)
  }, [live])

  const items = useMemo<ReminderFeedItem[]>(() => {
    if (live) {
      return buildLiveReminderFeed({
        notifications: notifState.items,
        triggeredReminders,
        liveInbox: liveInbox.data,
        extraction: ext.data,
        calendarConflicts: calSync.conflicts,
        localNotices,
        readMap,
        t,
        providerLabel: (p) => syncProviderName(p, t),
      })
    }
    return buildDemoReminderFeed({
      demoInbox,
      localNotices,
      readMap,
      t,
    })
  }, [
    live,
    notifState.items,
    triggeredReminders,
    liveInbox.data,
    ext.data,
    calSync.conflicts,
    localNotices,
    demoInbox,
    readMap,
    t,
  ])

  const unreadItems = useMemo(() => items.filter((x) => !x.read), [items])
  const unreadCount = unreadItems.length
  const extraUnreadCount = useMemo(() => {
    const activeAccIds = new Set(activeAcceptancesOf(ext.data).map((a) => a.id))
    return unreadItems.filter((x) => {
      if (x.source === 'reminder' || x.source === 'local') return true
      if (x.source !== 'notification') return false
      // Stale acceptance notifications correspond to an active acceptance already counted in `livePending` (`ext.count`).
      if (x.notificationKind === 'acceptance_stale' && x.target.page === 'inbox' && x.target.param && activeAccIds.has(x.target.param)) {
        return false
      }
      return true
    }).length
  }, [unreadItems, ext.data])

  // Detect brand-new unread arrivals and surface the anchored Top-Bar Notification Box.
  useEffect(() => {
    if (!enabled) return
    const now = Date.now()
    announcedMapRef.current ??= loadMap(REMINDER_ANNOUNCED_KEY)

    const { arrivals, nextKnownIds, nextAnnouncedMap, announcedChanged } = computeArrivalBatch({
      items,
      knownIds: knownIdsRef.current,
      announcedMap: announcedMapRef.current,
      seededSources: seededSourcesRef.current,
      now,
      mountTime: mountTimeRef.current,
    })
    knownIdsRef.current = nextKnownIds
    if (announcedChanged) {
      announcedMapRef.current = nextAnnouncedMap
      saveMap(REMINDER_ANNOUNCED_KEY, nextAnnouncedMap)
    }

    // Mark sources as seeded AFTER their first settled snapshot has been absorbed into `knownIdsRef`.
    if (live) {
      if (notifState.hydrated) seededSourcesRef.current.add('notification')
      if (liveInbox.loading) sawLoadingRef.current.inbox = true
      else if (sawLoadingRef.current.inbox || liveInbox.data.length > 0 || now - mountTimeRef.current > 1500) {
        seededSourcesRef.current.add('inbox')
      }
      if (ext.loading) sawLoadingRef.current.extraction = true
      else if (sawLoadingRef.current.extraction || ext.count > 0 || now - mountTimeRef.current > 1500) {
        seededSourcesRef.current.add('extraction')
      }
      if (calSync.loading) sawLoadingRef.current.calsync = true
      else if (sawLoadingRef.current.calsync || calSync.count > 0 || now - mountTimeRef.current > 1500) {
        seededSourcesRef.current.add('calsync')
      }
      seededSourcesRef.current.add('reminder')
      seededSourcesRef.current.add('local')
    } else {
      seededSourcesRef.current.add('demo')
      seededSourcesRef.current.add('local')
    }

    if (arrivals.length > 0) {
      seqRef.current += 1
      const seq = seqRef.current
      setPulseSeq(seq)
      setArrivalBanner((prev) => {
        const merged = [...arrivals]
        if (prev) {
          const ids = new Set(merged.map((x) => x.id))
          for (const old of prev.items) {
            if (!ids.has(old.id)) merged.push(old)
          }
        }
        return { items: merged.slice(0, 5), arrivedAt: now, seq }
      })
    }
  }, [
    enabled,
    live,
    items,
    notifState.hydrated,
    liveInbox.loading,
    liveInbox.data.length,
    ext.loading,
    ext.count,
    calSync.loading,
    calSync.count,
  ])

  // Fallback: if live stores were already settled before mount (e.g., remount after onboarding with empty lists),
  // ensure sources are marked seeded shortly after mount so subsequent live arrivals always surface.
  useEffect(() => {
    if (!enabled || !live) return
    const timer = window.setTimeout(() => {
      if (!liveInbox.loading) seededSourcesRef.current.add('inbox')
      if (!ext.loading) seededSourcesRef.current.add('extraction')
      if (!calSync.loading) seededSourcesRef.current.add('calsync')
    }, 1500)
    return () => window.clearTimeout(timer)
  }, [enabled, live, liveInbox.loading, ext.loading, calSync.loading])

  // Keep arrivalBanner synced if any item inside it gets resolved or marked read elsewhere.
  useEffect(() => {
    setArrivalBanner((prev) => {
      if (!prev) return null
      const unreadById = new Map(unreadItems.map((x) => [x.id, x]))
      const stillUnread = prev.items
        .map((x) => unreadById.get(x.id))
        .filter((x): x is ReminderFeedItem => x !== undefined)
      if (stillUnread.length === 0) return null
      if (stillUnread.length === prev.items.length && stillUnread.every((x, i) => x === prev.items[i])) return prev
      return { ...prev, items: stillUnread }
    })
  }, [unreadItems])

  const recordReadIds = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return
    const now = Date.now()
    setReadMap((prev) => {
      const next = { ...prev }
      for (const id of ids) next[id] = now
      const pruned = pruneTimestampMap(next, now)
      saveMap(REMINDER_READ_KEY, pruned)
      return pruned
    })
  }, [])

  const markRead = useCallback((item: ReminderFeedItem, callOpts?: { localOnly?: boolean }) => {
    if (item.source === 'notification' && item.notificationId !== undefined && !callOpts?.localOnly) {
      void markUserNotificationRead(item.notificationId)
    }
    if (live && item.source === 'extraction' && item.acceptanceId && !callOpts?.localOnly) {
      void markAcceptanceRead(item.acceptanceId)
    }
    recordReadIds([item.id])
    setArrivalBanner((prev) => {
      if (!prev) return null
      const rest = prev.items.filter((x) => x.id !== item.id)
      return rest.length > 0 ? { ...prev, items: rest } : null
    })
  }, [live, recordReadIds])

  const markAllRead = useCallback(() => {
    const unreadNotifs = unreadItems.filter((x) => x.source === 'notification' && x.notificationKind !== 'task_review')
    if (live && unreadNotifs.length > 0) {
      // If all unread server notifications are non-review, call read-all; otherwise mark each non-review read so pending review cards stay actionable in Inbox.
      const hasReviewNotif = unreadItems.some((x) => x.source === 'notification' && x.notificationKind === 'task_review')
      if (!hasReviewNotif) {
        void markAllUserNotificationsRead()
      } else {
        for (const n of unreadNotifs) {
          if (n.notificationId !== undefined) void markUserNotificationRead(n.notificationId)
        }
      }
    }
    if (live) {
      const accIds = new Set(
        unreadItems
          .filter((x) => x.source === 'extraction' && x.acceptanceId)
          .map((x) => x.acceptanceId!),
      )
      for (const accId of accIds) void markAcceptanceRead(accId)
    }
    recordReadIds(unreadItems.map((x) => x.id))
    setArrivalBanner(null)
  }, [live, unreadItems, recordReadIds])

  const dismissArrival = useCallback(() => {
    setArrivalBanner(null)
  }, [])

  const openItem = useCallback((item: ReminderFeedItem, go: (page: PageId, param?: string) => void) => {
    // Keep server `task_review` notifications unread until the user clicks Accept/Reject in Inbox (LiveInbox queries `status=unread`).
    const keepServerUnread = item.source === 'notification' && item.notificationKind === 'task_review'
    markRead(item, { localOnly: keepServerUnread })
    setArrivalBanner(null)
    go(item.target.page, item.target.param)
  }, [markRead])

  const refresh = useCallback(() => {
    if (!live) return
    void refreshUserNotifications()
    void liveInbox.refresh()
    void ext.refresh()
    void calSync.refresh()
  }, [live, liveInbox, ext, calSync])

  return {
    items,
    unreadItems,
    unreadCount,
    extraUnreadCount,
    arrivalBanner,
    pulseSeq,
    markRead,
    markAllRead,
    openItem,
    dismissArrival,
    refresh,
  }
}
