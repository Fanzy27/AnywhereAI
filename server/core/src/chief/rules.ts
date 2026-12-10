/**
 * P2-1 user-defined proactive rules: schedule / doc_change / event triggers, CRUD + preview, schedule evaluation and
 * construction of the wake input. Core is the single source of truth; this service never enqueues wakes and never edits
 * documents — the scheduler/routes (integrated by the Chief assembly) call `fireDue()` and hand the returned
 * `{kind:'custom_rule', ...}` inputs to `ChiefWakes.enqueue()`.
 *
 * Schedule conditions use a plain 5-field cron expression (no dependency) or `HH:MM` + daily/weekly/once. All times are
 * local wall-clock times in the timezone passed by the caller (proactivity settings.timezone). A rule never fires twice
 * for the same scheduled instant: `last_fired_at` must be >= the scheduled instant before it is considered due again.
 */
import { z } from 'zod'
import { ProtocolError } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { newId } from '../util/ids.ts'
import { localParts, localDayStart, nextDate } from '../digest/daily.ts'

export const TRIGGER_KINDS = ['schedule', 'doc_change', 'event'] as const
export type TriggerKind = (typeof TRIGGER_KINDS)[number]

/** What a rule asks the scheduler to do. `ignore` records the fire but produces no wake. */
export const ACTION_KINDS = ['wake', 'notify', 'ignore', 'task_create'] as const
export type ActionKind = (typeof ACTION_KINDS)[number]

/** schedule: exactly one of `cron` / `time` / `everyMinutes`; `time` rules are daily by default. */
export interface ScheduleCondition {
  cron?: string
  time?: string
  /** Interval repeat in minutes (1..10080 = 1 min to 7 days; e.g. 30 = every 30 min, 120 = every 2 hours). */
  everyMinutes?: number
  /** Anchor epoch ms for interval alignment (defaults to rule creation/update time). */
  anchorAt?: number
  repeat?: 'daily' | 'weekly' | 'once' | 'interval'
  /** 0 = Sunday … 6 = Saturday (cron also accepts 7 for Sunday on input). */
  weekdays?: number[]
  /** `YYYY-MM-DD`, only with repeat='once'. */
  date?: string
}

/** doc_change: fires when a document whose path matches the glob (and project, if set) changes. */
export interface DocChangeCondition { pathGlob?: string; project?: string }

/** event: fires when an event with one of `kinds` (and project, if set) is emitted. Empty `kinds` = any event. */
export interface EventCondition {
  kinds?: string[]
  /** Input-only alias for a single kind; normalized to `kinds` when stored. */
  kind?: string
  project?: string
}

export type RuleCondition = ScheduleCondition | DocChangeCondition | EventCondition

export interface RuleAction { kind: ActionKind; text?: string }

export interface Rule {
  id: string
  enabled: boolean
  name: string
  triggerKind: TriggerKind
  condition: RuleCondition
  action: RuleAction
  /** Allow this rule to fire during quiet hours (enforced by the wake-policy/scheduler side). */
  quiet: boolean
  priority: number
  /** Optional target bot agent id (`null` = Chief / Anywhere). */
  targetAgentId: string | null
  lastFiredAt: number | null
  createdAt: number
  updatedAt: number
}

export interface RuleInput {
  enabled?: boolean
  name: string
  triggerKind: TriggerKind
  condition?: RuleCondition
  action?: RuleAction
  quiet?: boolean
  priority?: number
  targetAgentId?: string | null
}

export type RulePatch = Partial<RuleInput>

/** Wake input built for the queue. `kind:'custom_rule'` is not a built-in kind; the scheduler enqueues it as-is. */
export interface CustomRuleAction {
  kind: 'custom_rule'
  text: string
  priority: number
  dedupeKey: string
  targetAgentId?: string | null
  payload: {
    ruleId: string
    ruleName: string
    triggerKind: TriggerKind
    actionKind: ActionKind
    quiet: boolean
    condition: RuleCondition
    /** The instant the rule fired for (scheduled instant for schedule rules, event time otherwise). */
    at: number
  }
}

export interface ActionContext {
  /** Trigger instant (epoch ms); defaults to now. Used for the dedupe key minute bucket and payload.at. */
  at?: number
  /** Override the dedupe suffix (events should pass their own identity, e.g. `<path>:<revision>`). */
  dedupeSuffix?: string
}

export interface DueSchedule {
  rule: Rule
  /** The scheduled instant this fire is for (minute-aligned epoch ms). */
  scheduledAt: number
  /** Local wall clock of `scheduledAt`: `YYYY-MM-DD HH:MM`. */
  localTime: string
}

export interface PreviewOptions { timezone?: string; now?: number; lookbackMs?: number; targetAgentId?: string | null }

export interface WouldTrigger {
  triggerKind: 'doc_change' | 'event'
  /** Human-readable "when it would fire" explanation (Chinese, matches the rest of the proactive UI copy). */
  description: string
  pathGlob?: string
  project?: string
  eventKinds?: string[]
  condition: RuleCondition
  /** Preview is read-only: it does not scan documents, does not consume events and never writes. */
  note: string
}

