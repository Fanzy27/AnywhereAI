/**
 * Daily Token Usage API client, pure chart/formatting helpers, and deterministic demo data builder. Own work.
 */
import { hubClient } from './index'

export type TokenOwnerCategory = 'system' | 'work_agent'
export type TokenAgentRole =
  | 'chief'
  | 'monitor'
  | 'reporter'
  | 'project_bot'
  | 'custom_bot'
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

export function formatTokenCount(n: number): string {
  const v = Number.isFinite(n) && n > 0 ? Math.round(n) : 0
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(v >= 10_000_000_000 ? 1 : 2)}B`
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2)}M`
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1)}k`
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
        agentName: 'Anywhere',
        agentKind: 'super',
        deviceId: null,
        deviceName: null,
        tokens: makeTotals(Math.round(14_000 * scale), Math.round(68_000 * scale), Math.round(6_400 * scale), Math.max(4, Math.round(12 * scale)), Math.round(4_200 * scale)),
      },
      {
        key: 'system:monitor',
        category: 'system',
        role: 'monitor',
        agentId: 'ag_monitor',
        agentName: '信息源Bot',
        agentKind: 'server-bot',
        deviceId: null,
        deviceName: null,
        tokens: makeTotals(Math.round(9_200 * scale), Math.round(24_000 * scale), Math.round(2_800 * scale), Math.max(3, Math.round(8 * scale))),
      },
      {
        key: 'system:reporter',
        category: 'system',
        role: 'reporter',
        agentId: 'ag_reporter',
        agentName: '简报Bot',
        agentKind: 'server-bot',
        deviceId: null,
        deviceName: null,
        tokens: makeTotals(Math.round(6_500 * scale), Math.round(18_000 * scale), Math.round(3_600 * scale), Math.max(2, Math.round(4 * scale))),
      },
      {
        key: 'work:mac:claude',
        category: 'work_agent',
        role: 'work_agent',
        agentId: 'claude',
        agentName: 'Claude Code',
        agentKind: 'cli',
        deviceId: 'dev_mac',
        deviceName: 'MacBook Pro',
        tokens: makeTotals(Math.round(22_000 * scale), Math.round(185_000 * scale), Math.round(18_500 * scale), Math.max(5, Math.round(18 * scale)), Math.round(16_000 * scale)),
      },
      {
        key: 'work:mac:codex',
        category: 'work_agent',
        role: 'work_agent',
        agentId: 'codex',
        agentName: 'Codex',
        agentKind: 'cli',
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

  return {
    timezone: detectBrowserTimezone(),
    days,
    fromDate: daily[0]?.date ?? anchorDate,
    toDate: daily[daily.length - 1]?.date ?? anchorDate,
    generatedAt: baseMs,
    today: daily[daily.length - 1]!,
    totals: periodTotals,
    daily,
    byAgent: [...periodMap.values()].sort((a, b) => b.tokens.total - a.tokens.total),
  }
}
