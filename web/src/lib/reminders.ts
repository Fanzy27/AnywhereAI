/**
 * Server reminders (2026-11-23): the hub stores time-based alerts; the shell schedules upcoming ones as native
 * local notifications (phone) and alerts on due ones (desktop / browser). The server table is the source of truth.
 */
import { useEffect, useRef, useSyncExternalStore } from 'react'
import { hubClient, useHub } from './api'
import { clientStream } from './api/clientStream'
import { hubKey, type HubConfig } from './api/hub'
import { notifyNow } from './native'
import { useStore } from './store'
import { useT } from './i18n'
import { formatReminderPlainText } from '../features/notifications/reminderSummary'
import { claimOsNotificationSlot, getViewedTargets } from '../features/notifications/reminderReadStore'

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

const EMPTY_SERVER_REMINDERS: ServerReminder[] = []
let serverRemindersStore: ServerReminder[] = EMPTY_SERVER_REMINDERS
let serverRemindersHubId: string | null = null
let serverRemindersTimer: ReturnType<typeof setInterval> | null = null
let serverRemindersOffState: (() => void) | null = null
let serverRemindersInFlightHubId: string | null = null
const serverRemindersSubs = new Set<() => void>()

function sameServerReminders(a: readonly ServerReminder[], b: readonly ServerReminder[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!
    if (
      x.id !== y.id
      || x.title !== y.title
      || x.body !== y.body
      || x.dueAt !== y.dueAt
      || x.status !== y.status
      || x.sessionId !== y.sessionId
      || x.agentId !== y.agentId
    ) return false
  }
  return true
}

function emitServerReminders(): void {
  serverRemindersSubs.forEach((fn) => fn())
}

async function pollServerReminders(expectedHubId: string, background = false): Promise<void> {
  if (serverRemindersInFlightHubId === expectedHubId || serverRemindersHubId !== expectedHubId) return
  if (background) {
    const cs = clientStream()
    if (cs.state === 'offline' || cs.isRestDegraded) return
  }
  serverRemindersInFlightHubId = expectedHubId
  try {
    const r = await hubClient.get<ListResponse>(
      '/api/v1/reminders?status=pending&limit=100',
      background ? { retries: 0, priority: 'background' } : undefined,
    )
    if (serverRemindersHubId !== expectedHubId) return
    const next = r.reminders.length > 0 ? map(r.reminders) : EMPTY_SERVER_REMINDERS
    if (!sameServerReminders(serverRemindersStore, next)) {
      serverRemindersStore = next
      emitServerReminders()
    }
  } catch { /* offline: keep the last good list */ } finally {
    if (serverRemindersInFlightHubId === expectedHubId) serverRemindersInFlightHubId = null
  }
}

function stopServerRemindersPoller(): void {
  if (serverRemindersTimer !== null) {
    clearInterval(serverRemindersTimer)
    serverRemindersTimer = null
  }
  if (serverRemindersOffState !== null) {
    serverRemindersOffState()
    serverRemindersOffState = null
  }
}

function syncServerRemindersPoller(hub: HubConfig | null): void {
  const nextId = hub ? hubKey(hub) : null
  if (!nextId || serverRemindersSubs.size === 0) {
    stopServerRemindersPoller()
    if (!nextId && serverRemindersHubId !== null) {
      serverRemindersHubId = null
      serverRemindersInFlightHubId = null
      if (serverRemindersStore !== EMPTY_SERVER_REMINDERS) {
        serverRemindersStore = EMPTY_SERVER_REMINDERS
        emitServerReminders()
      }
    }
    return
  }
  if (serverRemindersHubId !== nextId) {
    serverRemindersHubId = nextId
    serverRemindersInFlightHubId = null
    if (serverRemindersStore !== EMPTY_SERVER_REMINDERS) {
      serverRemindersStore = EMPTY_SERVER_REMINDERS
      emitServerReminders()
    }
    stopServerRemindersPoller()
  }
  if (serverRemindersTimer === null) {
    void pollServerReminders(nextId, false)
    serverRemindersTimer = setInterval(() => { void pollServerReminders(nextId, true) }, 60_000)
    ;(serverRemindersTimer as unknown as { unref?: () => void }).unref?.()
    const stream = clientStream()
    let prevState = stream.state
    serverRemindersOffState = stream.onState((st) => {
      if (st === 'live' && prevState !== 'live' && stream.shouldReconcileRest()) {
        void pollServerReminders(nextId, true)
      }
      prevState = st
    })
  }
}

