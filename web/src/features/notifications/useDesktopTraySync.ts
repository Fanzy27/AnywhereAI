/**
 * Electron Desktop Menu Bar (Tray) Reminder Bridge.
 *
 * Pure no-op in Web browsers and Mobile apps (when `window.aaTray` is absent).
 * On macOS / desktop Electron:
 *  - Pushes unread/all reminders & brand-new arrival batches from `useReminderCenter` to the
 *    main-process menu bar host (`desktop/src/tray-popover.cjs`).
 *  - Executes mark-read / mark-all-read / open-item / refresh commands triggered from the
 *    menu bar notification box or menu bar popover so renderer & menu bar stay 100% in sync.
 *  - Coordinates arrival popups with the in-app top-right bell (`TopBarNotifications`):
 *    the top-right bell & popover stay visible on Desktop at all times, while auto-popping
 *    arrival cards yield to the OS menu bar alert box when menu bar alerts are active so the
 *    two never double-pop.
 */
import { useEffect, useRef, useState } from 'react'
import { routeHref, type PageId } from '../../lib/router'
import { useLang } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import type { ReminderCenterController } from './useReminderCenter'
import {
  isReportNotificationKind,
  parseHashTarget,
  resolveDesktopArrivalCoordination,
  type ReminderFeedItem,
} from './reminderCenterModel'
import { serializeSummaryParts, type TrayInlinePart } from './reminderSummary'

export interface DesktopTrayState {
  enabled: boolean
  petEnabled: boolean
  active: boolean
  suppressedReason: 'pet_enabled' | 'user_disabled' | null
}

type TrayCommand =
  | { type: 'openItem'; id: string; hash: string }
  | { type: 'markRead'; id: string }
  | { type: 'markAllRead' }
  | { type: 'refresh' }

interface SerializedTrayItem {
  id: string
  category: string
  title: string
  body: string
  titleParts?: TrayInlinePart[]
  bodyParts?: TrayInlinePart[]
  meta?: string
  timeLabel: string
  urgent: boolean
  read: boolean
  hash: string
}

interface ElectronTrayBridge {
  getState(): Promise<{ ok: true; value: DesktopTrayState } | { ok: false }>
  setEnabled(enabled: boolean): Promise<{ ok: true; value: DesktopTrayState } | { ok: false }>
  syncReminders(payload: {
    lang: 'zh' | 'en'
    theme: 'light' | 'dark'
    unreadCount: number
    items: SerializedTrayItem[]
    arrival: {
      seq: number
      items: SerializedTrayItem[]
    } | null
  }): void
  dismissOsNotifications?(match: { keys: string[]; hashes: string[]; all: boolean }): void
  onState(cb: (state: DesktopTrayState) => void): () => void
  onCommand(cb: (cmd: TrayCommand) => void): () => void
}

declare global {
  interface Window {
    aaTray?: ElectronTrayBridge
  }
}

const INACTIVE_STATE: DesktopTrayState = {
  enabled: false,
  petEnabled: false,
  active: false,
  suppressedReason: null,
}

function serializeItem(item: ReminderFeedItem, lang: 'zh' | 'en'): SerializedTrayItem {
  const timeLabel = item.createdAt && Number.isFinite(item.createdAt)
    ? (item.source === 'demo'
        ? relTime(new Date(item.createdAt).toISOString(), lang)
        : relTime(new Date(item.createdAt).toISOString(), lang, new Date()))
    : ''
  const titleParts = serializeSummaryParts(item.richTitle)
  const bodyParts = serializeSummaryParts(item.richBody)
  return {
    id: item.id,
    category: isReportNotificationKind(item.notificationKind) ? 'report' : item.category,
    title: item.title,
    body: item.body,
    ...(titleParts ? { titleParts } : {}),
    ...(bodyParts ? { bodyParts } : {}),
    ...(item.meta ? { meta: item.meta } : {}),
    timeLabel,
    urgent: item.urgent,
    read: item.read,
    hash: routeHref(item.target.page, item.target.param),
  }
}

function currentDocumentTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'light'
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

export function useDesktopTraySync(
  center: ReminderCenterController,
  go: (page: PageId, param?: string) => void,
): { trayAlertsActive: boolean; petEnabled: boolean; suppressInAppArrival: boolean } {
  const lang = useLang()
  const bridge = typeof window !== 'undefined' ? window.aaTray : undefined
  const [trayState, setTrayState] = useState<DesktopTrayState>(INACTIVE_STATE)
  const [trayStateLoaded, setTrayStateLoaded] = useState(!bridge)

  const latestRef = useRef({ center, go })
  latestRef.current = { center, go }

  // Read initial state & subscribe to live updates (toggle clicks / Desktop Pet on-off).
  useEffect(() => {
    if (!bridge) {
      setTrayStateLoaded(true)
      return
    }
    let cancelled = false
    void bridge.getState().then((res) => {
      if (cancelled) return
      if (res && res.ok && res.value) setTrayState(res.value)
      setTrayStateLoaded(true)
    }).catch(() => {
      if (!cancelled) setTrayStateLoaded(true)
    })
    const offState = bridge.onState((next) => {
      if (!cancelled && next) {
        setTrayState(next)
        setTrayStateLoaded(true)
      }
    })
    const offCmd = bridge.onCommand((cmd) => {
      if (!cmd) return
      const { center: c, go: nav } = latestRef.current
      if (cmd.type === 'markAllRead') {
        c.markAllRead()
        return
      }
      if (cmd.type === 'refresh') {
        c.refresh()
        return
      }
      if (cmd.type === 'markRead') {
        const target = c.items.find((x) => x.id === cmd.id)
        if (target) c.markRead(target)
        return
      }
      if (cmd.type === 'openItem') {
        const target = c.items.find((x) => x.id === cmd.id)
        const overrideTarget = cmd.hash ? parseHashTarget(cmd.hash) : null
        if (target) c.openItem(overrideTarget ? { ...target, target: overrideTarget } : target, nav)
        else if (cmd.hash && cmd.hash.startsWith('#/')) window.location.hash = cmd.hash
      }
    })
    return () => {
      cancelled = true
      offState()
      offCmd()
    }
  }, [bridge])

  const handedSeqRef = useRef(0)
  const coord = resolveDesktopArrivalCoordination({
    hasBridge: Boolean(bridge),
    trayStateLoaded,
    trayActive: trayState.active,
  })

  // Push unread reminders & new arrival batches to the macOS menu bar host.
  useEffect(() => {
    if (!bridge) return
    const items = center.items.slice(0, 20).map((it) => serializeItem(it, lang))
    const arrival = center.arrivalBanner && center.arrivalBanner.items.length > 0
      ? {
          seq: center.arrivalBanner.seq,
          items: center.arrivalBanner.items.slice(0, 5).map((it) => serializeItem(it, lang)),
        }
      : null
    bridge.syncReminders({
      lang,
      theme: currentDocumentTheme(),
      unreadCount: center.unreadCount,
      items,
      arrival,
    })
    // Clear renderer arrivalBanner only after handing off to an active OS menu bar alert host;
    // when menu bar alerts are off (or paused by Desktop Pet), let the in-app top-right bell show it.
    if (coord.dismissAfterTrayHandoff && arrival && arrival.seq !== handedSeqRef.current) {
      handedSeqRef.current = arrival.seq
      center.dismissArrival()
    }
  }, [
    bridge,
    lang,
    center.items,
    center.unreadCount,
    center.arrivalBanner,
    center.dismissArrival,
    coord.dismissAfterTrayHandoff,
  ])

  return {
    trayAlertsActive: Boolean(bridge && trayState.active),
    petEnabled: Boolean(bridge && trayState.petEnabled),
    suppressInAppArrival: coord.suppressInAppArrival,
  }
}