/** `preview()` result. Schedule rules fill the timing fields; doc_change/event rules fill `wouldTrigger`. */
export interface RulePreview {
  ruleId: string
  name: string
  enabled: boolean
  triggerKind: TriggerKind
  timezone: string
  now: number
  lastFiredAt: number | null
  lastFiredLocal: string | null
  /** schedule: next future scheduled instant, or null if the condition is invalid/exhausted. */
  nextAt: number | null
  nextLocal: string | null
  /** schedule: whether the next scheduler tick would fire this rule right now. */
  due: boolean
  dueAt: number | null
  dueLocal: string | null
  /** schedule: the current scheduled instant was already fired (same rule, same instant). */
  suppressed: boolean
  /** doc_change/event: explanatory structure of when it would fire. */
  wouldTrigger?: WouldTrigger
  explanation: string
}

export const DEFAULT_PRIORITY = 60
/** A 30s scheduler tick uses this window so a restart or a slow tick still catches the minute it was due in. */
export const DEFAULT_LOOKBACK_MS = 120_000
/** Maximum number of simultaneously enabled scheduled rules to prevent scheduler flooding. */
export const MAX_ACTIVE_SCHEDULE_RULES = 30
/** Interval bounds: 1 minute to 7 days (10080 minutes). */
export const MIN_INTERVAL_MINUTES = 1
export const MAX_INTERVAL_MINUTES = 10_080

const TimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const DateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

const ActionSchema = z.object({
  kind: z.enum(ACTION_KINDS).default('wake'),
  text: z.string().max(4_000).optional(),
})

const ScheduleSchema = z.object({
  cron: z.string().trim().min(1).max(120).optional(),
  time: TimeSchema.optional(),
  everyMinutes: z.number().int().min(MIN_INTERVAL_MINUTES).max(MAX_INTERVAL_MINUTES).optional(),
  anchorAt: z.number().int().nonnegative().optional(),
  repeat: z.enum(['daily', 'weekly', 'once', 'interval']).optional(),
  weekdays: z.array(z.number().int().min(0).max(7)).min(1).max(7).optional(),
  date: DateSchema.optional(),
})

const DocChangeSchema = z.object({
  pathGlob: z.string().trim().min(1).max(500).optional(),
  project: z.string().trim().min(1).max(200).optional(),
})

const EventSchema = z.object({
  kinds: z.array(z.string().trim().min(1).max(200)).min(1).max(50).optional(),
  kind: z.string().trim().min(1).max(200).optional(),
  project: z.string().trim().min(1).max(200).optional(),
})

const BaseInput = z.object({
  name: z.string().trim().min(1).max(200),
  triggerKind: z.enum(TRIGGER_KINDS),
  condition: z.unknown().optional(),
  action: ActionSchema.optional(),
  enabled: z.boolean().optional(),
  quiet: z.boolean().optional(),
  priority: z.number().int().min(0).max(100).optional(),
  targetAgentId: z.string().trim().min(1).max(120).nullable().optional(),
})

function validation(message: string, issues?: unknown): never {
  throw new ProtocolError('E_VALIDATION', message, issues as never)
}

const pad2 = (n: number): string => String(n).padStart(2, '0')
const dowOf = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay()
const localStamp = (epoch: number, tz: string): string => { const p = localParts(epoch, tz); return `${p.date} ${p.time}` }

function assertTimezone(tz: string): void {
  if (typeof tz !== 'string' || tz.trim() === '') validation('invalid timezone')
  try { new Intl.DateTimeFormat('en', { timeZone: tz }) } catch { validation(`invalid timezone: ${tz}`) }
}

// ── 5-field cron (minute hour day-of-month month day-of-week) ──────────────────────────────────────────────────────

export interface CronSpec {
  minute: number[]
  hour: number[]
  dom: number[]
  month: number[]
  dow: number[]
  domRestricted: boolean
  dowRestricted: boolean
}

/** Expand one cron field (star, `a`, `a-b`, `a,b`, step forms) into a sorted unique list. */
function parseCronField(raw: string, min: number, max: number, field: string): number[] {
  const out = new Set<number>()
  for (const part of raw.split(',')) {
    const m = /^(\*|\d{1,2})(?:-(\d{1,2}))?(?:\/(\d{1,2}))?$/.exec(part)
    if (m === null) validation(`invalid cron ${field} field: ${raw}`)
    const head = m[1]!
    const rangeEnd = m[2]
    const stepRaw = m[3]
    const step = stepRaw === undefined ? 1 : Number(stepRaw)
    if (!Number.isInteger(step) || step <= 0) validation(`invalid cron step in ${field}: ${raw}`)
    let lo: number, hi: number
    if (head === '*') { lo = min; hi = max }
    else if (rangeEnd !== undefined) { lo = Number(head); hi = Number(rangeEnd) }
    else if (stepRaw !== undefined) { lo = Number(head); hi = max }
    else { lo = Number(head); hi = Number(head) }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) validation(`cron ${field} out of range: ${raw}`)
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  if (out.size === 0) validation(`empty cron ${field} field: ${raw}`)
  return [...out].sort((a, b) => a - b)
}

