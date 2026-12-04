/**
 * Daily Token Usage Analytics (System vs Work Agents, separated & combined). Own work.
 *
 * Aggregates token consumption across:
 *   1) `session_events` (`kind = 'usage'`) — classified strictly into:
 *      - `system`: built-in Super Agent (Chief / Anywhere), Monitor Bot (信息源Bot), Reporter Bot (简报Bot),
 *        Managed Project Bots (项目管家), and Custom Server Bots (专项 Bot);
 *      - `work_agent`: local/remote execution agents (Claude Code, Codex, DSH device agent, ACP agents).
 *   2) `extraction_runs` — Core-side Monitor LLM calls (`system` / `monitor`).
 *   3) `system_token_usage` — Core-side background LLM calls such as Digest/Memory AI summarizer (`system` / `digest`).
 *
 * Handles runtime usage representation differences cleanly (disjoint DSH / legacy Claude SDK vs inclusive
 * Claude stream-json / Codex / transcript imports) and suppresses duplicate `output=0` stream-start preludes.
 */
import { isBuiltinMonitorBotName, isBuiltinReporterBotName, sanitizePgText } from '@anywhereai/protocol'
import type { Config } from '../config.ts'
import type { Db } from '../db/pool.ts'
import { isValidTimezone } from '../chief/proactivity.ts'
import { localDayStart, localParts, nextDate, prevDate } from '../digest/daily.ts'
import { resolveTimezone } from './aggregator.ts'

export type TokenOwnerCategory = 'system' | 'work_agent'

export type TokenAgentRole =
  | 'chief'
  | 'monitor'
  | 'reporter'
  | 'project_bot'
  | 'custom_bot'
  | 'digest'
  | 'work_agent'

export interface TokenTotals {
  /** Total input tokens (uncached + cacheRead + cacheWrite). */
  input: number
  /** Fresh non-cached input tokens. */
  uncachedInput: number
  /** Output tokens. */
  output: number
  /** Prompt cache read tokens. */
  cacheRead: number
  /** Prompt cache creation / write tokens. */
  cacheWrite: number
  /** Reasoning tokens (informational subset of output where reported). */
  reasoning: number
  /** Combined total tokens (`input + output`). */
  total: number
  /** Count of accounted LLM steps / usage records. */
  calls: number
}

export interface AgentTokenBreakdown {
  key: string
  category: TokenOwnerCategory
  role: TokenAgentRole
  agentId: string
  agentName: string
  agentKind: string
  deviceId: string | null
  deviceName: string | null
  tokens: TokenTotals
}

export interface DailyTokenUsageRow {
  date: string
  total: TokenTotals
  system: TokenTotals
  workAgents: TokenTotals
  byAgent: AgentTokenBreakdown[]
}

export interface DailyTokenUsageReport {
  timezone: string
  days: number
  fromDate: string
  toDate: string
  generatedAt: number
  today: DailyTokenUsageRow
  totals: {
    total: TokenTotals
    system: TokenTotals
    workAgents: TokenTotals
  }
  daily: DailyTokenUsageRow[]
  byAgent: AgentTokenBreakdown[]
}

export interface SystemTokenUsageRecordInput {
  occurredAt?: number | undefined
  source: string
  model?: string | null | undefined
  tokensIn: number
  tokensOut: number
  cacheRead?: number | undefined
  cacheWrite?: number | undefined
  reasoning?: number | undefined
  sessionId?: string | null | undefined
}

const finiteNonNeg = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

export function emptyTokenTotals(): TokenTotals {
  return {
    input: 0,
    uncachedInput: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 0,
    calls: 0,
  }
}

export function addTokenTotals(target: TokenTotals, delta: TokenTotals): void {
  target.input += delta.input
  target.uncachedInput += delta.uncachedInput
  target.output += delta.output
  target.cacheRead += delta.cacheRead
  target.cacheWrite += delta.cacheWrite
  target.reasoning += delta.reasoning
  target.total += delta.total
  target.calls += delta.calls
}

export function cloneTokenTotals(t: TokenTotals): TokenTotals {
  return { ...t }
}