const subscribeServerReminders = (fn: () => void) => {
  serverRemindersSubs.add(fn)
  return () => {
    serverRemindersSubs.delete(fn)
    if (serverRemindersSubs.size === 0) {
      stopServerRemindersPoller()
    }
  }
}

/** Pending reminders, shared across all callers (single 60s poller, stable array reference when unchanged); empty without a hub or when `anywhere.daily` is disabled. */
export function useServerReminders(enabled = true): ServerReminder[] {
  const hub = useHub()
  const items = useSyncExternalStore(subscribeServerReminders, () => serverRemindersStore, () => EMPTY_SERVER_REMINDERS)
  useEffect(() => {
    syncServerRemindersPoller(enabled ? hub : null)
  }, [hub, enabled])
  return hub && enabled ? items : EMPTY_SERVER_REMINDERS
}

/** Alert due reminders exactly once and ack them on the hub. Mount once in the shell. */
export function useReminderAlerts(enabled = true): void {
  const hub = useHub()
  const t = useT()
  const { toast } = useStore()
  const alerted = useRef(new Set<string>())
  useEffect(() => {
    if (!hub || !enabled) return
    let stop = false
    let inFlight = false
    const stream = clientStream()
    const tick = async (background = false) => {
      if (stop || inFlight) return
      if (background && (stream.state === 'offline' || stream.isRestDegraded)) return
      inFlight = true
      try {
        const r = await hubClient.get<ListResponse>(
          '/api/v1/reminders?due=1&limit=50',
          background ? { retries: 0, priority: 'background' } : undefined,
        )
        for (const item of map(r.reminders)) {
          if (stop || alerted.current.has(item.id)) continue
          alerted.current.add(item.id)
          pushTriggeredReminder(item)
          const viewed = getViewedTargets()
          const alreadyViewing = item.sessionId
            ? viewed.some((vt) => vt.kind === 'session' && vt.sessionId === item.sessionId)
            : viewed.some((vt) => vt.kind === 'today')
          const cleanTitle = formatReminderPlainText(item.title, 80).trim()
          const canNotifyOs = !alreadyViewing && claimOsNotificationSlot(`rem_title:${cleanTitle || item.id}`, 120_000)
          if (canNotifyOs) {
            void notifyNow(t('reminders.notify.title'), fmt(item), {
              hash: item.sessionId ? `#/chat/${encodeURIComponent(item.sessionId)}` : '#/today',
              key: `rem:${item.id}`,
              tags: [`rem:${item.id}`],
              category: 'proactive',
            })
          }
          toast(t('reminders.notify.toast', { title: formatReminderPlainText(item.title, 120) || item.title }), { tone: 'default' })
          try { await hubClient.post(`/api/v1/reminders/${encodeURIComponent(item.id)}/ack`, {}) } catch { alerted.current.delete(item.id) }
        }
      } catch { /* offline: retry next tick */ } finally {
        inFlight = false
      }
    }
    void tick(false)
    const id = window.setInterval(() => { void tick(true) }, 20_000)
    let prevState = stream.state
    const offState = stream.onState((st) => {
      if (st === 'live' && prevState !== 'live' && stream.shouldReconcileRest()) void tick(true)
      prevState = st
    })
    return () => { stop = true; window.clearInterval(id); offState() }
  }, [hub, enabled, t, toast])
}