/** Parse a 5-field cron expression; throws ProtocolError(E_VALIDATION). Day-of-week 7 is normalized to Sunday (0). */
export function parseCron(expr: string): CronSpec {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) validation(`cron must have 5 fields: ${expr}`)
  const [minuteRaw, hourRaw, domRaw, monthRaw, dowRaw] = parts as [string, string, string, string, string]
  const dow = parseCronField(dowRaw, 0, 7, 'day-of-week').map((d) => (d === 7 ? 0 : d))
  return {
    minute: parseCronField(minuteRaw, 0, 59, 'minute'),
    hour: parseCronField(hourRaw, 0, 23, 'hour'),
    dom: parseCronField(domRaw, 1, 31, 'day-of-month'),
    month: parseCronField(monthRaw, 1, 12, 'month'),
    dow: [...new Set(dow)].sort((a, b) => a - b),
    domRestricted: domRaw !== '*' && !domRaw.startsWith('*/'),
    dowRestricted: dowRaw !== '*' && !dowRaw.startsWith('*/'),
  }
}

const cronDayMatches = (c: CronSpec, date: string): boolean => {
  const month = Number(date.slice(5, 7)), dom = Number(date.slice(8, 10)), dow = dowOf(date)
  if (!c.month.includes(month)) return false
  const domOk = c.dom.includes(dom), dowOk = c.dow.includes(dow)
  // Vixie semantics: if both day fields are restricted, either may match; otherwise both must match.
  if (c.domRestricted && c.dowRestricted) return domOk || dowOk
  return domOk && dowOk
}

// ── condition normalization / validation ──────────────────────────────────────────────────────────────────────────

function parseZod<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value)
  if (!r.success) {
    const issues = r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
    throw new ProtocolError('E_VALIDATION', `invalid rule ${what}`, { issues } as never)
  }
  return r.data
}

function normalizeSchedule(raw: unknown, defaultAnchorAt?: number): ScheduleCondition {
  const c = parseZod(ScheduleSchema, raw ?? {}, 'condition')
  const modeCount = [c.cron !== undefined, c.time !== undefined, c.everyMinutes !== undefined].filter(Boolean).length
  if (modeCount > 1) validation('schedule condition accepts exactly one of cron, time, or everyMinutes')
  if (modeCount === 0) validation('schedule condition requires cron, time, or everyMinutes')
  if (c.everyMinutes !== undefined) {
    if (c.repeat !== undefined && c.repeat !== 'interval') {
      validation('interval schedule repeat must be "interval" (or omitted)')
    }
    if (c.weekdays !== undefined || c.date !== undefined) {
      validation('weekdays and date are not valid for interval schedules')
    }
    const anchor = c.anchorAt ?? defaultAnchorAt
    return {
      everyMinutes: c.everyMinutes,
      repeat: 'interval',
      ...(anchor !== undefined ? { anchorAt: Math.trunc(anchor) } : {}),
    }
  }
  if (c.repeat === 'interval') validation('repeat="interval" requires everyMinutes')
  if (c.anchorAt !== undefined) validation('anchorAt is only valid for interval schedules')
  if (c.cron !== undefined) parseCron(c.cron)
  const weekdays = c.weekdays === undefined ? undefined : [...new Set(c.weekdays.map((d) => (d === 7 ? 0 : d)))].sort((a, b) => a - b)
  const repeat = c.repeat ?? (weekdays !== undefined ? 'weekly' : 'daily')
  if (repeat === 'weekly' && weekdays === undefined) validation('weekly schedule requires weekdays')
  if (repeat !== 'weekly' && weekdays !== undefined) validation('weekdays are only valid for weekly schedules')
  if (repeat === 'once' && c.date === undefined) validation('once schedule requires date')
  if (repeat !== 'once' && c.date !== undefined) validation('date is only valid for once schedules')
  if (c.time === undefined && (repeat === 'once' || repeat === 'weekly' || weekdays !== undefined)) {
    validation('time-based repeat/weekday/date options require time (use cron for cron schedules)')
  }
  return {
    ...(c.cron === undefined ? {} : { cron: c.cron }),
    ...(c.time === undefined ? {} : { time: c.time }),
    repeat,
    ...(weekdays === undefined ? {} : { weekdays }),
    ...(c.date === undefined ? {} : { date: c.date }),
  }
}

function normalizeDocChange(raw: unknown): DocChangeCondition {
  const c = parseZod(DocChangeSchema, raw ?? {}, 'condition')
  return { ...(c.pathGlob === undefined ? {} : { pathGlob: c.pathGlob }), ...(c.project === undefined ? {} : { project: c.project }) }
}

function normalizeEvent(raw: unknown): EventCondition {
  const c = parseZod(EventSchema, raw ?? {}, 'condition')
  if (c.kind !== undefined && c.kinds !== undefined) validation('event condition accepts kinds OR kind, not both')
  const kinds = c.kinds ?? (c.kind === undefined ? undefined : [c.kind])
  return {
    ...(kinds === undefined ? {} : { kinds: [...new Set(kinds)] }),
    ...(c.project === undefined ? {} : { project: c.project }),
  }
}

