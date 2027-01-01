/**
 * Daily Token Usage API client, pure chart/formatting/CSV helpers, and deterministic demo data builder. Own work.
 */
import { hubClient } from './index'

export type TokenOwnerCategory = 'system' | 'work_agent'
export type TokenAgentRole =
  | 'chief'
  | 'monitor'
  | 'reporter'
  | 'project_bot'
  | 'custom_bot'
  | 'plugin_bot'
  | 'external_bot'
  | 'digest'
  | 'work_agent'

export type TokenRangeDays = 7 | 14 | 30 | 90
export type TokenViewScope = 'all' | 'system' | 'work_agent'

export interface TokenTotals {
  input: number
  uncachedInput: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  total: number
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
  botId?: string | null
  executorKind?: string | null
  executorEngine?: string | null
  tokens: TokenTotals
}

export interface RegisteredBotCoverage {
  key: string
  botId: string
  role: TokenAgentRole
  agentName: string
  status: 'active' | 'disabled'
  executorKind: string | null
  executorEngine: string | null
  deviceId: string | null
  deviceName: string | null
  turnsInPeriod: number
  contextOnlyEventsInPeriod: number
  tokensInPeriod: number
  usageStatus: 'reported' | 'executor_unreported' | 'no_activity'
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
  registeredBots?: RegisteredBotCoverage[]
}

