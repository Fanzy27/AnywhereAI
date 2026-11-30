/** Server-owned proactivity policy (P0-2/P0-3): quiet hours, daily caps, per-kind toggles/lead times. */
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { localParts, localDayStart, nextDate } from '../digest/daily.ts'

export interface KindRule { enabled?: boolean; cooldownSec?: number; leadMin?: number }
export interface BriefRule { enabled?: boolean; time?: string; weekday?: number; dayOfMonth?: 'last' | number }
export interface ProactivityBriefs { morning?: BriefRule; evening?: BriefRule; weekly?: BriefRule; monthly?: BriefRule }
export interface ProactivityData {
  enabled: boolean; timezone: string; quietStart: string; quietEnd: string; quietMinPriority: number;
  maxWakesPerDay: number; maxModelTurnsPerDay: number; kinds: Record<string, KindRule>; briefs: ProactivityBriefs; updatedAt: number
}
export const DEFAULT_KINDS: Record<string, KindRule> = {
  turn_done: { enabled: true, cooldownSec: 0 },
  task_candidate: { enabled: true },
  task_review: { enabled: true },
  task_failed: { enabled: true },
  approval_waiting: { enabled: true, cooldownSec: 300 },
  agent_stuck: { enabled: true, cooldownSec: 1800 },
  task_stall: { enabled: true, cooldownSec: 14_400 },
  morning_brief: { enabled: true },
  evening_brief: { enabled: true },
  weekly_review: { enabled: true },
  monthly_review: { enabled: true },
  report_handoff: { enabled: true },
  project_escalation: { enabled: true, cooldownSec: 60 },
  reminder_due: { enabled: true, leadMin: 0 },
  todo_due: { enabled: true, leadMin: 1440 },
  calendar_soon: { enabled: true, leadMin: 15 },
  daily_digest: { enabled: true },
}
const DEFAULTS: ProactivityData = {
  enabled: true, timezone: 'Asia/Shanghai', quietStart: '23:00', quietEnd: '07:30', quietMinPriority: 80,
  maxWakesPerDay: 60, maxModelTurnsPerDay: 30, kinds: DEFAULT_KINDS, briefs: { morning: { enabled: true, time: '08:30' }, evening: { enabled: false, time: '21:30' }, weekly: { enabled: true, weekday: 0, time: '20:00' }, monthly: { enabled: true, dayOfMonth: 'last', time: '20:30' } }, updatedAt: 0,
}
const timeMin = (s: string): number => { const [h, m] = s.split(':').map(Number); return (h ?? 0) * 60 + (m ?? 0) }

export class ProactivitySettings {
  private readonly db: Db
  private readonly log: Log
  private readonly now: () => number
  constructor(db: Db, log: Log, now: () => number = Date.now) { this.db = db; this.log = log; this.now = now }

  async get(): Promise<ProactivityData> {
    const r = await this.db.query<Record<string, unknown>>(`SELECT * FROM proactivity_settings WHERE id='default'`)
    const row = r.rows[0]
    if (row === undefined) return DEFAULTS
    const rawKinds = (row['kinds'] ?? {}) as Record<string, KindRule>
    return {
      enabled: Boolean(row['enabled']), timezone: String(row['timezone'] ?? DEFAULTS.timezone),
      quietStart: String(row['quiet_start'] ?? DEFAULTS.quietStart), quietEnd: String(row['quiet_end'] ?? DEFAULTS.quietEnd),
      quietMinPriority: Number(row['quiet_min_priority'] ?? DEFAULTS.quietMinPriority),
      maxWakesPerDay: Number(row['max_wakes_per_day'] ?? DEFAULTS.maxWakesPerDay),
      maxModelTurnsPerDay: Number(row['max_model_turns_per_day'] ?? DEFAULTS.maxModelTurnsPerDay),
      kinds: { ...DEFAULT_KINDS, ...rawKinds }, briefs: { ...DEFAULTS.briefs, ...((row['briefs'] ?? {}) as ProactivityBriefs) }, updatedAt: Number(row['updated_at'] ?? 0),
    }
  }

  async update(patch: Partial<ProactivityData>): Promise<ProactivityData> {
    const cur = await this.get()
    const next: ProactivityData = { ...cur, ...patch, kinds: { ...cur.kinds, ...(patch.kinds ?? {}) }, briefs: { ...cur.briefs, ...(patch.briefs ?? {}) }, updatedAt: this.now() }
    await this.db.query(
      `INSERT INTO proactivity_settings(id,enabled,timezone,quiet_start,quiet_end,quiet_min_priority,max_wakes_per_day,max_model_turns_per_day,kinds,briefs,updated_at)
       VALUES('default',$1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10)
       ON CONFLICT (id) DO UPDATE SET enabled=EXCLUDED.enabled,timezone=EXCLUDED.timezone,quiet_start=EXCLUDED.quiet_start,
         quiet_end=EXCLUDED.quiet_end,quiet_min_priority=EXCLUDED.quiet_min_priority,max_wakes_per_day=EXCLUDED.max_wakes_per_day,
         max_model_turns_per_day=EXCLUDED.max_model_turns_per_day,kinds=EXCLUDED.kinds,briefs=EXCLUDED.briefs,updated_at=EXCLUDED.updated_at`,
      [next.enabled, next.timezone, next.quietStart, next.quietEnd, next.quietMinPriority, next.maxWakesPerDay, next.maxModelTurnsPerDay, JSON.stringify(next.kinds), JSON.stringify(next.briefs), next.updatedAt])
    return next
  }

  kindRule(s: ProactivityData, kind: string): KindRule { return { ...(DEFAULT_KINDS[kind] ?? {}), ...(s.kinds[kind] ?? {}) } }

  /** Count Chief-targeted non-dropped wakes created in the current local day (excludes Project Bot internal wakes). */
  async wakesToday(s: ProactivityData): Promise<number> {
    const today = localParts(this.now(), s.timezone).date
    const start = localDayStart(today, s.timezone), end = localDayStart(nextDate(today), s.timezone)
    const r = await this.db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM chief_wakes WHERE target_agent_id IS NULL AND status <> 'dropped' AND created_at >= $1 AND created_at < $2`,
      [start, end],
    )
    return Number(r.rows[0]?.n ?? 0)
  }

  /** P2-3: Chief-targeted model turns actually handed to the Chief today (acked Chief wakes, excluding Project Bot wakes). */
  async modelTurnsToday(s: ProactivityData): Promise<number> {
    const today = localParts(this.now(), s.timezone).date
    const start = localDayStart(today, s.timezone), end = localDayStart(nextDate(today), s.timezone)
    const r = await this.db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM chief_wakes WHERE target_agent_id IS NULL AND status='acked' AND acked_at >= $1 AND acked_at < $2`,
      [start, end],
    )
    return Number(r.rows[0]?.n ?? 0)
  }

  /** If the wake is low-priority and now is inside quiet hours, return the next quiet_end epoch; else the given time. */
  deferForQuiet(s: ProactivityData, at: number, priority: number): number {
    if (!s.enabled || priority >= s.quietMinPriority) return at
    const p = localParts(at, s.timezone), mins = timeMin(p.time) || 0
    const from = timeMin(s.quietStart), to = timeMin(s.quietEnd)
    const inQuiet = from === to ? false : from < to ? mins >= from && mins < to : mins >= from || mins < to
    if (!inQuiet) return at
    const today = p.date
    let day = today
    if (from > to && mins >= from) day = nextDate(today) // e.g. 23:30 → ends tomorrow 07:30
    return localDayStart(day, s.timezone) + to * 60_000
  }
}
