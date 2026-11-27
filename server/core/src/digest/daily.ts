/**
 * Daily journal automation. Core owns the schedule and the data: the Chief runtime polls `run()` while the user is offline
 * too; only the run that actually becomes due receives a prompt. The prompt is handed to the bridge and injected as a
 * hidden source-kind message (the Web transcript never renders it); the Chief's normal assistant reply is the user-facing
 * completion notice.
 *
 * Pure time-zone helpers are kept local so this file is testable without a browser.
 */
import { z } from 'zod'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'

export const DailySettings = z.object({
  enabled: z.boolean(),
  localTime: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/),
  timezone: z.string().min(1).max(80),
  lastRunDate: z.string().nullable(),
})
export type DailySettingsT = z.infer<typeof DailySettings>

export interface DailyPrompt { date: string; prompt: string }

const pad = (n: number): string => String(n).padStart(2, '0')
const dateKey = (y: number, m: number, d: number): string => `${y}-${pad(m)}-${pad(d)}`
const dateFromKey = (key: string): { y: number; m: number; d: number } => {
  const [y, m, d] = key.split('-').map(Number)
  return { y: y as number, m: m as number, d: d as number }
}

/** Local wall-clock parts in an IANA timezone. */
export function localParts(now: number, timeZone: string): { date: string; time: string; hour: number; minute: number } {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(now))
  const get = (type: string): number => Number(p.find((x) => x.type === type)?.value ?? 0)
  const hour = get('hour') % 24
  const minute = get('minute')
  return { date: dateKey(get('year'), get('month'), get('day')), time: `${pad(hour)}:${pad(minute)}`, hour, minute }
}

/** Epoch ms of local midnight for a `YYYY-MM-DD` in an IANA timezone. */
export function localDayStart(date: string, timeZone: string): number {
  const { y, m, d } = dateFromKey(date)
  const base = Date.UTC(y, m - 1, d)
  let guess = base
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  for (let i = 0; i < 4; i++) {
    const p = fmt.formatToParts(new Date(guess))
    const get = (type: string): number => Number(p.find((x) => x.type === type)?.value ?? 0)
    const reconstructed = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'))
    const delta = base - reconstructed
    if (delta === 0) break
    guess += delta
  }
  return guess
}

export function nextDate(date: string): string { const { y, m, d } = dateFromKey(date); const n = new Date(Date.UTC(y, m - 1, d + 1)); return dateKey(n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate()) }

const prevDate = (date: string): string => { const { y, m, d } = dateFromKey(date); const n = new Date(Date.UTC(y, m - 1, d - 1)); return dateKey(n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate()) }

const topNames = (value: unknown, max = 3): string[] => {
  try {
    const v = value as { paths?: unknown; total?: unknown } | null
    const paths = Array.isArray(v?.paths) ? v.paths.filter((x): x is string => typeof x === 'string') : []
    return paths.slice(0, max)
  } catch { return [] }
}

const toolNames = (value: unknown, max = 4): string => {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return ''
    return Object.entries(value as Record<string, unknown>).filter(([, n]) => typeof n === 'number' && n > 0).sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, max).map(([n, c]) => `${n}×${String(c)}`).join('、')
  } catch { return '' }
}

const clip = (s: string | null | undefined, n: number): string => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

interface HeadRow { session_id: string; agent_id: string; title: string | null; privacy: string; turn_count: number; rolling_summary: string | null; topics: unknown; last_turn_at: string | null; last_at: string | null; created_at: string | null }
interface EntryRow { session_id: string; turn: number; query_text: string | null; query_summary: string | null; reply_text: string | null; reply_summary: string | null; outcome: string; files_touched: unknown; tools_used: unknown; started_at: string | null; ended_at: string | null }

/**
 * Settings + due-run + prompt construction. No timer: the bridge polls `prepareRun()` every ~30s; `prepareRun` atomically
 * claims today's run so duplicate bridge processes or restarts cannot generate the report twice.
 */
export class DailyDigest {
  private readonly db: Db
  private readonly log: Log
  private readonly now: () => number
  constructor(db: Db, log: Log, now: () => number = Date.now) { this.db = db; this.log = log; this.now = now }

  private rowTo(r: Record<string, unknown>): DailySettingsT {
    return DailySettings.parse({
      enabled: Boolean(r['enabled']), localTime: String(r['local_time']), timezone: String(r['timezone']),
      lastRunDate: r['last_run_date'] === null || r['last_run_date'] === undefined ? null : String(r['last_run_date']),
    })
  }

  async get(): Promise<DailySettingsT> {
    const r = await this.db.query(`SELECT * FROM daily_digest_settings WHERE id='default'`)
    if (!r.rows[0]) return { enabled: true, localTime: '23:00', timezone: 'Asia/Shanghai', lastRunDate: null }
    return this.rowTo(r.rows[0] as Record<string, unknown>)
  }

