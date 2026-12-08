/**
 * True timed Snooze manager for Inbox items (C1 / INB-05).
 * Persists snoozed entries with real `wakeAt` timestamps in localStorage, supports `1h` / `tonight` / `tomorrow`
 * presets, prunes expired entries automatically so items reappear in the active queue right on schedule,
 * and formats human-readable remaining/wake labels.
 */

export type SnoozePreset = '1h' | 'tonight' | 'tomorrow'

export interface SnoozeEntry {
  key: string
  title: string
  kindLabel: string
  snoozedAt: number
  wakeAt: number
  preset: SnoozePreset
}

export interface SnoozeStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function defaultStorage(): SnoozeStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

/** Compute local wall-clock `wakeAt` epoch ms for a snooze preset. */
export function computeSnoozeWakeAt(preset: SnoozePreset, nowMs = Date.now()): number {
  const now = new Date(nowMs)
  if (preset === '1h') {
    return nowMs + 60 * 60 * 1000
  }
  if (preset === 'tonight') {
    const tonight = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 20, 0, 0, 0)
    // If it's already >= 19:30 local, push 2 hours forward instead of waking immediately
    if (tonight.getTime() - nowMs < 30 * 60 * 1000) {
      return nowMs + 2 * 60 * 60 * 1000
    }
    return tonight.getTime()
  }
  // tomorrow 09:00 local
  const tom = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0, 0, 0)
  return tom.getTime()
}

export function snoozeStorageKey(scope: string): string {
  return `aa_inbox_snooze_v1:${scope || 'demo'}`
}

export function loadSnoozedMap(scope: string, storage: SnoozeStorage | null = defaultStorage()): Record<string, SnoozeEntry> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(snoozeStorageKey(scope))
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, SnoozeEntry> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue
      const r = v as Partial<SnoozeEntry>
      if (typeof r.key === 'string' && typeof r.wakeAt === 'number' && Number.isFinite(r.wakeAt)) {
        out[k] = {
          key: r.key,
          title: typeof r.title === 'string' ? r.title : r.key,
          kindLabel: typeof r.kindLabel === 'string' ? r.kindLabel : '',
          snoozedAt: typeof r.snoozedAt === 'number' ? r.snoozedAt : Date.now(),
          wakeAt: r.wakeAt,
          preset: r.preset === 'tonight' || r.preset === 'tomorrow' ? r.preset : '1h',
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

export function saveSnoozedMap(
  scope: string,
  map: Record<string, SnoozeEntry>,
  storage: SnoozeStorage | null = defaultStorage(),
): void {
  if (!storage) return
  try {
    storage.setItem(snoozeStorageKey(scope), JSON.stringify(map))
  } catch {
    // ignore quota / private mode
  }
}

/** Split snooze map into still-sleeping entries and newly-expired keys that should wake up now. */
export function pruneExpiredSnoozes(
  map: Record<string, SnoozeEntry>,
  nowMs = Date.now(),
): { active: Record<string, SnoozeEntry>; wokeKeys: string[] } {
  const active: Record<string, SnoozeEntry> = {}
  const wokeKeys: string[] = []
  for (const [k, entry] of Object.entries(map)) {
    if (entry.wakeAt <= nowMs) {
      wokeKeys.push(k)
    } else {
      active[k] = entry
    }
  }
  return { active, wokeKeys }
}

export function formatSnoozeWakeLabel(wakeAt: number, lang: 'zh' | 'en', nowMs = Date.now()): string {
  const diffMin = Math.max(1, Math.round((wakeAt - nowMs) / 60_000))
  const d = new Date(wakeAt)
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const now = new Date(nowMs)
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  if (diffMin < 90) {
    return lang === 'zh' ? `${diffMin} 分钟后 (${hhmm})` : `in ${diffMin}m (${hhmm})`
  }
  if (sameDay) {
    return lang === 'zh' ? `今天 ${hhmm}` : `Today ${hhmm}`
  }
  return lang === 'zh' ? `明天 ${hhmm}` : `Tomorrow ${hhmm}`
}
