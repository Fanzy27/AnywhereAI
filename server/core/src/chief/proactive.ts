/** Core-side proactive scheduler (P0-3): scans reminders and due/overdue Markdown todos, enqueues durable wakes. */
import { parseTodos, parseEvents } from '@anywhereai/docs'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { ChiefWakes } from './wakes.ts'
import type { Reminders } from '../reminders/service.ts'
import type { DailyDigest } from '../digest/daily.ts'
import type { ProactivitySettings } from './proactivity.ts'
import type { Rules } from './rules.ts'
import { localParts, localDayStart } from '../digest/daily.ts'

export class ProactiveScheduler {
  private timer: ReturnType<typeof setInterval> | undefined
  private busy = false
  private readonly db: Db
  private readonly log: Log
  private readonly wakes: ChiefWakes
  private readonly reminders: Reminders | undefined
  private readonly daily: DailyDigest | undefined
  private readonly policy: ProactivitySettings | undefined
  private readonly rules: Rules | undefined
  private readonly now: () => number
  constructor(o: { db: Db; log: Log; wakes: ChiefWakes; reminders?: Reminders; daily?: DailyDigest; policy?: ProactivitySettings; rules?: Rules; now?: () => number }) {
    this.db = o.db; this.log = o.log; this.wakes = o.wakes; this.reminders = o.reminders; this.daily = o.daily; this.policy = o.policy; this.rules = o.rules; this.now = o.now ?? Date.now
  }