/** Fail-open writer for direct Core-side LLM token consumption (e.g. digest/memory AI summarizer). */
export async function recordSystemTokenUsage(db: Db, input: SystemTokenUsageRecordInput): Promise<void> {
  const tin = finiteNonNeg(input.tokensIn)
  const tout = finiteNonNeg(input.tokensOut)
  const cacheRead = finiteNonNeg(input.cacheRead)
  const cacheWrite = finiteNonNeg(input.cacheWrite)
  const reasoning = finiteNonNeg(input.reasoning)
  if (tin + tout + cacheRead + cacheWrite === 0) return
  try {
    await db.query(
      `INSERT INTO system_token_usage(occurred_at, source, model, tokens_in, tokens_out, cache_read, cache_write, reasoning, session_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        input.occurredAt ?? Date.now(),
        sanitizePgText(input.source).slice(0, 64) || 'system',
        input.model ? sanitizePgText(input.model).slice(0, 200) : null,
        tin,
        tout,
        cacheRead,
        cacheWrite,
        reasoning,
        input.sessionId ? sanitizePgText(input.sessionId).slice(0, 200) : null,
      ],
    )
  } catch {
    // Fail-open: telemetry must never disrupt primary LLM workflows.
  }
}

export interface NormalizedUsageEvent {
  tokens: TokenTotals
  /** Raw `usage.tokens.input` before normalization (used for duplicate prelude matching). */
  rawInput: number
}

/**
 * Normalize one `session_events` `usage` payload into canonical `TokenTotals`.
 * Returns `null` for context-only usage snapshots (`tokens` absent) or zero-token payloads.
 */
export function normalizeUsagePayload(
  payload: Record<string, unknown> | null | undefined,
  opts: { isDshRuntime?: boolean } = {},
): NormalizedUsageEvent | null {
  if (!payload || typeof payload !== 'object') return null
  const usage = payload['usage'] as Record<string, unknown> | undefined
  if (!usage || typeof usage !== 'object') return null
  const raw = usage['tokens'] as Record<string, unknown> | undefined
  if (!raw || typeof raw !== 'object') return null

  const rawInput = finiteNonNeg(raw['input'])
  const output = finiteNonNeg(raw['output'])
  const hasLegacyCached = Object.prototype.hasOwnProperty.call(raw, 'cached')
  const cacheRead = finiteNonNeg(raw['cacheRead'] ?? raw['cached'])
  const cacheWrite = finiteNonNeg(raw['cacheWrite'])
  const reasoning = finiteNonNeg(raw['reasoning'])
  const cacheSum = cacheRead + cacheWrite

  const ctxObj = usage['context'] as Record<string, unknown> | undefined
  const ctxTokens = ctxObj && typeof ctxObj === 'object' ? finiteNonNeg(ctxObj['tokens']) : 0

  const isDisjoint = Boolean(
    opts.isDshRuntime === true
    || hasLegacyCached
    || (cacheSum > 0 && rawInput < cacheSum)
    || (cacheSum > 0 && ctxTokens > rawInput && Math.abs(ctxTokens - (rawInput + cacheSum)) <= 2),
  )

  const totalInput = isDisjoint ? rawInput + cacheSum : rawInput
  const uncachedInput = isDisjoint ? rawInput : Math.max(0, rawInput - cacheSum)
  const total = totalInput + output
  if (total <= 0) return null

  return {
    rawInput,
    tokens: {
      input: totalInput,
      uncachedInput,
      output,
      cacheRead,
      cacheWrite,
      reasoning,
      total,
      calls: 1,
    },
  }
}

interface DeclaredAgent {
  id: string
  name: string
  kind: string
  deviceId: string
  deviceName: string
}

interface SessionClassification {
  key: string
  category: TokenOwnerCategory
  role: TokenAgentRole
  agentId: string
  agentName: string
  agentKind: string
  deviceId: string | null
  deviceName: string | null
  isDshRuntime: boolean
}

const KNOWN_WORK_AGENT_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  dsh: 'DSH',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  gemini: 'Gemini CLI',
  kimi: 'Kimi',
  qwen: 'Qwen',
  copilot: 'Copilot',
  goose: 'Goose',
  cline: 'Cline',
}

function defaultAgentName(agentId: string): string {
  return KNOWN_WORK_AGENT_NAMES[agentId.toLowerCase()] ?? agentId
}

interface ClassificationContext {
  byDeviceAgent: Map<string, DeclaredAgent>
  byAgentFallback: Map<string, DeclaredAgent>
  deviceNameById: Map<string, string>
  projectByBotId: Map<string, { slug: string; name: string }>
  monitorSessionIds: Set<string>
  reporterSessionIds: Set<string>
  monitorAgentIdCfg: string
  reporterAgentIdCfg: string
}

function classifySession(
  sess: { sessionId: string; agentId: string; deviceId: string | null; worker: boolean },
  ctx: ClassificationContext,
): SessionClassification {
  const decl = (sess.deviceId ? ctx.byDeviceAgent.get(`${sess.deviceId}\u0000${sess.agentId}`) : undefined)
    ?? ctx.byAgentFallback.get(sess.agentId)
  const deviceName = (sess.deviceId ? ctx.deviceNameById.get(sess.deviceId) : undefined) ?? decl?.deviceName ?? null
  const kind = decl?.kind ?? ''
  const name = decl?.name ?? ''

  // 1) Built-in Chief (Super Agent)
  if (kind === 'super' || sess.agentId === 'chief') {
    return {
      key: 'system:chief',
      category: 'system',
      role: 'chief',
      agentId: 'chief',
      agentName: name || 'Anywhere',
      agentKind: 'super',
      deviceId: sess.deviceId,
      deviceName,
      isDshRuntime: true,
    }
  }

  // 2) Built-in Monitor Bot (信息源Bot)
  const isMonitor = sess.agentId === 'ag_monitor'
    || (ctx.monitorAgentIdCfg !== 'auto' && sess.agentId === ctx.monitorAgentIdCfg)
    || ctx.monitorSessionIds.has(sess.sessionId)
    || (kind === 'server-bot' && isBuiltinMonitorBotName(name))
  if (isMonitor) {
    return {
      key: 'system:monitor',
      category: 'system',
      role: 'monitor',
      agentId: sess.agentId || 'ag_monitor',
      agentName: '信息源Bot',
      agentKind: 'server-bot',
      deviceId: sess.deviceId,
      deviceName,
      isDshRuntime: true,
    }
  }

  // 3) Built-in Reporter Bot (简报Bot)
  const isReporter = sess.agentId === 'ag_reporter'
    || (ctx.reporterAgentIdCfg !== 'auto' && sess.agentId === ctx.reporterAgentIdCfg)
    || ctx.reporterSessionIds.has(sess.sessionId)
    || (kind === 'server-bot' && isBuiltinReporterBotName(name))
  if (isReporter) {
    return {
      key: 'system:reporter',
      category: 'system',
      role: 'reporter',
      agentId: sess.agentId || 'ag_reporter',
      agentName: '简报Bot',
      agentKind: 'server-bot',
      deviceId: sess.deviceId,
      deviceName,
      isDshRuntime: true,
    }
  }

  // 4) Managed Project Bot (项目管家)
  const proj = ctx.projectByBotId.get(sess.agentId)
  if (proj) {
    return {
      key: `system:project:${proj.slug}`,
      category: 'system',
      role: 'project_bot',
      agentId: sess.agentId,
      agentName: name || `${proj.name} 管家`,
      agentKind: 'server-bot',
      deviceId: sess.deviceId,
      deviceName,
      isDshRuntime: true,
    }
  }

  // 5) Custom Server Bot or unspecified system worker
  if (kind === 'server-bot' || sess.worker === true) {
    return {
      key: `system:bot:${sess.agentId}`,
      category: 'system',
      role: 'custom_bot',
      agentId: sess.agentId,
      agentName: name || sess.agentId,
      agentKind: 'server-bot',
      deviceId: sess.deviceId,
      deviceName,
      isDshRuntime: true,
    }
  }

  // 6) Work Agent (Claude Code, Codex, DSH device agent, ACP agents, etc.)
  const isDshWorkAgent = sess.agentId === 'dsh' || kind === 'device-bot'
  const workKey = sess.deviceId ? `work:${sess.deviceId}:${sess.agentId}` : `work:${sess.agentId}`
  return {
    key: workKey,
    category: 'work_agent',
    role: 'work_agent',
    agentId: sess.agentId,
    agentName: name || defaultAgentName(sess.agentId),
    agentKind: kind || 'cli',
    deviceId: sess.deviceId,
    deviceName,
    isDshRuntime: isDshWorkAgent,
  }
}

export interface QueryDailyTokenUsageOptions {
  days?: number | undefined
  timezone?: string | undefined
  now?: number | undefined
}

/**
 * Query daily token usage for the last `days` local calendar days (inclusive of today).
 * Always returns zero-filled daily buckets in ascending date order, split by `system`, `workAgents`, and combined `total`.
 */
export async function queryDailyTokenUsage(
  db: Db,
  cfg: Pick<Config, 'AA_MONITOR_AGENT_ID' | 'AA_REPORTER_AGENT_ID'>,
  opts: QueryDailyTokenUsageOptions = {},
): Promise<DailyTokenUsageReport> {
  const now = opts.now ?? Date.now()
  const days = Math.min(90, Math.max(1, Math.trunc(opts.days ?? 14)))
  const rawTz = opts.timezone?.trim()
  const timezone = rawTz && isValidTimezone(rawTz) ? rawTz : await resolveTimezone(db)

  const todayDate = localParts(now, timezone).date
  let fromDate = todayDate
  for (let i = 1; i < days; i++) fromDate = prevDate(fromDate)
  const fromMs = localDayStart(fromDate, timezone)
  const toMs = localDayStart(nextDate(todayDate), timezone)

  // Build ordered date buckets
  const dateList: string[] = []
  for (let cur = fromDate; cur <= todayDate; cur = nextDate(cur)) {
    dateList.push(cur)
    if (dateList.length >= 100) break
  }

  interface MutableDay {
    date: string
    total: TokenTotals
    system: TokenTotals
    workAgents: TokenTotals
    agents: Map<string, AgentTokenBreakdown>
  }

  const dayMap = new Map<string, MutableDay>()
  for (const date of dateList) {
    dayMap.set(date, {
      date,
      total: emptyTokenTotals(),
      system: emptyTokenTotals(),
      workAgents: emptyTokenTotals(),
      agents: new Map(),
    })
  }
  const periodTotals = {
    total: emptyTokenTotals(),
    system: emptyTokenTotals(),
    workAgents: emptyTokenTotals(),
  }
  const periodAgents = new Map<string, AgentTokenBreakdown>()

  const addEntry = (
    date: string,
    meta: Omit<AgentTokenBreakdown, 'tokens'>,
    delta: TokenTotals,
  ): void => {
    const day = dayMap.get(date)
    if (!day) return
    addTokenTotals(day.total, delta)
    addTokenTotals(periodTotals.total, delta)
    if (meta.category === 'system') {
      addTokenTotals(day.system, delta)
      addTokenTotals(periodTotals.system, delta)
    } else {
      addTokenTotals(day.workAgents, delta)
      addTokenTotals(periodTotals.workAgents, delta)
    }
    const existingDay = day.agents.get(meta.key)
    if (existingDay) {
      addTokenTotals(existingDay.tokens, delta)
    } else {
      day.agents.set(meta.key, { ...meta, tokens: cloneTokenTotals(delta) })
    }
    const existingPeriod = periodAgents.get(meta.key)
    if (existingPeriod) {
      addTokenTotals(existingPeriod.tokens, delta)
    } else {
      periodAgents.set(meta.key, { ...meta, tokens: cloneTokenTotals(delta) })
    }
  }

  // Load metadata for accurate system vs work_agent classification in parallel
  const [devRes, projRes, usageRes, extractRes, sysLlmRes] = await Promise.all([
    db.query<{
      id: string
      name: string
      node_hello: { agents?: Array<{ id?: string; name?: string; kind?: string }> } | null
    }>(`SELECT id, name, node_hello FROM devices`),
    db.query<{ slug: string; name: string; bot_agent_id: string | null }>(
      `SELECT slug, name, bot_agent_id FROM projects WHERE bot_agent_id IS NOT NULL`,
    ).catch(() => ({ rows: [] as Array<{ slug: string; name: string; bot_agent_id: string | null }> })),
    db.query<{
      session_id: string
      seq: number
      received_at: number
      usage: Record<string, unknown> | null
      agent_id: string
      device_id: string | null
      worker: boolean
    }>(
      // Only the `usage` object is needed (not the whole payload): smaller rows, less JSON parsing.
      `SELECT se.session_id, se.seq, se.received_at, se.payload->'usage' AS usage,
              s.agent_id, s.device_id, s.worker
         FROM session_events se
         JOIN sessions s ON s.id = se.session_id
        WHERE se.kind = 'usage'
          AND se.received_at >= $1
          AND se.received_at < $2
        ORDER BY se.session_id ASC, se.seq ASC`,
      [fromMs, toMs],
    ),
    db.query<{
      started_at: number
      tokens_in: number
      tokens_out: number
    }>(
      `SELECT started_at, tokens_in, tokens_out
         FROM extraction_runs
        WHERE started_at >= $1 AND started_at < $2
          AND (tokens_in > 0 OR tokens_out > 0)`,
      [fromMs, toMs],
    ).catch(() => ({ rows: [] as Array<{ started_at: number; tokens_in: number; tokens_out: number }> })),
    db.query<{
      occurred_at: number
      source: string
      tokens_in: number
      tokens_out: number
      cache_read: number
      cache_write: number
      reasoning: number
    }>(
      `SELECT occurred_at, source, tokens_in, tokens_out, cache_read, cache_write, reasoning
         FROM system_token_usage
        WHERE occurred_at >= $1 AND occurred_at < $2`,
      [fromMs, toMs],
    ).catch(() => ({
      rows: [] as Array<{
        occurred_at: number
        source: string
        tokens_in: number
        tokens_out: number
        cache_read: number
        cache_write: number
        reasoning: number
      }>,
    })),
  ])

  // Check worker session ownership only for worker sessions observed in the window
  const workerSessionIds = [...new Set(usageRes.rows.filter((r) => r.worker).map((r) => r.session_id))]
  const monitorSessionIds = new Set<string>()
  const reporterSessionIds = new Set<string>()
  if (workerSessionIds.length > 0) {
    const [monWinRes, repWinRes] = await Promise.all([
      db.query<{ session_id: string }>(
        `SELECT DISTINCT session_id FROM source_windows WHERE session_id = ANY($1::text[])`,
        [workerSessionIds],
      ).catch(() => ({ rows: [] as Array<{ session_id: string }> })),
      db.query<{ session_id: string }>(
        `SELECT DISTINCT session_id FROM report_worker_sessions WHERE session_id = ANY($1::text[])
         UNION
         SELECT DISTINCT worker_session_id AS session_id FROM periodic_report_runs WHERE worker_session_id = ANY($1::text[])`,
        [workerSessionIds],
      ).catch(() => ({ rows: [] as Array<{ session_id: string }> })),
    ])
    for (const r of monWinRes.rows) if (r.session_id) monitorSessionIds.add(r.session_id)
    for (const r of repWinRes.rows) if (r.session_id) reporterSessionIds.add(r.session_id)
  }

  const byDeviceAgent = new Map<string, DeclaredAgent>()
  const byAgentFallback = new Map<string, DeclaredAgent>()
  const deviceNameById = new Map<string, string>()
  for (const d of devRes.rows) {
    deviceNameById.set(d.id, d.name)
    for (const a of d.node_hello?.agents ?? []) {
      const id = typeof a.id === 'string' ? a.id.trim() : ''
      if (!id) continue
      const decl: DeclaredAgent = {
        id,
        name: typeof a.name === 'string' && a.name.trim() !== '' ? a.name.trim() : id,
        kind: typeof a.kind === 'string' ? a.kind : '',
        deviceId: d.id,
        deviceName: d.name,
      }
      byDeviceAgent.set(`${d.id}\u0000${id}`, decl)
      if (!byAgentFallback.has(id) || decl.kind === 'super' || decl.kind === 'server-bot') {
        byAgentFallback.set(id, decl)
      }
    }
  }
  const projectByBotId = new Map<string, { slug: string; name: string }>()
  for (const p of projRes.rows) {
    if (p.bot_agent_id) projectByBotId.set(p.bot_agent_id, { slug: p.slug, name: p.name })
  }

  const classCtx: ClassificationContext = {
    byDeviceAgent,
    byAgentFallback,
    deviceNameById,
    projectByBotId,
    monitorSessionIds,
    reporterSessionIds,
    monitorAgentIdCfg: cfg.AA_MONITOR_AGENT_ID,
    reporterAgentIdCfg: cfg.AA_REPORTER_AGENT_ID,
  }

  // Local-day bucketing by precomputed day boundaries (binary search) instead of an Intl format per row.
  const dayStarts = dateList.map((d) => localDayStart(d, timezone))
  const dateOf = (at: number): string => {
    if (at < (dayStarts[0] ?? fromMs) || at >= toMs) return localParts(at, timezone).date
    let lo = 0, hi = dayStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (dayStarts[mid]! <= at) lo = mid
      else hi = mid - 1
    }
    return dateList[lo]!
  }

  // 1) Process session usage events (sorted by session_id, seq so duplicate stream-start preludes can be deduped)
  const classCache = new Map<string, SessionClassification>()
  const rows = usageRes.rows
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!
    let cls = classCache.get(r.session_id)
    if (!cls) {
      cls = classifySession(
        { sessionId: r.session_id, agentId: r.agent_id, deviceId: r.device_id, worker: r.worker === true },
        classCtx,
      )
      classCache.set(r.session_id, cls)
    }
    const norm = normalizeUsagePayload(r.usage === null ? null : { usage: r.usage }, { isDshRuntime: cls.isDshRuntime })
    if (!norm) continue

    // Suppress historical Claude stream-json `message_start` preludes (output=0) immediately followed by
    // the matching `assistant` usage event (same input, output>0) in the same session.
    if (!cls.isDshRuntime && norm.tokens.output === 0 && norm.tokens.input > 0 && i + 1 < rows.length) {
      const next = rows[i + 1]!
      if (next.session_id === r.session_id && Math.abs(Number(next.received_at) - Number(r.received_at)) <= 120_000) {
        const nextNorm = normalizeUsagePayload(next.usage === null ? null : { usage: next.usage }, { isDshRuntime: cls.isDshRuntime })
        if (
          nextNorm
          && nextNorm.tokens.output > 0
          && nextNorm.tokens.input === norm.tokens.input
          && nextNorm.tokens.cacheRead === norm.tokens.cacheRead
          && nextNorm.tokens.cacheWrite === norm.tokens.cacheWrite
        ) {
          continue
        }
      }
    }

    const date = dateOf(Number(r.received_at))
    addEntry(
      date,
      {
        key: cls.key,
        category: cls.category,
        role: cls.role,
        agentId: cls.agentId,
        agentName: cls.agentName,
        agentKind: cls.agentKind,
        deviceId: cls.deviceId,
        deviceName: cls.deviceName,
      },
      norm.tokens,
    )
  }

  // 2) Process Core-side Monitor LLM runs (`extraction_runs`) -> system / monitor
  for (const er of extractRes.rows) {
    const tin = finiteNonNeg(er.tokens_in)
    const tout = finiteNonNeg(er.tokens_out)
    if (tin + tout <= 0) continue
    const date = localParts(Number(er.started_at), timezone).date
    addEntry(
      date,
      {
        key: 'system:monitor',
        category: 'system',
        role: 'monitor',
        agentId: 'ag_monitor',
        agentName: '信息源Bot',
        agentKind: 'server-bot',
        deviceId: null,
        deviceName: null,
      },
      {
        input: tin,
        uncachedInput: tin,
        output: tout,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        total: tin + tout,
        calls: 1,
      },
    )
  }

  // 3) Process Core-side background LLM calls (`system_token_usage`, e.g. digest/memory AI) -> system / digest
  for (const su of sysLlmRes.rows) {
    const tin = finiteNonNeg(su.tokens_in)
    const tout = finiteNonNeg(su.tokens_out)
    const cacheRead = finiteNonNeg(su.cache_read)
    const cacheWrite = finiteNonNeg(su.cache_write)
    const reasoning = finiteNonNeg(su.reasoning)
    const totalInput = tin >= cacheRead + cacheWrite ? tin : tin + cacheRead + cacheWrite
    const uncachedInput = Math.max(0, totalInput - cacheRead - cacheWrite)
    const total = totalInput + tout
    if (total <= 0) continue
    const date = localParts(Number(su.occurred_at), timezone).date
    const src = su.source || 'digest'
    const label = src === 'digest' ? '摘要与记忆模型' : src
    addEntry(
      date,
      {
        key: `system:llm:${src}`,
        category: 'system',
        role: 'digest',
        agentId: `sys_${src}`,
        agentName: label,
        agentKind: 'system-llm',
        deviceId: null,
        deviceName: null,
      },
      {
        input: totalInput,
        uncachedInput,
        output: tout,
        cacheRead,
        cacheWrite,
        reasoning,
        total,
        calls: 1,
      },
    )
  }

  const sortAgents = (map: Map<string, AgentTokenBreakdown>): AgentTokenBreakdown[] =>
    [...map.values()].sort((a, b) => b.tokens.total - a.tokens.total || a.agentName.localeCompare(b.agentName))

  const daily: DailyTokenUsageRow[] = dateList.map((date) => {
    const d = dayMap.get(date)!
    return {
      date: d.date,
      total: d.total,
      system: d.system,
      workAgents: d.workAgents,
      byAgent: sortAgents(d.agents),
    }
  })

  const today = daily[daily.length - 1] ?? {
    date: todayDate,
    total: emptyTokenTotals(),
    system: emptyTokenTotals(),
    workAgents: emptyTokenTotals(),
    byAgent: [],
  }

  return {
    timezone,
    days: daily.length,
    fromDate,
    toDate: todayDate,
    generatedAt: now,
    today,
    totals: periodTotals,
    daily,
    byAgent: sortAgents(periodAgents),
  }
}