export function formatTokenCount(n: number): string {
  const v = Number.isFinite(n) && n > 0 ? Math.round(n) : 0
  // Promote near-threshold values cleanly so 999,500 displays as "1.00M" instead of "1000k".
  if (v >= 999_950_000) return `${(v / 1_000_000_000).toFixed(v >= 9_995_000_000 ? 1 : 2)}B`
  if (v >= 999_500) return `${(v / 1_000_000).toFixed(v >= 9_995_000 ? 1 : 2)}M`
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 99_950 ? 0 : 1)}k`
  return String(v)
}

export function formatExactTokens(n: number): string {
  const v = Number.isFinite(n) && n > 0 ? Math.round(n) : 0
  return v.toLocaleString('en-US')
}

export function sharePercent(part: number, whole: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0 || part <= 0) return 0
  return Math.min(100, Math.round((part / whole) * 1000) / 10)
}

/** Compute two complementary percentage shares (1 decimal place) that always sum cleanly to 100% when total > 0. */
export function splitShares(a: number, b: number): [number, number] {
  const va = Number.isFinite(a) && a > 0 ? a : 0
  const vb = Number.isFinite(b) && b > 0 ? b : 0
  const total = va + vb
  if (total <= 0) return [0, 0]
  const pa = sharePercent(va, total)
  const pb = Math.max(0, Math.round((100 - pa) * 10) / 10)
  return [pa, pb]
}

export function cacheHitPercent(t: Pick<TokenTotals, 'input' | 'cacheRead'>): number {
  if (!t.input || t.input <= 0 || !t.cacheRead || t.cacheRead <= 0) return 0
  return Math.min(100, Math.round((t.cacheRead / t.input) * 1000) / 10)
}

export function valueForScope(row: Pick<DailyTokenUsageRow, 'total' | 'system' | 'workAgents'>, scope: TokenViewScope): TokenTotals {
  if (scope === 'system') return row.system
  if (scope === 'work_agent') return row.workAgents
  return row.total
}

export function shortDateLabel(date: string): string {
  return date.length >= 10 ? date.slice(5, 10) : date
}

const ENGINE_LABELS: Record<string, string> = {
  dsh: 'DSH',
  claude: 'Claude',
  codex: 'Codex',
  'codex-acp': 'Codex ACP',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  gemini: 'Gemini',
  opencode: 'OpenCode',
  kimi: 'Kimi',
  qwen: 'Qwen',
  copilot: 'Copilot',
  goose: 'Goose',
  cline: 'Cline',
  external: 'External',
  'external-mcp': 'External',
}

export function executorEngineLabel(engine?: string | null, executorKind?: string | null): string | null {
  const e = engine?.trim().toLowerCase() ?? ''
  if (e && ENGINE_LABELS[e]) return ENGINE_LABELS[e]!
  if (e && e !== 'system-llm') return engine!.trim()
  if (executorKind === 'dsh-builtin') return 'DSH'
  if (executorKind === 'external-mcp') return 'External'
  return null
}

const BUILTIN_MONITOR_NAMES = new Set(['信息源bot', '监控员', 'source bot'])
const BUILTIN_REPORTER_NAMES = new Set(['简报bot', '报告员', 'report bot'])

/** Match a Console `Agent` object to its live today token total from `/api/v1/analytics/tokens?days=1`. */
export function findAgentTodayTokens(
  report: DailyTokenUsageReport | null,
  agent: { id: string; deviceId: string | null; kind?: string; botId?: string | null; name?: string },
  projectBotAgentId?: string | null,
): number | null {
  if (!report) return null
  const list = report.today.byAgent
  const rawId = agent.deviceId && agent.id.startsWith(`${agent.deviceId}:`)
    ? agent.id.slice(agent.deviceId.length + 1)
    : agent.id
  const candidateIds = new Set<string>([agent.id, rawId])
  if (agent.botId) candidateIds.add(agent.botId)
  if (projectBotAgentId) candidateIds.add(projectBotAgentId)

  if (agent.kind === 'super' || candidateIds.has('chief')) {
    return list.find((x) => x.key === 'system:chief')?.tokens.total ?? 0
  }
  const lowerName = (agent.name ?? '').trim().toLowerCase()
  if (candidateIds.has('ag_monitor') || (agent.kind === 'server-bot' && BUILTIN_MONITOR_NAMES.has(lowerName))) {
    const mon = list.find((x) => x.key === 'system:monitor' || x.role === 'monitor')
    if (mon) return mon.tokens.total
  }
  if (candidateIds.has('ag_reporter') || (agent.kind === 'server-bot' && BUILTIN_REPORTER_NAMES.has(lowerName))) {
    const rep = list.find((x) => x.key === 'system:reporter' || x.role === 'reporter')
    if (rep) return rep.tokens.total
  }
  const byBotOrKey = list.find((x) =>
    x.category === 'system'
    && (
      (x.botId && candidateIds.has(x.botId))
      || candidateIds.has(x.agentId)
      || (x.key.startsWith('system:bot:') && candidateIds.has(x.key.slice('system:bot:'.length)))
    ),
  )
  if (byBotOrKey) return byBotOrKey.tokens.total

  if (agent.kind !== 'server-bot') {
    const byWork = list.find((x) =>
      x.category === 'work_agent'
      && candidateIds.has(x.agentId)
      && (agent.deviceId === null || x.deviceId === agent.deviceId),
    )
    if (byWork) return byWork.tokens.total
  }
  return 0
}

function csvCell(val: string | number | null | undefined): string {
  const s = val === null || val === undefined ? '' : String(val)
  // Neutralize spreadsheet formula prefixes (=, +, -, @, tab, CR) before RFC-4180 quoting.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

/** Build an RFC-4180 CSV export of daily + per-agent token usage for the active scope. */
export function buildTokenUsageCsv(report: DailyTokenUsageReport, scope: TokenViewScope = 'all'): string {
  const lines: string[] = [
    ['section', 'date', 'category', 'role', 'name', 'executor', 'device', 'input', 'uncached_input', 'cache_read', 'cache_write', 'output', 'reasoning', 'total', 'calls'].join(','),
  ]
  for (const d of report.daily) {
    const t = valueForScope(d, scope)
    lines.push([
      'daily_summary',
      d.date,
      scope,
      '',
      '',
      '',
      '',
      t.input,
      t.uncachedInput,
      t.cacheRead,
      t.cacheWrite,
      t.output,
      t.reasoning,
      t.total,
      t.calls,
    ].map(csvCell).join(','))
    for (const a of d.byAgent) {
      if (scope !== 'all' && a.category !== scope) continue
      lines.push([
        'daily_agent',
        d.date,
        a.category,
        a.role,
        a.agentName,
        executorEngineLabel(a.executorEngine, a.executorKind) ?? '',
        a.deviceName ?? '',
        a.tokens.input,
        a.tokens.uncachedInput,
        a.tokens.cacheRead,
        a.tokens.cacheWrite,
        a.tokens.output,
        a.tokens.reasoning,
        a.tokens.total,
        a.tokens.calls,
      ].map(csvCell).join(','))
    }
  }
  return lines.join('\r\n') + '\r\n'
}

/** Pick nice rounded Y-axis ceiling for bar chart readability. */
export function niceAxisMax(maxVal: number): number {
  if (!Number.isFinite(maxVal) || maxVal <= 0) return 1_000
  const exp = Math.floor(Math.log10(maxVal))
  const mag = 10 ** exp
  const norm = maxVal / mag
  const step = norm <= 1.2 ? 1.2 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10
  return Math.ceil(step * mag)
}

export function detectBrowserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
}

export async function fetchDailyTokenUsage(days: number = 14, tz?: string): Promise<DailyTokenUsageReport> {
  const timezone = tz?.trim() || detectBrowserTimezone()
  return hubClient.get<DailyTokenUsageReport>('/api/v1/analytics/tokens', {
    query: { days, tz: timezone },
  })
}

function makeTotals(uncachedInput: number, cacheRead: number, output: number, calls: number, cacheWrite = 0, reasoning = 0): TokenTotals {
  const input = uncachedInput + cacheRead + cacheWrite
  return { input, uncachedInput, output, cacheRead, cacheWrite, reasoning, total: input + output, calls }
}

function addInto(a: TokenTotals, b: TokenTotals): void {
  a.input += b.input
  a.uncachedInput += b.uncachedInput
  a.output += b.output
  a.cacheRead += b.cacheRead
  a.cacheWrite += b.cacheWrite
  a.reasoning += b.reasoning
  a.total += b.total
  a.calls += b.calls
}

function emptyTotals(): TokenTotals {
  return { input: 0, uncachedInput: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, calls: 0 }
}

/** Deterministic demo dataset so Demo Mode previews the full Token Usage panel cleanly. */
export function buildDemoTokenUsage(days: TokenRangeDays, anchorDate = '2026-12-04'): DailyTokenUsageReport {
  const baseMs = Date.parse(`${anchorDate}T12:00:00Z`)
  const daily: DailyTokenUsageRow[] = []
  const periodTotals = { total: emptyTotals(), system: emptyTotals(), workAgents: emptyTotals() }
  const periodMap = new Map<string, AgentTokenBreakdown>()

  for (let offset = days - 1; offset >= 0; offset--) {
    const dt = new Date(baseMs - offset * 86_400_000)
    const date = dt.toISOString().slice(0, 10)
    const wave = ((days - offset) * 37 + offset * 13) % 10
    const scale = 0.65 + wave * 0.11

    const entries: AgentTokenBreakdown[] = [
      {
        key: 'system:chief',
        category: 'system',
        role: 'chief',
        agentId: 'chief',
        botId: 'chief',
        agentName: 'Anywhere',
        agentKind: 'super',
        executorKind: 'dsh-builtin',
        executorEngine: 'dsh',
        deviceId: null,
        deviceName: null,
        tokens: makeTotals(Math.round(14_000 * scale), Math.round(68_000 * scale), Math.round(6_400 * scale), Math.max(4, Math.round(12 * scale)), Math.round(4_200 * scale)),
      },
      {
        key: 'system:bot:bot_paper_a',
        category: 'system',
        role: 'project_bot',
        agentId: 'bot_paper_a',
        botId: 'bot_paper_a',
        agentName: 'Paper-A 管家',
        agentKind: 'server-bot',
        executorKind: 'local-cli',
        executorEngine: 'claude',
        deviceId: 'dev_mac',
        deviceName: 'MacBook Pro',
        tokens: makeTotals(Math.round(8_400 * scale), Math.round(42_000 * scale), Math.round(4_100 * scale), Math.max(3, Math.round(7 * scale)), Math.round(2_100 * scale)),
      },
      {
        key: 'system:monitor',
        category: 'system',
        role: 'monitor',
        agentId: 'ag_monitor',
        botId: 'ag_monitor',
        agentName: '信息源Bot',
        agentKind: 'server-bot',
        executorKind: 'dsh-builtin',
        executorEngine: 'dsh',
        deviceId: null,
        deviceName: null,
        tokens: makeTotals(Math.round(9_200 * scale), Math.round(24_000 * scale), Math.round(2_800 * scale), Math.max(3, Math.round(8 * scale))),
      },
      {
        key: 'system:reporter',
        category: 'system',
        role: 'reporter',
        agentId: 'ag_reporter',
        botId: 'ag_reporter',
        agentName: '简报Bot',
        agentKind: 'server-bot',
        executorKind: 'dsh-builtin',
        executorEngine: 'dsh',
        deviceId: null,
        deviceName: null,
        tokens: makeTotals(Math.round(6_500 * scale), Math.round(18_000 * scale), Math.round(3_600 * scale), Math.max(2, Math.round(4 * scale))),
      },
      {
        key: 'work:mac:claude',
        category: 'work_agent',
        role: 'work_agent',
        agentId: 'claude',
        botId: null,
        agentName: 'Claude Code',
        agentKind: 'cli',
        executorKind: 'local-cli',
        executorEngine: 'claude',
        deviceId: 'dev_mac',
        deviceName: 'MacBook Pro',
        tokens: makeTotals(Math.round(22_000 * scale), Math.round(185_000 * scale), Math.round(18_500 * scale), Math.max(5, Math.round(18 * scale)), Math.round(16_000 * scale)),
      },
      {
        key: 'work:mac:codex',
        category: 'work_agent',
        role: 'work_agent',
        agentId: 'codex',
        botId: null,
        agentName: 'Codex',
        agentKind: 'cli',
        executorKind: 'local-cli',
        executorEngine: 'codex',
        deviceId: 'dev_mac',
        deviceName: 'MacBook Pro',
        tokens: makeTotals(Math.round(11_000 * scale), Math.round(74_000 * scale), Math.round(9_200 * scale), Math.max(3, Math.round(9 * scale)), 0, Math.round(3_400 * scale)),
      },
    ]

    const total = emptyTotals()
    const system = emptyTotals()
    const workAgents = emptyTotals()
    for (const item of entries) {
      addInto(total, item.tokens)
      addInto(periodTotals.total, item.tokens)
      if (item.category === 'system') {
        addInto(system, item.tokens)
        addInto(periodTotals.system, item.tokens)
      } else {
        addInto(workAgents, item.tokens)
        addInto(periodTotals.workAgents, item.tokens)
      }
      const prev = periodMap.get(item.key)
      if (prev) addInto(prev.tokens, item.tokens)
      else periodMap.set(item.key, { ...item, tokens: { ...item.tokens } })
    }
    daily.push({
      date,
      total,
      system,
      workAgents,
      byAgent: entries.sort((a, b) => b.tokens.total - a.tokens.total),
    })
  }

  const byAgent = [...periodMap.values()].sort((a, b) => b.tokens.total - a.tokens.total)
  const registeredBots: RegisteredBotCoverage[] = byAgent
    .filter((a) => a.category === 'system' && a.botId)
    .map((a) => ({
      key: a.key,
      botId: a.botId!,
      role: a.role,
      agentName: a.agentName,
      status: 'active',
      executorKind: a.executorKind ?? null,
      executorEngine: a.executorEngine ?? null,
      deviceId: a.deviceId,
      deviceName: a.deviceName,
      turnsInPeriod: a.tokens.calls,
      contextOnlyEventsInPeriod: 0,
      tokensInPeriod: a.tokens.total,
      usageStatus: 'reported',
    }))

  return {
    timezone: detectBrowserTimezone(),
    days,
    fromDate: daily[0]?.date ?? anchorDate,
    toDate: daily[daily.length - 1]?.date ?? anchorDate,
    generatedAt: baseMs,
    today: daily[daily.length - 1]!,
    totals: periodTotals,
    daily,
    byAgent,
    registeredBots,
  }
}
