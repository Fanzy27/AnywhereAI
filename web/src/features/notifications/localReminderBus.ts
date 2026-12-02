/**
 * Lightweight in-app local reminder bus (used for Settings "Test notification" feedback and local UI reminders).
 * Keeps at most 20 recent notices in memory; does not alter backend reminder delivery.
 */
import { useSyncExternalStore } from 'react'
import type { LocalReminderNotice, ReminderCategory, ReminderTarget } from './reminderCenterModel'

const MAX_LOCAL_NOTICES = 20

let seq = 0
let notices: LocalReminderNotice[] = []
const subs = new Set<() => void>()
const subscribe = (fn: () => void) => { subs.add(fn); return () => { subs.delete(fn) } }
const emit = () => { subs.forEach((fn) => fn()) }

export interface PushLocalReminderInput {
  id?: string
  category?: ReminderCategory
  title: string
  body?: string
  urgent?: boolean
  target?: ReminderTarget
  meta?: string
  createdAt?: number
}

export function pushLocalReminder(input: PushLocalReminderInput): LocalReminderNotice {
  const id = input.id?.trim() || `loc_${Date.now()}_${++seq}`
  const notice: LocalReminderNotice = {
    id,
    category: input.category ?? 'reminder',
    title: input.title,
    body: input.body ?? '',
    createdAt: input.createdAt ?? Date.now(),
    urgent: input.urgent ?? true,
    ...(input.target ? { target: input.target } : {}),
    ...(input.meta ? { meta: input.meta } : {}),
  }
  notices = [notice, ...notices.filter((n) => n.id !== id)].slice(0, MAX_LOCAL_NOTICES)
  emit()
  return notice
}

export function removeLocalReminder(id: string): void {
  const next = notices.filter((n) => n.id !== id)
  if (next.length === notices.length) return
  notices = next
  emit()
}

export function clearLocalReminders(): void {
  if (notices.length === 0) return
  notices = []
  emit()
}

export function useLocalReminders(): LocalReminderNotice[] {
  return useSyncExternalStore(subscribe, () => notices)
}