function normalizeCondition(triggerKind: TriggerKind, raw: unknown, defaultAnchorAt?: number): RuleCondition {
  switch (triggerKind) {
    case 'schedule': return normalizeSchedule(raw, defaultAnchorAt)
    case 'doc_change': return normalizeDocChange(raw)
    case 'event': return normalizeEvent(raw)
  }
}

interface NormalizedInput {
  name: string
  triggerKind: TriggerKind
  condition: RuleCondition
  action: RuleAction
  enabled: boolean
  quiet: boolean
  priority: number
  targetAgentId: string | null
}

function normalizeInput(input: RuleInput, defaultAnchorAt?: number): NormalizedInput {
  const r = parseZod(BaseInput, input, 'input')
  return {
    name: r.name,
    triggerKind: r.triggerKind,
    condition: normalizeCondition(r.triggerKind, r.condition, defaultAnchorAt),
    action: r.action ?? { kind: 'wake' },
    enabled: r.enabled ?? true,
    quiet: r.quiet ?? false,
    priority: r.priority ?? DEFAULT_PRIORITY,
    targetAgentId: r.targetAgentId ?? null,
  }
}

// ── glob / trigger matching (used by the event & doc-change producers) ──────────────────────────────────────────

/** Minimal path glob → RegExp: `**` crosses `/`, `**\/` matches zero or more leading segments, `*`/`?` stay in one segment. */
export function globToRegExp(glob: string): RegExp {
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { out += '(?:[^/]+/)*'; i += 2 } else { out += '.*'; i += 1 }
      } else out += '[^/]*'
    } else if (ch === '?') out += '[^/]'
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`)
}

export interface DocChangeEvent { path: string; project?: string }
export interface ProactiveEvent {
  kind: string
  project?: string | undefined
  projectAliases?: string[] | undefined
  sourceId?: string | undefined
  sourceName?: string | undefined
  text?: string | undefined
  urgency?: string | undefined
}

// ── service ──────────────────────────────────────────────────────────────────────────────────────────────────────

const rowTo = (r: Record<string, unknown>): Rule => {
  const rawAction = (r['action'] ?? {}) as { kind?: unknown; text?: unknown }
  const actionKind = (ACTION_KINDS as readonly string[]).includes(String(rawAction.kind)) ? String(rawAction.kind) as ActionKind : 'wake'
  return {
    id: String(r['id']),
    enabled: Boolean(r['enabled']),
    name: String(r['name']),
    triggerKind: String(r['trigger_kind']) as TriggerKind,
    condition: (r['condition'] ?? {}) as RuleCondition,
    action: { kind: actionKind, ...(typeof rawAction.text === 'string' ? { text: rawAction.text } : {}) },
    quiet: Boolean(r['quiet']),
    priority: Number(r['priority']),
    targetAgentId: r['target_agent_id'] === null || r['target_agent_id'] === undefined || String(r['target_agent_id']).trim() === ''
      ? null
      : String(r['target_agent_id']),
    lastFiredAt: r['last_fired_at'] === null || r['last_fired_at'] === undefined ? null : Number(r['last_fired_at']),
    createdAt: Number(r['created_at']),
    updatedAt: Number(r['updated_at']),
  }
}

interface ScheduleSpec {
  cron?: CronSpec
  time?: string
  everyMinutes?: number
  anchorAt?: number
  repeat: 'daily' | 'weekly' | 'once' | 'interval'
  weekdays?: number[]
  date?: string
}

/** Re-parse a stored schedule condition defensively (a legacy/corrupt row is skipped, not thrown, by the scheduler). */
function scheduleSpec(condition: RuleCondition, fallbackAnchorAt?: number): ScheduleSpec | undefined {
  try {
    const c = condition as ScheduleCondition
    const cron = c.cron === undefined ? undefined : parseCron(c.cron)
    const everyMinutes = typeof c.everyMinutes === 'number' && Number.isInteger(c.everyMinutes)
      && c.everyMinutes >= MIN_INTERVAL_MINUTES && c.everyMinutes <= MAX_INTERVAL_MINUTES
      ? c.everyMinutes
      : undefined
    const modeCount = [cron !== undefined, c.time !== undefined, everyMinutes !== undefined].filter(Boolean).length
    if (modeCount !== 1) return undefined
    if (everyMinutes !== undefined) {
      const anchor = typeof c.anchorAt === 'number' && Number.isFinite(c.anchorAt)
        ? Math.trunc(c.anchorAt)
        : (fallbackAnchorAt !== undefined ? Math.trunc(fallbackAnchorAt) : 0)
      return { everyMinutes, anchorAt: anchor, repeat: 'interval' }
    }
    const weekdays = c.weekdays === undefined ? undefined : [...new Set(c.weekdays.map((d) => (d === 7 ? 0 : d)))].sort((a, b) => a - b)
    const repeat = c.repeat ?? (weekdays === undefined ? 'daily' : 'weekly')
    return { ...(cron === undefined ? {} : { cron }), ...(c.time === undefined ? {} : { time: c.time }), repeat, ...(weekdays === undefined ? {} : { weekdays }), ...(c.date === undefined ? {} : { date: c.date }) }
  } catch { return undefined }
}

/** Does the minute containing `epoch` match the schedule? */
function scheduleMinuteMatches(spec: ScheduleSpec, epoch: number, tz: string): boolean {
  const p = localParts(epoch, tz)
  if (spec.cron !== undefined) {
    if (!cronDayMatches(spec.cron, p.date)) return false
    return spec.cron.hour.includes(p.hour) && spec.cron.minute.includes(p.minute)
  }
  if (p.time !== spec.time) return false
  if (spec.repeat === 'once') return spec.date === p.date
  if (spec.weekdays !== undefined) return spec.weekdays.includes(dowOf(p.date))
  return true
}

/** Most recent matching instant in `[now-lookback, now]`, if any. */
function mostRecentMatch(spec: ScheduleSpec, now: number, tz: string, lookbackMs: number): number | undefined {
  if (spec.everyMinutes !== undefined) {
    const periodMs = spec.everyMinutes * 60_000
    const anchor = spec.anchorAt ?? 0
    if (now < anchor + periodMs) return undefined
    const k = Math.floor((now - anchor) / periodMs)
    if (k < 1) return undefined
    const slot = anchor + k * periodMs
    const effectiveLookback = Math.max(lookbackMs, Math.min(periodMs, DEFAULT_LOOKBACK_MS))
    return now - slot <= effectiveLookback ? slot : undefined
  }
  const floor = now - Math.max(0, lookbackMs)
  for (let m = Math.floor(now / 60_000) * 60_000; m >= floor; m -= 60_000) {
    if (scheduleMinuteMatches(spec, m, tz)) return m
  }
  return undefined
}

/** Next strictly-future matching instant. Interval uses anchor arithmetic; time uses day arithmetic; cron scans days then hour/minute sets. */
function nextFire(spec: ScheduleSpec, now: number, tz: string): { at: number; local: string } | undefined {
  if (spec.everyMinutes !== undefined) {
    const periodMs = spec.everyMinutes * 60_000
    const anchor = spec.anchorAt ?? now
    const k = now < anchor ? 1 : Math.floor((now - anchor) / periodMs) + 1
    const at = anchor + Math.max(1, k) * periodMs
    return { at, local: localStamp(at, tz) }
  }
  if (spec.cron !== undefined) return nextCronFire(spec.cron, now, tz)
  const [hour, minute] = (spec.time ?? '00:00').split(':').map(Number)
  const offsetMs = (hour ?? 0) * 3_600_000 + (minute ?? 0) * 60_000
  if (spec.repeat === 'once') {
    if (spec.date === undefined) return undefined
    const at = localDayStart(spec.date, tz) + offsetMs
    return at > now ? { at, local: `${spec.date} ${pad2(hour ?? 0)}:${pad2(minute ?? 0)}` } : undefined
  }
  let date = localParts(now, tz).date
  for (let i = 0; i <= 8; i++) {
    if (spec.repeat === 'daily' || (spec.weekdays !== undefined && spec.weekdays.includes(dowOf(date)))) {
      const at = localDayStart(date, tz) + offsetMs
      if (at > now) return { at, local: `${date} ${pad2(hour ?? 0)}:${pad2(minute ?? 0)}` }
    }
    date = nextDate(date)
  }
  return undefined
}

function nextCronFire(cron: CronSpec, now: number, tz: string): { at: number; local: string } | undefined {
  let date = localParts(now, tz).date
  for (let i = 0; i <= 400; i++) {
    if (cronDayMatches(cron, date)) {
      const dayStart = localDayStart(date, tz)
      for (const hour of cron.hour) {
        for (const minute of cron.minute) {
          const at = dayStart + hour * 3_600_000 + minute * 60_000
          if (at > now) return { at, local: `${date} ${pad2(hour)}:${pad2(minute)}` }
        }
      }
    }
    date = nextDate(date)
  }
  return undefined
}

export class Rules {
  private readonly db: Db
  private readonly log: Log
  private readonly now: () => number
  constructor(db: Db, log: Log, now: () => number = Date.now) { this.db = db; this.log = log; this.now = now }

  async list(opts?: { targetAgentId?: string | null }): Promise<Rule[]> {
    const r = opts?.targetAgentId === undefined
      ? await this.db.query(`SELECT * FROM proactive_rules ORDER BY created_at ASC, id ASC LIMIT 500`)
      : opts.targetAgentId === null
        ? await this.db.query(`SELECT * FROM proactive_rules WHERE target_agent_id IS NULL ORDER BY created_at ASC, id ASC LIMIT 500`)
        : await this.db.query(`SELECT * FROM proactive_rules WHERE target_agent_id=$1 ORDER BY created_at ASC, id ASC LIMIT 500`, [opts.targetAgentId])
    return r.rows.map((row) => rowTo(row as Record<string, unknown>))
  }

  async get(id: string): Promise<Rule | undefined> {
    if (typeof id !== 'string' || id === '') return undefined
    const r = await this.db.query(`SELECT * FROM proactive_rules WHERE id=$1`, [id])
    return r.rows[0] === undefined ? undefined : rowTo(r.rows[0] as Record<string, unknown>)
  }

  private async assertScheduleQuota(excludeId?: string): Promise<void> {
    const r = excludeId
      ? await this.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM proactive_rules WHERE enabled=true AND trigger_kind='schedule' AND id <> $1`, [excludeId])
      : await this.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM proactive_rules WHERE enabled=true AND trigger_kind='schedule'`)
    if (Number(r.rows[0]?.n ?? 0) >= MAX_ACTIVE_SCHEDULE_RULES) {
      throw new ProtocolError('E_RATE_LIMITED', `active schedule rule quota exceeded (max ${MAX_ACTIVE_SCHEDULE_RULES})`, {
        code: 'schedule_quota_exceeded',
        limit: MAX_ACTIVE_SCHEDULE_RULES,
      })
    }
  }

  async create(input: RuleInput): Promise<Rule> {
    const now = this.now()
    const v = normalizeInput(input, now)
    if (v.triggerKind === 'schedule' && v.enabled) {
      await this.assertScheduleQuota()
    }
    const id = newId('rule')
    const r = await this.db.query(
      `INSERT INTO proactive_rules(id,enabled,name,trigger_kind,condition,action,quiet,priority,target_agent_id,last_fired_at,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,NULL,$10,$10) RETURNING *`,
      [id, v.enabled, v.name, v.triggerKind, JSON.stringify(v.condition), JSON.stringify(v.action), v.quiet, v.priority, v.targetAgentId, now])
    if (r.rows[0] === undefined) throw new ProtocolError('E_INTERNAL', 'rule insert returned no row')
    return rowTo(r.rows[0] as Record<string, unknown>)
  }

  async update(id: string, patch: RulePatch): Promise<Rule> {
    const cur = await this.get(id)
    if (cur === undefined) throw new ProtocolError('E_NOT_FOUND', 'rule not found')
    const now = this.now()
    const v = normalizeInput({
      name: patch.name ?? cur.name,
      triggerKind: patch.triggerKind ?? cur.triggerKind,
      condition: patch.condition ?? cur.condition,
      action: patch.action ?? cur.action,
      enabled: patch.enabled ?? cur.enabled,
      quiet: patch.quiet ?? cur.quiet,
      priority: patch.priority ?? cur.priority,
      targetAgentId: patch.targetAgentId !== undefined ? patch.targetAgentId : cur.targetAgentId,
    } as RuleInput, now)
    if (v.triggerKind === 'schedule' && v.enabled && (!cur.enabled || cur.triggerKind !== 'schedule')) {
      await this.assertScheduleQuota(id)
    }
    const r = await this.db.query(
      `UPDATE proactive_rules SET enabled=$1,name=$2,trigger_kind=$3,condition=$4::jsonb,action=$5::jsonb,quiet=$6,priority=$7,target_agent_id=$8,updated_at=$9
       WHERE id=$10 RETURNING *`,
      [v.enabled, v.name, v.triggerKind, JSON.stringify(v.condition), JSON.stringify(v.action), v.quiet, v.priority, v.targetAgentId, now, id])
    if (r.rows[0] === undefined) throw new ProtocolError('E_NOT_FOUND', 'rule not found')
    return rowTo(r.rows[0] as Record<string, unknown>)
  }

  async remove(id: string): Promise<boolean> {
    const r = await this.db.query(`DELETE FROM proactive_rules WHERE id=$1 RETURNING id`, [id])
    return (r.rowCount ?? 0) > 0
  }

  /** Record the fire instant (never regress: repeated/older ticks keep the newest value). */
  async markFired(id: string, at: number = this.now()): Promise<void> {
    const r = await this.db.query(
      `UPDATE proactive_rules SET last_fired_at=GREATEST(COALESCE(last_fired_at,0),$1) WHERE id=$2 RETURNING id`, [at, id])
    if ((r.rowCount ?? 0) === 0) throw new ProtocolError('E_NOT_FOUND', 'rule not found')
  }

  /** Schedule rules whose current tick is due. Read-only: pair with `markFired` (or use `fireDue`). */
  async dueSchedules(now: number = this.now(), timezone = 'Asia/Shanghai', opts: { lookbackMs?: number } = {}): Promise<DueSchedule[]> {
    assertTimezone(timezone)
    const lookback = Math.max(0, opts.lookbackMs ?? DEFAULT_LOOKBACK_MS)
    const r = await this.db.query(`SELECT * FROM proactive_rules WHERE enabled=true AND trigger_kind='schedule' ORDER BY priority DESC, created_at ASC`)
    const out: DueSchedule[] = []
    for (const row of r.rows) {
      const rule = rowTo(row as Record<string, unknown>)
      const spec = scheduleSpec(rule.condition, rule.createdAt)
      if (spec === undefined) { this.log.warn({ ruleId: rule.id }, 'proactive rule has an invalid schedule condition; skipped'); continue }
      const scheduledAt = mostRecentMatch(spec, now, timezone, lookback)
      if (scheduledAt === undefined) continue
      if (rule.lastFiredAt !== null && rule.lastFiredAt >= scheduledAt) continue
      out.push({ rule, scheduledAt, localTime: localStamp(scheduledAt, timezone) })
    }
    return out
  }

  /** One-shot scheduler integration: evaluate due rules, mark them fired and return the wake inputs to enqueue. */
  async fireDue(now: number = this.now(), timezone = 'Asia/Shanghai', opts: { lookbackMs?: number } = {}): Promise<CustomRuleAction[]> {
    const due = await this.dueSchedules(now, timezone, opts)
    const out: CustomRuleAction[] = []
    for (const d of due) {
      const action = this.actionFor(d.rule, { at: d.scheduledAt })
      await this.markFired(d.rule.id, d.scheduledAt)
      this.log.debug({ ruleId: d.rule.id, scheduledAt: d.scheduledAt, action: action !== undefined }, 'proactive rule fired')
      if (action !== undefined) out.push(action)
    }
    return out
  }

  /**
   * Build the queue input for a triggered rule. Returns undefined for `ignore` actions (record the fire, wake nobody).
   * `at` becomes the dedupe minute bucket and payload.at; event producers should pass their own `dedupeSuffix`.
   */
  actionFor(rule: Rule, ctx: ActionContext = {}): CustomRuleAction | undefined {
    if (rule.action.kind === 'ignore') return undefined
    const at = ctx.at ?? this.now()
    const suffix = ctx.dedupeSuffix ?? String(Math.floor(at / 60_000))
    const fallback = `自定义主动规则「${rule.name}」触发（${triggerLabel(rule.triggerKind)}）：${describeCondition(rule)} 请按规则意图处理；无行动则简短记录。`
    return {
      kind: 'custom_rule',
      text: rule.action.text?.trim() || fallback,
      priority: rule.priority,
      dedupeKey: `rule:${rule.id}:${suffix}`,
      ...(rule.targetAgentId ? { targetAgentId: rule.targetAgentId } : {}),
      payload: { ruleId: rule.id, ruleName: rule.name, triggerKind: rule.triggerKind, actionKind: rule.action.kind, quiet: rule.quiet, condition: rule.condition, at },
    }
  }

  /** Would a document change trigger this rule? Event/doc producers call this; matched rules still go through the wake policy. */
  matchesDocChange(rule: Rule, ev: DocChangeEvent): boolean {
    if (rule.triggerKind !== 'doc_change' || !rule.enabled) return false
    const c = rule.condition as DocChangeCondition
    if (c.pathGlob !== undefined && !globToRegExp(c.pathGlob).test(ev.path)) return false
    if (c.project !== undefined && ev.project !== c.project) return false
    return true
  }

  /** Would an emitted event trigger this rule? */
  matchesEvent(rule: Rule, ev: ProactiveEvent): boolean {
    if (rule.triggerKind !== 'event' || !rule.enabled) return false
    const c = rule.condition as EventCondition
    if (c.kinds !== undefined && !c.kinds.includes(ev.kind)) return false
    if (c.project !== undefined) {
      const want = c.project.trim().toLowerCase()
      const candidates = [ev.project, ...(ev.projectAliases ?? [])]
        .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
        .map((x) => x.trim().toLowerCase())
      if (!candidates.includes(want)) return false
    }
    return true
  }

  /** P2-2: fire event-triggered rules for one emitted event; returns queue inputs (event producers enqueue them). */
  async fireEvent(ev: ProactiveEvent, ctx: ActionContext = {}): Promise<CustomRuleAction[]> {
    const out: CustomRuleAction[] = []
    for (const rule of await this.list()) {
      if (!this.matchesEvent(rule, ev)) continue
      const action = this.actionFor(rule, { ...ctx, dedupeSuffix: ctx.dedupeSuffix ?? `${ev.kind}:${ctx.at ?? this.now()}` })
      await this.markFired(rule.id, ctx.at ?? this.now())
      if (action !== undefined) out.push(action)
    }
    return out
  }

  /** P2-2: fire document-change rules for one changed path; returns queue inputs. */
  async fireDocChange(ev: DocChangeEvent, ctx: ActionContext = {}): Promise<CustomRuleAction[]> {
    const out: CustomRuleAction[] = []
    for (const rule of await this.list()) {
      if (!this.matchesDocChange(rule, ev)) continue
      const action = this.actionFor(rule, { ...ctx, dedupeSuffix: ctx.dedupeSuffix ?? `${ev.path}:${ctx.at ?? this.now()}` })
      await this.markFired(rule.id, ctx.at ?? this.now())
      if (action !== undefined) out.push(action)
    }
    return out
  }

  /** All rules previewed (id omitted) or a single rule's preview. Never writes and never scans documents. */
  async preview(id?: string, opts: PreviewOptions = {}): Promise<RulePreview[]> {
    const timezone = opts.timezone ?? 'Asia/Shanghai'
    assertTimezone(timezone)
    const now = opts.now ?? this.now()
    if (id !== undefined) return [this.previewRule(await this.require(id), now, timezone, opts.lookbackMs)]
    const rules = await this.list(opts.targetAgentId !== undefined ? { targetAgentId: opts.targetAgentId } : undefined)
    return rules.map((rule) => this.previewRule(rule, now, timezone, opts.lookbackMs))
  }

  async previewOne(id: string, opts: PreviewOptions = {}): Promise<RulePreview> {
    const timezone = opts.timezone ?? 'Asia/Shanghai'
    assertTimezone(timezone)
    return this.previewRule(await this.require(id), opts.now ?? this.now(), timezone, opts.lookbackMs)
  }

  private async require(id: string): Promise<Rule> {
    const rule = await this.get(id)
    if (rule === undefined) throw new ProtocolError('E_NOT_FOUND', 'rule not found')
    return rule
  }

  private previewRule(rule: Rule, now: number, timezone: string, lookbackMs?: number): RulePreview {
    const base: RulePreview = {
      ruleId: rule.id, name: rule.name, enabled: rule.enabled, triggerKind: rule.triggerKind, timezone, now,
      lastFiredAt: rule.lastFiredAt, lastFiredLocal: rule.lastFiredAt === null ? null : localStamp(rule.lastFiredAt, timezone),
      nextAt: null, nextLocal: null, due: false, dueAt: null, dueLocal: null, suppressed: false,
      explanation: rule.enabled ? '' : '规则已禁用，不会触发。',
    }
    if (rule.triggerKind !== 'schedule') {
      return { ...base, wouldTrigger: wouldTriggerOf(rule), explanation: base.explanation || wouldTriggerOf(rule).description }
    }
    const spec = scheduleSpec(rule.condition, rule.createdAt)
    if (spec === undefined) return { ...base, explanation: '规则的时间条件无效，调度器会跳过该规则。' }
    const lookback = Math.max(0, lookbackMs ?? DEFAULT_LOOKBACK_MS)
    const future = nextFire(spec, now, timezone)
    const match = rule.enabled ? mostRecentMatch(spec, now, timezone, lookback) : undefined
    const suppressed = match !== undefined && rule.lastFiredAt !== null && rule.lastFiredAt >= match
    const due = match !== undefined && !suppressed
    return {
      ...base,
      nextAt: future?.at ?? null,
      nextLocal: future?.local ?? null,
      due,
      dueAt: match ?? null,
      dueLocal: match === undefined ? null : localStamp(match, timezone),
      suppressed,
      explanation: !rule.enabled
        ? '规则已禁用，不会触发。'
        : due
          ? `当前 tick 命中（计划时刻 ${localStamp(match, timezone)}）。`
          : suppressed
            ? `计划时刻 ${localStamp(match, timezone)} 已触发过，本轮不重复。${future === undefined ? '' : ` 下次触发 ${future.local}。`}`
            : future === undefined ? '没有未来的触发时刻。' : `下次触发 ${future.local}。`,
    }
  }
}

export function triggerLabel(kind: TriggerKind): string {
  switch (kind) {
    case 'schedule': return '定时'
    case 'doc_change': return '文档变更'
    case 'event': return '事件'
  }
}

/** Human-readable condition summary (used in preview explanations and the default wake text). */
export function describeCondition(rule: Rule): string {
  if (rule.triggerKind === 'schedule') {
    const c = rule.condition as ScheduleCondition
    if (typeof c.everyMinutes === 'number' && Number.isFinite(c.everyMinutes) && c.everyMinutes > 0) {
      if (c.everyMinutes >= 60 && c.everyMinutes % 60 === 0) {
        return `每隔 ${c.everyMinutes / 60} 小时`
      }
      return `每隔 ${c.everyMinutes} 分钟`
    }
    if (c.cron !== undefined) return `cron「${c.cron}」`
    const repeat = c.repeat ?? 'daily'
    if (repeat === 'once') return `仅 ${c.date ?? ''} ${c.time ?? ''}`
    if (repeat === 'weekly' && c.weekdays !== undefined) return `每周 ${c.weekdays.join(',')} 的 ${c.time ?? ''}`
    return `每天 ${c.time ?? ''}`
  }
  if (rule.triggerKind === 'doc_change') {
    const c = rule.condition as DocChangeCondition
    const glob = c.pathGlob === undefined ? '任意文档' : `路径匹配「${c.pathGlob}」的文档`
    return c.project === undefined ? `${glob}变更时` : `${glob}在项目「${c.project}」变更时`
  }
  const c = rule.condition as EventCondition
  const kinds = c.kinds?.length ? `事件 ${c.kinds.join('/')}` : '任意事件'
  return c.project === undefined ? `${kinds}发生时` : `${kinds}在项目「${c.project}」发生时`
}

function wouldTriggerOf(rule: Rule): WouldTrigger {
  const note = '事件/文档类规则由事件流或文档变更生产者用 matchesDocChange/matchesEvent 判定；预览只做解释，不扫描文档、不落库。'
  if (rule.triggerKind === 'doc_change') {
    const c = rule.condition as DocChangeCondition
    return {
      triggerKind: 'doc_change',
      description: `当${describeCondition(rule)}触发。`,
      ...(c.pathGlob === undefined ? {} : { pathGlob: c.pathGlob }),
      ...(c.project === undefined ? {} : { project: c.project }),
      condition: rule.condition,
      note,
    }
  }
  const c = rule.condition as EventCondition
  return {
    triggerKind: 'event',
    description: `当${describeCondition(rule)}触发。`,
    ...(c.project === undefined ? {} : { project: c.project }),
    ...(c.kinds === undefined ? {} : { eventKinds: c.kinds }),
    condition: rule.condition,
    note,
  }
}
