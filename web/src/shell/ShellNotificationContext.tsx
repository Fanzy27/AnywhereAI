import { createContext, useContext } from 'react'
import type { PageId } from '../lib/router'
import { TopBarNotifications } from '../features/notifications/TopBarNotifications'
import type { ReminderCenterController } from '../features/notifications/useReminderCenter'

export interface ShellNotificationContextValue {
  center: ReminderCenterController
  go: (page: PageId, param?: string) => void
  externalOverlayOpen: boolean
}

const ShellNotificationContext = createContext<ShellNotificationContextValue | null>(null)

export const ShellNotificationProvider = ShellNotificationContext.Provider

export function useShellNotifications(): ShellNotificationContextValue | null {
  return useContext(ShellNotificationContext)
}

/**
 * Renders the shared Shell notification bell & anchored dropdown inside mobile page headers
 * (Today, Inbox, Chat, Docs) without duplicating reminder polling or floating arrival banners.
 */
export function ShellNotificationBell({ className }: { className?: string }) {
  const ctx = useShellNotifications()
  if (!ctx) return null
  return (
    <TopBarNotifications
      center={ctx.center}
      go={ctx.go}
      panelWidth={0}
      externalOverlayOpen={ctx.externalOverlayOpen}
      suppressArrival
      className={className}
    />
  )
}
