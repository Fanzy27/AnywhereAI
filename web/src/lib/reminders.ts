/**
 * Server reminders (2026-11-23): the hub stores time-based alerts; the shell schedules upcoming ones as native
 * local notifications (phone) and alerts on due ones (desktop / browser). The server table is the source of truth.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { hubClient, useHub } from './api'
import { notifyNow } from './native'
import { useStore } from './store'
import { useT } from './i18n'
import { formatReminderPlainText } from '../features/notifications/reminderSummary'

export interface ServerReminder {
  id: string
  title: string
  body: string
  dueAt: number
  status: string
  sessionId?: string
  agentId?: string
  createdAt?: number
}

export interface TriggeredReminder extends ServerReminder {
  triggeredAt: number
}

const TRIGGERED_KEY = 'aa.reminders.triggered.v1'
const TRIGGERED_KEEP_MS = 7 * 24 * 60 * 60 * 1000
const TRIGGERED_MAX = 50

function loadTriggered(): TriggeredReminder[] {
  try {
    if (typeof localStorage === 'undefined') return []
    const raw = localStorage.getItem(TRIGGERED_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const now = Date.now()
    return parsed
      .filter((x): x is TriggeredReminder =>
        Boolean(x) && typeof x === 'object'
        && typeof (x as TriggeredReminder).id === 'string'
        && typeof (x as TriggeredReminder).title === 'string'
        && typeof (x as TriggeredReminder).triggeredAt === 'number'
        && now - (x as TriggeredReminder).triggeredAt < TRIGGERED_KEEP_MS,
      )
      .slice(0, TRIGGERED_MAX)
  } catch { return [] }
}

function saveTriggered(list: readonly TriggeredReminder[]): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(TRIGGERED_KEY, JSON.stringify(list.slice(0, TRIGGERED_MAX)))
  } catch { /* best effort */ }
}

let triggeredStore: TriggeredReminder[] = loadTriggered()
const triggeredSubs = new Set<() => void>()
const subscribeTriggered = (fn: () => void) => { triggeredSubs.add(fn); return () => { triggeredSubs.delete(fn) } }
const emitTriggered = () => { triggeredSubs.forEach((fn) => fn()) }

export function pushTriggeredReminder(item: ServerReminder, triggeredAt = Date.now()): void {
  if (triggeredStore.some((x) => x.id === item.id)) return
  const next: TriggeredReminder[] = [{ ...item, triggeredAt }, ...triggeredStore].slice(0, TRIGGERED_MAX)
  triggeredStore = next
  saveTriggered(next)
  emitTriggered()
}

export function useTriggeredReminders(): TriggeredReminder[] {
  return useSyncExternalStore(subscribeTriggered, () => triggeredStore)
}

type ListResponse = {
  reminders: Array<{
    id: string
    title: string
    body: string
    dueAt: number
    status: string
    sessionId?: string
    agentId?: string
    createdAt?: number
  }>
}
const map = (r: ListResponse['reminders']): ServerReminder[] => r.map((x) => ({
  id: x.id,
  title: x.title,
  body: x.body,
  dueAt: x.dueAt,
  status: x.status,
  ...(x.sessionId ? { sessionId: x.sessionId } : {}),
  ...(x.agentId ? { agentId: x.agentId } : {}),
  ...(typeof x.createdAt === 'number' ? { createdAt: x.createdAt } : {}),
}))
const fmt = (r: ServerReminder) => {
  const title = formatReminderPlainText(r.title, 160)
  const body = formatReminderPlainText(r.body, 280)
  return `${title}${body ? ' — ' + body : ''}`
}

/** Pending reminders, refreshed once a minute; empty without a hub. */
export function useServerReminders(): ServerReminder[] {
  const hub = useHub()
  const [items, setItems] = useState<ServerReminder[]>([])
  useEffect(() => {
    if (!hub) { setItems([]); return }
    let stop = false
    const load = async () => {
      try {
        const r = await hubClient.get<ListResponse>('/api/v1/reminders?status=pending&limit=100')
        if (!stop) setItems(map(r.reminders))
      } catch { /* offline: keep the last good list */ }
    }
    void load()
    const id = window.setInterval(() => { void load() }, 60_000)
    return () => { stop = true; window.clearInterval(id) }
  }, [hub])
  return items
}

/** Alert due reminders exactly once and ack them on the hub. Mount once in the shell. */
export function useReminderAlerts(): void {
  const hub = useHub()
  const t = useT()
  const { toast } = useStore()
  const alerted = useRef(new Set<string>())
  useEffect(() => {
    if (!hub) return
    let stop = false
    const tick = async () => {
      try {
        const r = await hubClient.get<ListResponse>('/api/v1/reminders?due=1&limit=50')
        for (const item of map(r.reminders)) {
          if (stop || alerted.current.has(item.id)) continue
          alerted.current.add(item.id)
          pushTriggeredReminder(item)
          void notifyNow(t('reminders.notify.title'), fmt(item))
          toast(t('reminders.notify.toast', { title: formatReminderPlainText(item.title, 120) || item.title }), { tone: 'default' })
          try { await hubClient.post(`/api/v1/reminders/${encodeURIComponent(item.id)}/ack`, {}) } catch { alerted.current.delete(item.id) }
        }
      } catch { /* offline: retry next tick */ }
    }
    void tick()
    const id = window.setInterval(() => { void tick() }, 20_000)
    return () => { stop = true; window.clearInterval(id) }
  }, [hub, t, toast])
}