  start(): void {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => void this.tick().catch((err: unknown) => this.log.warn({ err: (err as Error).message }, 'proactive tick failed')), 30_000)
    this.timer.unref?.()
    void this.tick().catch(() => undefined)
  }
  stop(): void { if (this.timer !== undefined) { clearInterval(this.timer); this.timer = undefined } }

  /** Idempotent: dedupe keys make repeated ticks harmless. */
  async tick(): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      const settings = await this.policy?.get()
      const tz = settings?.timezone ?? (await this.daily?.get())?.timezone ?? 'Asia/Shanghai'
      const today = localParts(this.now(), tz).date
      await this.remindersTick()
      await this.todosTick(today, tz, settings)
      await this.calendarTick(tz, settings)
      await this.approvalTick(settings)
      await this.taskStallTick(settings)
      await this.rhythmsTick(today, tz, settings)
      if (this.rules) { for (const a of await this.rules.fireDue(this.now(), tz, { lookbackMs: 120_000 })) await this.wakes.enqueue(a) }
    } finally { this.busy = false }
  }

  private async remindersTick(): Promise<void> {
    if (!this.reminders) return
    for (const r of await this.reminders.due(50)) {
      await this.wakes.enqueue({
        kind: 'reminder_due', priority: 80, dedupeKey: `reminder:${r.id}`, hidden: true,
        text: `提醒到期：${r.title}${r.body ? `｜${r.body}` : ''}（reminder ${r.id}）`,
        payload: { reminderId: r.id, dueAt: r.dueAt },
      })
    }
  }

  /** P1-5: morning/evening/weekly briefs (hidden prompts, once per date/week). */
  private async rhythmsTick(today: string, tz: string, settings?: import('./proactivity.ts').ProactivityData): Promise<void> {
    if (settings?.enabled === false) return
    const now = this.now()
    const p = localParts(now, tz)
    const mins = Number(p.time.slice(0, 2)) * 60 + Number(p.time.slice(3, 5))
    const briefs = settings?.briefs ?? {}
    const due = (time: string, window = 180): boolean => {
      const [h, m] = time.split(':').map(Number)
      const at = (h ?? 0) * 60 + (m ?? 0)
      return at > 0 && mins >= at && mins <= at + window
    }
    const morning = briefs.morning
    if (morning?.enabled !== false && due(morning?.time ?? '08:30')) {
      await this.wakes.enqueue({ kind: 'morning_brief', priority: 65, hidden: true, dedupeKey: `brief:${today}:morning`, expiresAt: now + 6 * 3_600_000,
        text: `早间简报（系统定时任务，不是用户的话）：请用原生 read 读取 journal/AGENTS.md、今天和昨天的日记、inbox/tasks，然后给用户写一份今天（${today}）的简报。先用一句话说今天最重要的事，再列出今天到期或需要处理的待办和日程，最多 5 条，按紧急程度排序；有逾期的单独提醒。今天没有需要提醒的事，就用一句话告诉用户。**不要修改任何文档，尤其不要写 journal/日记**。你的回复就是简报本身，用户会直接在手机上读到，所以不要再加“已完成早间简报”这类状态句，也不要写文件路径。` })
    }
    const evening = briefs.evening
    if (evening?.enabled !== false && due(evening?.time ?? '21:30')) {
      await this.wakes.enqueue({ kind: 'evening_brief', priority: 65, hidden: true, dedupeKey: `brief:${today}:evening`, expiresAt: now + 6 * 3_600_000,
        text: `晚间收尾（系统定时任务，不是用户的话）：请用原生 read 读取 journal/AGENTS.md 和今天的日记，总结今天完成、未完成和需要跟进的内容，合并更新到当天日记。完成后用两三句话告诉用户今天的主线和明天要跟进的事；不要只回复“已完成”，也不要写文件路径。` })
    }
    const weekly = briefs.weekly
    const weekday = weekly?.weekday ?? 0
    const dow = new Date(`${today}T00:00:00Z`).getUTCDay()
    if (weekly?.enabled !== false && dow === weekday && due(weekly?.time ?? '20:00')) {
      await this.wakes.enqueue({ kind: 'weekly_review', priority: 65, hidden: true, dedupeKey: `brief:${today}:weekly`, expiresAt: now + 8 * 3_600_000,
        text: `周复盘（系统定时任务，不是用户的话）：请用原生 read 读取 journal/AGENTS.md、本周日记和任务文档，按指南生成一份本周复盘（写周日记/周复盘文档，保留用户原文）。完成后用三到五句话告诉用户本周的主线、完成的事和下周要跟进的事，并说明复盘写在哪篇文档里（用文档标题，不用路径）。` })
    }
  }

  /** P1-4: a session waiting for an answer for > 10 minutes gets one (cooldown-bounded) wake. */
  private async approvalTick(settings?: import('./proactivity.ts').ProactivityData): Promise<void> {
    if (settings?.enabled === false) return
    const cutoff = this.now() - 10 * 60_000
    const rows = (await this.db.query<{ id: string; title: string | null; privacy: string; last_at: number }>(
      `SELECT id,title,privacy,last_at FROM sessions WHERE state='waiting_user' AND kind='normal' AND last_at < $1 LIMIT 20`, [cutoff])).rows
    for (const r of rows) {
      await this.wakes.enqueue({
        kind: 'approval_waiting', priority: 60, hidden: false,
        dedupeKey: `approval-timeout:${r.id}:${Number(r.last_at)}`,
        text: `会话${r.privacy === 'normal' && r.title ? `「${r.title}」` : ''}已等待你回答超过 10 分钟，请决定是否提醒用户/取消。`,
        payload: { sessionId: r.id, timeout: true, waitingSince: Number(r.last_at) },
      })
    }
  }

  /** P1-3: running tasks with no update for > 4h get a follow-up wake (one per hour bucket). */
  private async taskStallTick(settings?: import('./proactivity.ts').ProactivityData): Promise<void> {
    if (settings?.enabled === false) return
    const cutoff = this.now() - 4 * 3_600_000
    const rows = (await this.db.query<{ id: string; title: string; state: string; updated_at: number }>(
      `SELECT id,title,state,updated_at FROM tasks WHERE origin='chief' AND state IN ('running','waiting_user','waiting_device') AND updated_at < $1 LIMIT 20`, [cutoff])).rows
    for (const t of rows) {
      const bucket = Math.floor(Number(t.updated_at) / 3_600_000)
      await this.wakes.enqueue({
        kind: 'task_stall', priority: 55, hidden: true,
        dedupeKey: `task-stall:${t.id}:${bucket}`,
        text: `任务「${t.title}」（${t.id}）已超过 4 小时没有进展（状态 ${t.state}），请追问 Agent 或决定改期/关闭。`,
        payload: { taskId: t.id, state: t.state, updatedAt: Number(t.updated_at) },
      })
    }
  }

  private async calendarTick(tz: string, settings?: import('./proactivity.ts').ProactivityData): Promise<void> {
    const now = this.now()
    const rows = (await this.db.query<{ path: string; body: string }>(
      `SELECT path, body FROM documents WHERE body LIKE '%@event%' OR path LIKE 'calendar/%' ORDER BY updated_at DESC LIMIT 300`)).rows
    for (const d of rows) {
      for (const ev of parseEvents(d.path, d.body)) {
        if (ev.status === 'cancelled') continue
        if (ev.allDay) continue
        const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(ev.start)
        if (m === null) continue
        const start = localDayStart(m[1]!, tz) + Number(m[2]) * 3_600_000 + Number(m[3]) * 60_000
        const minutes = Math.round((start - now) / 60_000)
        const lead = Math.max(1, settings?.kinds['calendar_soon']?.leadMin ?? 15)
        if (minutes < 0 || minutes > lead) continue
        await this.wakes.enqueue({
          kind: 'calendar_soon', priority: 70, hidden: true,
          dedupeKey: `calendar:${d.path}:${ev.id}:${ev.start}`,
          text: `日程即将开始：${ev.title}｜${ev.start.slice(11, 16)}${ev.location ? `｜${ev.location}` : ''}${ev.project ? `｜项目 ${ev.project}` : ''}（还有 ${minutes} 分钟）`,
          payload: { path: d.path, eventId: ev.id, start: ev.start, minutes, timezone: tz },
        })
      }
    }
  }

  private async todosTick(today: string, tz: string, settings?: import('./proactivity.ts').ProactivityData): Promise<void> {
    // Markdown is the source of truth; bound the scan to docs that carry a due tag and have changed recently.
    const rows = (await this.db.query<{ path: string; body: string }>(
      `SELECT path, body FROM documents WHERE body LIKE '%@due(%' ORDER BY updated_at DESC LIMIT 500`)).rows
    for (const d of rows) {
      for (const todo of parseTodos(d.path, d.body)) {
        if (todo.done || !todo.due) continue
        const leadDays = Math.max(0, Math.ceil((settings?.kinds['todo_due']?.leadMin ?? 1440) / 1440))
        const tomorrow = new Date(Date.parse(today + 'T00:00:00Z') + leadDays * 86_400_000).toISOString().slice(0, 10)
        if (todo.due > today && !(leadDays > 0 && todo.due === tomorrow)) continue
        const late = todo.due < today
        const stage = late ? 'overdue' : todo.due === today ? 'today' : 'lead'
        const key = `todo:${d.path}:${todo.id}:${todo.due}:${stage}`
        await this.wakes.enqueue({
          kind: 'todo_due', priority: 75, dedupeKey: key, hidden: true,
          text: `${late ? '待办已逾期' : todo.due === today ? '待办今天到期' : '待办即将到期'}：${todo.text}${todo.project ? `（项目：${todo.project}）` : ''}｜截止 ${todo.due}｜文档 ${d.path}`,
          payload: { path: d.path, todoId: todo.id, due: todo.due, late, stage, timezone: tz, today },
        })
      }
    }
  }
}
