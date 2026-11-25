/**
 * Server reminders (2026-11-23): the hub stores time-based alerts; the shell schedules upcoming ones as native
 * local notifications (phone) and alerts on due ones (desktop / browser). The server table is the source of truth.
 */
import { useEffect, useRef, useState } from 'react'
import { hubClient, useHub } from './api'
import { notifyNow } from './native'
import { useStore } from './store'
import { useT } from './i18n'

export interface ServerReminder { id: string; title: string; body: string; dueAt: number; status: string }

type ListResponse = { reminders: Array<{ id: string; title: string; body: string; dueAt: number; status: string }> }
const map = (r: ListResponse['reminders']): ServerReminder[] => r.map((x) => ({ id: x.id, title: x.title, body: x.body, dueAt: x.dueAt, status: x.status }))
const fmt = (r: ServerReminder) => `${r.title}${r.body ? ' — ' + r.body : ''}`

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
        const r = await hubClient.get<{ reminders: ServerReminder[] }>('/api/v1/reminders?due=1&limit=50')
        for (const item of r.reminders) {
          if (stop || alerted.current.has(item.id)) continue
          alerted.current.add(item.id)
          void notifyNow(t('reminders.notify.title'), fmt(item))
          toast(t('reminders.notify.toast', { title: item.title }), { tone: 'default' })
          try { await hubClient.post(`/api/v1/reminders/${encodeURIComponent(item.id)}/ack`, {}) } catch { alerted.current.delete(item.id) }
        }
      } catch { /* offline: retry next tick */ }
    }
    void tick()
    const id = window.setInterval(() => { void tick() }, 20_000)
    return () => { stop = true; window.clearInterval(id) }
  }, [hub, t, toast])
}