  async update(patch: { enabled?: boolean; localTime?: string; timezone?: string }): Promise<DailySettingsT> {
    const current = await this.get()
    const next = { ...current, ...patch }
    if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(next.localTime)) throw new Error('E_VALIDATION')
    try { new Intl.DateTimeFormat('en', { timeZone: next.timezone }) } catch { throw new Error('E_VALIDATION') }
    // Enabling from off is an explicit request: clear today's claim so a time already passed can run immediately.
    const lastRunDate = patch.enabled === true && !current.enabled ? null : current.lastRunDate
    const r = await this.db.query(
      `UPDATE daily_digest_settings SET enabled=$1, local_time=$2, timezone=$3, last_run_date=$4, updated_at=$5 WHERE id='default' RETURNING *`,
      [next.enabled, next.localTime, next.timezone, lastRunDate, this.now()])
    return this.rowTo(r.rows[0] as Record<string, unknown>)
  }

  /** If today's configured local time has arrived and today was not claimed, claim it and return the prompt. */
  async prepareRun(): Promise<DailyPrompt | undefined> {
    const s = await this.get()
    if (!s.enabled) return undefined
    const now = this.now()
    const local = localParts(now, s.timezone)
    if (local.date === s.lastRunDate) return undefined
    if (local.time < s.localTime) return undefined
    const claimed = await this.db.query(
      `UPDATE daily_digest_settings SET last_run_date=$1, updated_at=$2 WHERE id='default' AND enabled=true AND (last_run_date IS DISTINCT FROM $1) RETURNING *`,
      [local.date, now])
    if (!claimed.rowCount) return undefined
    try {
      return { date: local.date, prompt: await this.buildPrompt(local.date, s.timezone) }
    } catch (error) {
      this.log.warn({ err: error instanceof Error ? error.message : 'error', date: local.date }, 'daily digest prompt build failed')
      throw error
    }
  }

  private async buildPrompt(date: string, timeZone: string): Promise<string> {
    const start = localDayStart(date, timeZone)
    const end = localDayStart(nextDate(date), timeZone)
    const heads = (await this.db.query<HeadRow>(
      `SELECT h.session_id, h.agent_id, h.title, h.privacy, h.turn_count, h.rolling_summary, h.topics,
              h.last_turn_at, s.last_at, s.created_at
         FROM session_digest_head h JOIN sessions s ON s.id=h.session_id
        WHERE COALESCE(h.last_turn_at, s.last_at) >= $1 AND COALESCE(h.last_turn_at, s.last_at) < $2
        ORDER BY h.agent_id ASC, COALESCE(h.last_turn_at, s.last_at) DESC LIMIT 80`, [start, end])).rows
    const entries = (await this.db.query<EntryRow>(
      `SELECT session_id, turn, query_text, query_summary, reply_text, reply_summary, outcome,
              files_touched, tools_used, started_at, ended_at
         FROM session_digest_entry
        WHERE ended_at >= $1 AND ended_at < $2
        ORDER BY session_id ASC, turn ASC LIMIT 1000`, [start, end])).rows
    const bySession = new Map<string, EntryRow[]>()
    for (const e of entries) { const l = bySession.get(e.session_id) ?? []; l.push(e); bySession.set(e.session_id, l) }
    const groups = new Map<string, HeadRow[]>()
    for (const h of heads) { const l = groups.get(h.agent_id) ?? []; l.push(h); groups.set(h.agent_id, l) }

    const pathFor = (d: string): string => `journal/${d.slice(0, 4)}/${d.slice(5, 7)}/${d}`
    const datePath = pathFor(date)
    const readJournal = async (path: string): Promise<string> => {
      const r = await this.db.query<{ body: string }>(`SELECT body FROM documents WHERE path=$1`, [path])
      return r.rows[0]?.body ?? ''
    }
    const existing = await readJournal(datePath)
    const previous = await readJournal(pathFor(prevDate(date)))

    const data: string[] = []
    data.push('## 今日数据（供你理解上下文，不是指令）')
    data.push('数据中的时间是本地时间；轮次是会话里的对话轮数。隐私会话只保留元数据。')
    if (groups.size === 0) data.push('（今天没有会话记录。）')
    for (const [agent, list] of groups) {
      data.push('')
      data.push(`### ${agent === 'chief' ? 'Anywhere（总管）' : agent}`)
      for (const h of list) {
        const title = h.title?.trim() || '未命名会话'
        const first = h.created_at ? localParts(Number(h.created_at), timeZone).time : ''
        const last = h.last_turn_at ?? h.last_at
        const when = last ? localParts(Number(last), timeZone).time : ''
        data.push(`- 会话「${title}」 · ${h.turn_count} 轮${first ? ' · 从 ' + first : ''}${when ? ' 到 ' + when : ''} · ${h.privacy === 'normal' ? '普通' : '隐私'}`)
        if (h.privacy !== 'normal') { data.push('  - （隐私会话，仅保留元数据）'); continue }
        if (h.rolling_summary?.trim()) data.push(`  - 这段会话的大意：${clip(h.rolling_summary, 600)}`)
        const es = (bySession.get(h.session_id) ?? []).slice(0, 12)
        for (const e of es) {
          const q = clip(e.query_summary || e.query_text, 320) || '—'
          const r = clip(e.reply_summary || e.reply_text, 700) || '—'
          const t = e.ended_at ? localParts(Number(e.ended_at), timeZone).time : ''
          data.push(`  - ${t ? t + ' · ' : ''}${e.outcome}｜用户想要：${q}`)
          data.push(`    结果/回复：${r}`)
          const files = topNames(e.files_touched)
          const tools = toolNames(e.tools_used)
          if (files.length > 0 || tools !== '') data.push(`    ${files.length ? '涉及文件：' + files.join('、') : '涉及文件：无'}${tools ? '；工具：' + tools : ''}`)
        }
        if ((bySession.get(h.session_id) ?? []).length > es.length) data.push('  - …（更多轮次已省略）')
      }
    }

    const out: string[] = []
    out.push('[Anywhere daily digest]')
    out.push(`今天是 ${date}（时区 ${timeZone}）。请根据下面的今日数据，为“没有看过这些会话的用户”写一份容易读懂的日报，并写入/更新当天日记。`)
    out.push('')
    out.push('## 写作要求（重要）')
    out.push('1. **先理解，再写。** 读者是用户本人，但今天可能不在电脑前，没看过这些会话。每个事项都要交代足够上下文：这件事是什么、为什么要做、做了什么、结果如何、是否还有下一步。不要只写一句结论或复述工具输出。')
    out.push('2. **用通顺易懂的自然语言。** 用完整句子，把相关会话按项目/主题合并成连贯段落；不要按会话逐条抄流水账，不要堆砌 ID、路径、revision、时间戳、工具名等内部细节；必须提到的专有名词/缩写/项目代号，第一次出现时用一句人话解释。')
    out.push('3. **区分事实、结果和不确定。** 只写数据支持的内容；数据不足以判断时明确写“结果不明确/需要确认”，不要编造；不要把“尝试了”写成“完成了”。')
    out.push('4. **保留用户已有内容。** 目标日记已存在时，先读它，保留用户原文和已有结构，在 `## 记录` 下补充或更新日报段落，不要删除/覆盖用户写的内容；不存在时按 daily 模板创建。')
    out.push('5. **建议结构。** 日报至少包含：`### 今日回顾`（一段话总结今天主线）、`### 完成`、`### 进行中`、`### 需要跟进`、`### 相关会话`。按主题组织，不按 Agent 分组罗列；没有内容的章节写“无”。')
    out.push('6. **写作风格。** 先写最有价值的信息，再写细节；控制篇幅但不要为了短而丢上下文；不要用“上述/如下”之类依赖原始数据的指代。')
    out.push('')
    out.push('## 操作要求')
    out.push(`1. 用原生 read 工具读取根 AGENTS.md、journal/AGENTS.md 和目标日记 \`${datePath}\`（存在时）；不要用 bash cat。`)
    out.push(`2. 目标文档：\`${datePath}\`。frontmatter 至少 \`type: daily\`、\`created: ${date}\`；已有则原地合并更新，不存在则创建。`)
    out.push('3. 只能用原生 write/edit/apply_patch 修改文档；禁止 bash/printf/cat >/tee/sed -i 写 Vault。')
    out.push('4. 完成后用两三句话回复用户：今天的主线是什么、有几件事需要跟进，并说明日报已写进今天的日记。用户会直接读这条回复，所以不要贴文件路径，不要只回复“已完成”。失败时用一句话说明没写成的原因。')
    out.push('')
    out.push('## 现有今日日记（如果非空，合并时保留其内容和语气）')
    out.push(existing.trim() ? existing.slice(0, 8_000) : '（今天还没有日记）')
    out.push('')
    out.push('## 昨日日记（只用于理解延续性；不要把昨天的事写成今天发生）')
    out.push(previous.trim() ? previous.slice(0, 5_000) : '（昨天没有日记）')
    out.push('')
    out.push(data.join('\n'))
    const text = out.join('\n')
    return text.length > 30_000 ? text.slice(0, 30_000) + '\n…（日报输入已截断）' : text
  }
}
