/**
 * Daily Token Usage Analytics (System vs Work Agents, separated & combined). Own work.
 *
 * Aggregates token consumption across:
 *   1) `session_events` (`kind = 'usage'`) + `deleted_session_token_usage` (preserved across session deletions) —
 *      classified authoritatively via `sessions.bot_id` + `bots` registry + `bot_dsh_bindings` +
 *      `bot_execution_switches` + `projects` + `project_bot_bindings` + `devices.node_hello` into:
 *      - `system`: built-in Super Agent (Chief / Anywhere), Monitor Bot (信息源Bot), Reporter Bot (简报Bot),
 *        Managed Project Bots (项目管家), Plugin Template Bots, Custom Server Bots, and External Bots;
 *      - `work_agent`: local/remote execution agents (Claude Code, Codex, Antigravity, DSH device agent, ACP agents).
 *   2) `extraction_runs` — Core-side Monitor LLM calls (`system` / `monitor`).
 *   3) `system_token_usage` — Core-side background LLM calls such as Digest/Memory AI summarizer (`system` / `digest`).
 *
 * Handles runtime usage representation differences cleanly (disjoint DSH / legacy Claude SDK vs inclusive
 * Claude stream-json / Codex / ACP / transcript imports), uses `bot_execution_switches` timestamps when a Bot
 * switched executors mid-session, excludes fork-inherited historical copies, and deduplicates multi-block
 * `messageId` frames and `output=0` stream-start preludes.
 */
import { isBuiltinMonitorBotName, isBuiltinReporterBotName, sanitizePgText } from '@anywhereai/protocol'
import type { Config } from '../config.ts'
import type { Db } from '../db/pool.ts'
import { isValidTimezone } from '../chief/proactivity.ts'
import { localDayStart, localParts, nextDate, prevDate } from '../util/time.ts'
import { resolveTimezone } from './aggregator.ts'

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
  botId?: string | null | undefined
  executorKind?: string | null | undefined
  executorEngine?: string | null | undefined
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
  registeredBots: RegisteredBotCoverage[]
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
  if (typeof v === 'bigint') {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
  }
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
  /** Optional API message identifier when emitted by multi-block streaming runtimes (e.g. Claude). */
  messageId?: string | undefined
}

function pickFiniteNonNeg(raw: Record<string, unknown>, ...keys: string[]): number {
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(raw, k) && raw[k] !== undefined && raw[k] !== null) {
      return finiteNonNeg(raw[k])
    }
  }
  return 0
}

/**
 * Normalize one `session_events` `usage` payload into canonical `TokenTotals`.
 * Returns `null` for fork-inherited copies, context-only usage snapshots (`tokens` absent), or zero-token payloads.
 */
export function normalizeUsagePayload(
  payload: Record<string, unknown> | null | undefined,
  opts: { isDshRuntime?: boolean } = {},
): NormalizedUsageEvent | null {
  if (!payload || typeof payload !== 'object') return null
  const usage = payload['usage'] as Record<string, unknown> | undefined
  if (!usage || typeof usage !== 'object') return null
  if (usage['inheritedFromFork'] === true) return null
  const raw = usage['tokens'] as Record<string, unknown> | undefined
  if (!raw || typeof raw !== 'object') return null

  const rawInput = pickFiniteNonNeg(raw, 'input', 'inputTokens', 'input_tokens', 'prompt_tokens', 'promptTokens')
  const output = pickFiniteNonNeg(raw, 'output', 'outputTokens', 'output_tokens', 'completion_tokens', 'completionTokens')
  const hasLegacyCached = Object.prototype.hasOwnProperty.call(raw, 'cached')
  const cacheRead = pickFiniteNonNeg(
    raw,
    'cacheRead',
    'cached',
    'cacheReadTokens',
    'cachedReadTokens',
    'cachedInputTokens',
    'cache_read_input_tokens',
    'cached_input_tokens',
    'cached_read_tokens',
  )
  const cacheWrite = pickFiniteNonNeg(
    raw,
    'cacheWrite',
    'cacheWriteTokens',
    'cachedWriteTokens',
    'cache_creation_input_tokens',
    'cached_write_tokens',
  )
  const reasoning = pickFiniteNonNeg(
    raw,
    'reasoning',
    'reasoningTokens',
    'thoughtTokens',
    'reasoning_output_tokens',
    'thought_tokens',
  )
  const cacheSum = cacheRead + cacheWrite

  const ctxObj = usage['context'] as Record<string, unknown> | undefined
  const ctxTokens = ctxObj && typeof ctxObj === 'object' ? finiteNonNeg(ctxObj['tokens']) : 0

  let isDisjoint = false
  if (cacheSum > 0) {
    const ctxMatchesInclusiveClaude = ctxTokens > 0 && Math.abs(ctxTokens - rawInput) <= 2
    const ctxMatchesInputPlusOutput = ctxTokens > 0 && output > 0 && Math.abs(ctxTokens - (rawInput + output)) <= 2
    const ctxMatchesDisjointDsh = ctxTokens > 0 && ctxTokens > rawInput && Math.abs(ctxTokens - (rawInput + cacheSum)) <= 2

    if (rawInput < cacheSum || hasLegacyCached) {
      isDisjoint = true
    } else if (ctxMatchesInclusiveClaude) {
      // Exact Claude inclusive signature (`context.tokens === tokens.input`): never double-count cache
      // even if the session later switched back to a DSH runtime.
      isDisjoint = false
    } else if (ctxMatchesDisjointDsh && (opts.isDshRuntime === true || !ctxMatchesInputPlusOutput)) {
      // Exact DSH disjoint signature (`context.tokens === input + cacheRead + cacheWrite`), guarded against
      // the Codex coincidence where `context.tokens === input + output` and `output === cacheRead`.
      isDisjoint = true
    } else if (ctxMatchesInputPlusOutput && opts.isDshRuntime !== true) {
      isDisjoint = false
    } else {
      isDisjoint = opts.isDshRuntime === true
    }
  }

  const totalInput = isDisjoint ? rawInput + cacheSum : rawInput
  const uncachedInput = isDisjoint ? rawInput : Math.max(0, rawInput - cacheSum)
  const total = totalInput + output
  if (total <= 0) return null

  const rawMsgId = typeof usage['messageId'] === 'string' ? usage['messageId'].trim() : ''

  return {
    rawInput,
    ...(rawMsgId ? { messageId: rawMsgId } : {}),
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
  engineRuntime: string
  deviceId: string
  deviceName: string
}

interface BotMetaRow {
  id: string
  kind: string
  name: string
  status: string
  project_id: string | null
  template_id: string | null
  host_device_id: string | null
  host_agent_id: string | null
  primary_session_id: string | null
  executor_kind: string | null
  executor_engine: string | null
}

interface SwitchHistoryRow {
  bot_id: string
  session_id: string | null
  from_device_id: string | null
  from_agent_id: string | null
  from_executor_kind: string | null
  to_device_id: string | null
  to_agent_id: string | null
  to_executor_kind: string | null
  switched_at: number
}

interface ProjectMetaRow {
  id: string
  slug: string
  name: string
  status: string
  bot_agent_id: string | null
  bot_session_id: string | null
  bot_device_id: string | null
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
  botId: string | null
  executorKind: string | null
  executorEngine: string | null
  defaultIsDshRuntime: boolean
}

const KNOWN_WORK_AGENT_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  'codex-acp': 'Codex (ACP)',
  antigravity: 'Antigravity',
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

/** Bare execution adapter IDs that are NEVER DSH disjoint-input runtimes and NEVER logical Bot IDs on their own. */
const NON_DSH_EXECUTOR_AGENT_IDS = new Set<string>([
  'claude',
  'codex',
  'codex-acp',
  'antigravity',
  'opencode',
  'cursor',
  'gemini',
  'kimi',
  'qwen',
  'copilot',
  'goose',
  'cline',
])

const RESERVED_NON_ALIAS_IDS = new Set<string>([...NON_DSH_EXECUTOR_AGENT_IDS, 'dsh', 'chief'])

function defaultAgentName(agentId: string): string {
  return KNOWN_WORK_AGENT_NAMES[agentId.toLowerCase()] ?? agentId
}

function isNonDshExecutorId(id: string | null | undefined): boolean {
  if (!id) return false
  return NON_DSH_EXECUTOR_AGENT_IDS.has(id.trim().toLowerCase())
}

function isReservedAliasId(id: string | null | undefined): boolean {
  if (!id) return true
  return RESERVED_NON_ALIAS_IDS.has(id.trim().toLowerCase())
}

function inferExecutorEngine(
  bot: BotMetaRow | undefined,
  sess: { agentId: string; executorKind: string | null },
  decl: DeclaredAgent | undefined,
): string | null {
  if (bot?.executor_engine) return bot.executor_engine
  if (sess.executorKind === 'dsh-builtin' || bot?.executor_kind === 'dsh-builtin') return 'dsh'
  if (sess.executorKind === 'external-mcp' || bot?.executor_kind === 'external-mcp') return 'external'
  if (isNonDshExecutorId(sess.agentId)) return sess.agentId.toLowerCase()
  if (bot?.host_agent_id && isNonDshExecutorId(bot.host_agent_id)) return bot.host_agent_id.toLowerCase()
  if (decl?.engineRuntime) return decl.engineRuntime
  return null
}

function isPluginTemplateBot(bot: BotMetaRow | undefined, boundTemplateId: string | undefined): boolean {
  const tpl = (bot?.template_id ?? boundTemplateId ?? '').trim()
  if (!tpl) return false
  if (tpl.startsWith('anywhere.sources:') || tpl.startsWith('anywhere.reports:')) return false
  return true
}

function canonicalKeyForBot(bot: Pick<BotMetaRow, 'id' | 'kind'>): string {
  if (bot.kind === 'chief' || bot.id === 'chief') return 'system:chief'
  if (bot.kind === 'monitor' || bot.id === 'ag_monitor') return 'system:monitor'
  if (bot.kind === 'reporter' || bot.id === 'ag_reporter') return 'system:reporter'
  return `system:bot:${bot.id}`
}

function roleForBot(bot: BotMetaRow, boundTemplateId: string | undefined, hasProjectLink: boolean): TokenAgentRole {
  if (bot.kind === 'chief' || bot.id === 'chief') return 'chief'
  if (bot.kind === 'monitor' || bot.id === 'ag_monitor') return 'monitor'
  if (bot.kind === 'reporter' || bot.id === 'ag_reporter') return 'reporter'
  if (bot.kind === 'external') return 'external_bot'
  if (bot.kind === 'project' || (hasProjectLink && !isPluginTemplateBot(bot, boundTemplateId))) return 'project_bot'
  if (isPluginTemplateBot(bot, boundTemplateId)) return 'plugin_bot'
  return 'custom_bot'
}

interface ClassificationContext {
  byDeviceAgent: Map<string, DeclaredAgent>
  byAgentFallback: Map<string, DeclaredAgent>
  deviceNameById: Map<string, string>
  botsById: Map<string, BotMetaRow>
  botByPrimarySession: Map<string, BotMetaRow>
  dshBotByDeviceAgent: Map<string, BotMetaRow>
  dshBotByHostAgent: Map<string, BotMetaRow>
  projectById: Map<string, ProjectMetaRow>
  projectByBotId: Map<string, ProjectMetaRow>
  projectBySessionId: Map<string, ProjectMetaRow>
  pluginTemplateByBotId: Map<string, string>
  switchesBySession: Map<string, SwitchHistoryRow[]>
  switchesByBot: Map<string, SwitchHistoryRow[]>
  monitorSessionIds: Set<string>
  reporterSessionIds: Set<string>
  monitorAgentIdCfg: string
  reporterAgentIdCfg: string
}

interface SessionClassifyInput {
  sessionId: string
  botId: string | null
  agentId: string
  deviceId: string | null
  worker: boolean
  executorKind: string | null
  projectId: string | null
}

function classifySession(
  sess: SessionClassifyInput,
  ctx: ClassificationContext,
): SessionClassification {
  const decl = (sess.deviceId ? ctx.byDeviceAgent.get(`${sess.deviceId}\u0000${sess.agentId}`) : undefined)
    ?? ctx.byAgentFallback.get(sess.agentId)
  const rawAgentId = sess.agentId.trim()
  const explicitBotId = sess.botId?.trim() || null

  // Resolve authoritative Bot record:
  // 1) Explicit `sessions.bot_id` (canonical for all switched CLI/ACP/external/modern DSH Bot sessions)
  // 2) Bot primary session ownership (`bots.primary_session_id = sessions.id`)
  // 3) Project primary bot session ownership (`projects.bot_session_id = sessions.id`)
  // 4) Legacy `bot_id IS NULL` DSH sessions: device+agent DSH binding -> `bots.id` -> DSH `host_agent_id`
  //    (NEVER steal ordinary user sessions on bare executors like `claude`/`codex`/`antigravity`/`dsh`!)
  let bot: BotMetaRow | undefined
  if (explicitBotId) {
    bot = ctx.botsById.get(explicitBotId)
  }
  if (!bot) {
    bot = ctx.botByPrimarySession.get(sess.sessionId)
  }
  const projBySess = ctx.projectBySessionId.get(sess.sessionId)
  if (!bot && projBySess?.bot_agent_id) {
    bot = ctx.botsById.get(projBySess.bot_agent_id)
  }
  if (!bot && !explicitBotId && !isReservedAliasId(rawAgentId)) {
    bot = (sess.deviceId ? ctx.dshBotByDeviceAgent.get(`${sess.deviceId}\u0000${rawAgentId}`) : undefined)
      ?? ctx.botsById.get(rawAgentId)
      ?? ctx.dshBotByHostAgent.get(rawAgentId)
  }
  if (!bot && !explicitBotId && rawAgentId === 'chief') {
    bot = ctx.botsById.get('chief')
  }

  const resolvedDeviceId = sess.deviceId ?? bot?.host_device_id ?? null
  const deviceName = (resolvedDeviceId ? ctx.deviceNameById.get(resolvedDeviceId) : undefined) ?? decl?.deviceName ?? null
  const kind = decl?.kind ?? ''
  const declName = decl?.name ?? ''
  const effectiveBotId = bot?.id ?? explicitBotId ?? projBySess?.bot_agent_id ?? (!isReservedAliasId(rawAgentId) ? rawAgentId : (rawAgentId === 'chief' ? 'chief' : null))
  const boundTemplateId = effectiveBotId ? ctx.pluginTemplateByBotId.get(effectiveBotId) : undefined
  const effectiveExecutorKind = sess.executorKind ?? bot?.executor_kind ?? null
  const effectiveExecutorEngine = inferExecutorEngine(bot, sess, decl)

  // Determine default `isDshRuntime` strictly from actual execution runtime (NEVER blindly `true` for Bots!).
  const defaultIsDshRuntime = (() => {
    if (sess.executorKind) return sess.executorKind === 'dsh-builtin'
    if (isNonDshExecutorId(rawAgentId)) return false
    if (decl?.engineRuntime) return decl.engineRuntime === 'dsh'
    if (rawAgentId === 'dsh' || kind === 'device-bot') return true
    if (bot?.executor_kind) return bot.executor_kind === 'dsh-builtin'
    if (kind === 'super' || kind === 'server-bot' || rawAgentId === 'chief') return true
    return false
  })()

  // 1) Built-in Chief (Super Agent)
  const isChief = bot?.kind === 'chief'
    || explicitBotId === 'chief'
    || (!explicitBotId && (kind === 'super' || rawAgentId === 'chief'))
  if (isChief) {
    return {
      key: 'system:chief',
      category: 'system',
      role: 'chief',
      agentId: 'chief',
      agentName: bot?.name || declName || 'Anywhere',
      agentKind: 'super',
      deviceId: resolvedDeviceId,
      deviceName,
      botId: 'chief',
      executorKind: effectiveExecutorKind,
      executorEngine: effectiveExecutorEngine,
      defaultIsDshRuntime,
    }
  }

  // 2) Built-in Monitor Bot (信息源Bot)
  const isMonitor = bot?.kind === 'monitor'
    || explicitBotId === 'ag_monitor'
    || rawAgentId === 'ag_monitor'
    || (ctx.monitorAgentIdCfg !== 'auto' && (effectiveBotId === ctx.monitorAgentIdCfg || rawAgentId === ctx.monitorAgentIdCfg))
    || ctx.monitorSessionIds.has(sess.sessionId)
    || (!explicitBotId && kind === 'server-bot' && isBuiltinMonitorBotName(declName))
  if (isMonitor) {
    return {
      key: 'system:monitor',
      category: 'system',
      role: 'monitor',
      agentId: bot?.id || explicitBotId || rawAgentId || 'ag_monitor',
      agentName: bot?.name || '信息源Bot',
      agentKind: 'server-bot',
      deviceId: resolvedDeviceId,
      deviceName,
      botId: bot?.id || explicitBotId || 'ag_monitor',
      executorKind: effectiveExecutorKind,
      executorEngine: effectiveExecutorEngine,
      defaultIsDshRuntime,
    }
  }

  // 3) Built-in Reporter Bot (简报Bot)
  const isReporter = bot?.kind === 'reporter'
    || explicitBotId === 'ag_reporter'
    || rawAgentId === 'ag_reporter'
    || (ctx.reporterAgentIdCfg !== 'auto' && (effectiveBotId === ctx.reporterAgentIdCfg || rawAgentId === ctx.reporterAgentIdCfg))
    || ctx.reporterSessionIds.has(sess.sessionId)
    || (!explicitBotId && kind === 'server-bot' && isBuiltinReporterBotName(declName))
  if (isReporter) {
    return {
      key: 'system:reporter',
      category: 'system',
      role: 'reporter',
      agentId: bot?.id || explicitBotId || rawAgentId || 'ag_reporter',
      agentName: bot?.name || '简报Bot',
      agentKind: 'server-bot',
      deviceId: resolvedDeviceId,
      deviceName,
      botId: bot?.id || explicitBotId || 'ag_reporter',
      executorKind: effectiveExecutorKind,
      executorEngine: effectiveExecutorEngine,
      defaultIsDshRuntime,
    }
  }

  // 4) External Bot
  if (bot?.kind === 'external') {
    return {
      key: canonicalKeyForBot(bot),
      category: 'system',
      role: 'external_bot',
      agentId: bot.id,
      agentName: bot.name || bot.id,
      agentKind: 'external-bot',
      deviceId: resolvedDeviceId,
      deviceName,
      botId: bot.id,
      executorKind: effectiveExecutorKind ?? 'external-mcp',
      executorEngine: effectiveExecutorEngine ?? 'external',
      defaultIsDshRuntime: false,
    }
  }

  // 5) Plugin Template Bot (third-party / plugin-contributed Bot template, including project-bound plugin bots)
  if (bot && isPluginTemplateBot(bot, boundTemplateId)) {
    return {
      key: canonicalKeyForBot(bot),
      category: 'system',
      role: 'plugin_bot',
      agentId: bot.id,
      agentName: bot.name || declName || bot.id,
      agentKind: 'plugin-bot',
      deviceId: resolvedDeviceId,
      deviceName,
      botId: bot.id,
      executorKind: effectiveExecutorKind,
      executorEngine: effectiveExecutorEngine,
      defaultIsDshRuntime,
    }
  }

  // 6) Managed Project Bot (项目管家)
  const proj = (bot?.project_id ? ctx.projectById.get(bot.project_id) : undefined)
    ?? (effectiveBotId ? ctx.projectByBotId.get(effectiveBotId) : undefined)
    ?? projBySess
  if (bot?.kind === 'project' || proj) {
    const canonicalId = bot?.id ?? explicitBotId ?? proj?.bot_agent_id ?? rawAgentId
    return {
      key: canonicalId ? `system:bot:${canonicalId}` : `system:project:${proj!.id}`,
      category: 'system',
      role: 'project_bot',
      agentId: canonicalId,
      agentName: bot?.name || declName || (proj ? `${proj.name} 管家` : canonicalId),
      agentKind: 'server-bot',
      deviceId: resolvedDeviceId,
      deviceName,
      botId: canonicalId || null,
      executorKind: effectiveExecutorKind,
      executorEngine: effectiveExecutorEngine,
      defaultIsDshRuntime,
    }
  }

  // 7) Custom Server Bot or unspecified system worker (including deleted bots whose `sessions.bot_id` survived or legacy `server-bot`)
  if (bot || explicitBotId !== null || kind === 'server-bot' || sess.worker === true) {
    const canonicalId = bot?.id ?? explicitBotId ?? rawAgentId
    return {
      key: `system:bot:${canonicalId}`,
      category: 'system',
      role: 'custom_bot',
      agentId: canonicalId,
      agentName: bot?.name || declName || canonicalId,
      agentKind: 'server-bot',
      deviceId: resolvedDeviceId,
      deviceName,
      botId: bot?.id ?? explicitBotId ?? null,
      executorKind: effectiveExecutorKind,
      executorEngine: effectiveExecutorEngine,
      defaultIsDshRuntime,
    }
  }

  // 8) Work Agent (Claude Code, Codex, Antigravity, DSH device agent, ACP agents, etc.)
  const isDshWorkAgent = rawAgentId === 'dsh' || kind === 'device-bot' || decl?.engineRuntime === 'dsh'
  const workKey = sess.deviceId ? `work:${sess.deviceId}:${rawAgentId}` : `work:${rawAgentId}`
  return {
    key: workKey,
    category: 'work_agent',
    role: 'work_agent',
    agentId: rawAgentId,
    agentName: declName || defaultAgentName(rawAgentId),
    agentKind: kind || 'cli',
    deviceId: sess.deviceId,
    deviceName,
    botId: null,
    executorKind: effectiveExecutorKind,
    executorEngine: effectiveExecutorEngine ?? (isDshWorkAgent ? 'dsh' : rawAgentId.toLowerCase()),
    defaultIsDshRuntime: isDshWorkAgent,
  }
}

/**
 * Resolve whether an individual usage event at `eventReceivedAt` came from a DSH disjoint runtime,
 * consulting `bot_execution_switches` so sessions that switched executors mid-history are normalized accurately.
 */
function resolveEventIsDshRuntime(
  sess: SessionClassifyInput,
  cls: SessionClassification,
  eventReceivedAt: number,
  ctx: ClassificationContext,
): boolean {
  const switches = ctx.switchesBySession.get(sess.sessionId)
    ?? (cls.botId && ctx.botsById.get(cls.botId)?.primary_session_id === sess.sessionId
      ? ctx.switchesByBot.get(cls.botId)
      : undefined)
  if (switches && switches.length > 0) {
    let active: SwitchHistoryRow | undefined
    for (const sw of switches) {
      if (Number(sw.switched_at) <= eventReceivedAt) active = sw
      else break
    }
    if (active) {
      return active.to_executor_kind === 'dsh-builtin'
    }
    const first = switches[0]!
    if (first.from_executor_kind) {
      return first.from_executor_kind === 'dsh-builtin'
    }
  }
  return cls.defaultIsDshRuntime
}

export interface QueryDailyTokenUsageOptions {
  days?: number | undefined
  timezone?: string | undefined
  now?: number | undefined
}

interface UsageEventRow {
  session_id: string
  seq: number
  received_at: number
  source_stream: string | null
  usage: Record<string, unknown> | null
  agent_id: string
  device_id: string | null
  worker: boolean
  bot_id: string | null
  executor_kind: string | null
  project_id: string | null
  parent_session_id: string | null
  created_at: number | null
}

/**
 * Query daily token usage for the last `days` local calendar days (inclusive of today).
 * Always returns zero-filled daily buckets in ascending date order, split by `system`, `workAgents`, and combined `total`,
 * plus `registeredBots` coverage so every active Bot is accounted for even when idle or on an executor that omits token totals.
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

  // Load metadata, live + deleted session usage, Core LLM runs, and turn-coverage counts in parallel.
  const [
    devRes,
    botsRes,
    dshBindingsRes,
    switchesRes,
    projRes,
    projBotBindingsRes,
    usageRes,
    deletedUsageRes,
    extractRes,
    sysLlmRes,
    turnsRes,
    extJobsRes,
  ] = await Promise.all([
    db.query<{
      id: string
      name: string
      node_hello: { agents?: Array<{ id?: string; name?: string; kind?: string; engine?: { runtime?: string } }> } | null
    }>(`SELECT id, name, node_hello FROM devices`),
    db.query<BotMetaRow>(
      `SELECT id, kind, name, status, project_id, template_id, host_device_id, host_agent_id,
              primary_session_id, executor_kind, executor_engine
         FROM bots`,
    ).catch(() => ({ rows: [] as BotMetaRow[] })),
    db.query<{ bot_id: string; device_id: string; agent_id: string }>(
      `SELECT bot_id, device_id, agent_id FROM bot_dsh_bindings`,
    ).catch(() => ({ rows: [] as Array<{ bot_id: string; device_id: string; agent_id: string }> })),
    db.query<SwitchHistoryRow>(
      `SELECT bot_id, session_id, from_device_id, from_agent_id, from_executor_kind,
              to_device_id, to_agent_id, to_executor_kind, switched_at
         FROM bot_execution_switches
        ORDER BY switched_at ASC, id ASC`,
    ).catch(() => ({ rows: [] as SwitchHistoryRow[] })),
    db.query<ProjectMetaRow>(
      `SELECT id, slug, name, status, bot_agent_id, bot_session_id, bot_device_id FROM projects`,
    ).catch(() => ({ rows: [] as ProjectMetaRow[] })),
    db.query<{ project_id: string; bot_id: string; template_id: string }>(
      `SELECT project_id, bot_id, template_id FROM project_bot_bindings`,
    ).catch(() => ({ rows: [] as Array<{ project_id: string; bot_id: string; template_id: string }> })),
    db.query<UsageEventRow>(
      // Only the `usage` object is needed (not the whole payload): smaller rows, less JSON parsing.
      `SELECT se.session_id, se.seq, se.received_at, se.source_stream, se.payload->'usage' AS usage,
              s.agent_id, s.device_id, s.worker, s.bot_id, s.executor_kind, s.project_id,
              s.parent_session_id, s.created_at
         FROM session_events se
         JOIN sessions s ON s.id = se.session_id
        WHERE se.kind = 'usage'
          AND se.received_at >= $1
          AND se.received_at < $2
        ORDER BY se.session_id ASC, se.seq ASC`,
      [fromMs, toMs],
    ),
    db.query<{
      session_id: string
      seq: number
      received_at: number
      usage: Record<string, unknown> | null
      agent_id: string
      device_id: string | null
      worker: boolean
      bot_id: string | null
      executor_kind: string | null
      project_id: string | null
    }>(
      `SELECT session_id, seq, occurred_at AS received_at, usage_payload AS usage,
              agent_id, device_id, worker, bot_id, executor_kind, project_id
         FROM deleted_session_token_usage
        WHERE occurred_at >= $1
          AND occurred_at < $2
        ORDER BY session_id ASC, seq ASC`,
      [fromMs, toMs],
    ).catch(() => ({
      rows: [] as Array<{
        session_id: string
        seq: number
        received_at: number
        usage: Record<string, unknown> | null
        agent_id: string
        device_id: string | null
        worker: boolean
        bot_id: string | null
        executor_kind: string | null
        project_id: string | null
      }>,
    })),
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
    db.query<{
      session_id: string
      bot_id: string | null
      agent_id: string
      device_id: string | null
      worker: boolean
      executor_kind: string | null
      project_id: string | null
      turns: number
    }>(
      // Only candidate system/Bot sessions contribute to `registeredBots.turnsInPeriod`; excluding ordinary user
      // CLI/ACP work-agent sessions lets Postgres drive straight into the partial `session_events_root_turn_ended`
      // `(session_id, seq)` index without scanning 90 days of ordinary coding sessions.
      `SELECT se.session_id, s.bot_id, s.agent_id, s.device_id, s.worker, s.executor_kind, s.project_id,
              COUNT(*)::int AS turns
         FROM sessions s
         JOIN session_events se ON se.session_id = s.id
        WHERE se.kind = 'turn_ended'
          AND se.agent_path = '[]'::jsonb
          AND se.received_at >= $1
          AND se.received_at < $2
          AND (
            s.bot_id IS NOT NULL
            OR s.worker = true
            OR NOT (LOWER(s.agent_id) = ANY($3::text[]))
            OR EXISTS (SELECT 1 FROM bots b WHERE b.primary_session_id = s.id)
            OR EXISTS (SELECT 1 FROM projects p WHERE p.bot_session_id = s.id)
          )
        GROUP BY se.session_id, s.bot_id, s.agent_id, s.device_id, s.worker, s.executor_kind, s.project_id`,
      [fromMs, toMs, [...NON_DSH_EXECUTOR_AGENT_IDS]],
    ).catch(() => ({
      rows: [] as Array<{
        session_id: string
        bot_id: string | null
        agent_id: string
        device_id: string | null
        worker: boolean
        executor_kind: string | null
        project_id: string | null
        turns: number
      }>,
    })),
    db.query<{ bot_id: string; jobs: number }>(
      `SELECT bot_id, COUNT(*)::int AS jobs
         FROM bot_external_jobs
        WHERE status = 'completed'
          AND session_id IS NULL
          AND finished_at >= $1
          AND finished_at < $2
        GROUP BY bot_id`,
      [fromMs, toMs],
    ).catch(() => ({ rows: [] as Array<{ bot_id: string; jobs: number }> })),
  ])

  // Merge live session_events and archived deleted_session_token_usage rows (deduping by session_id + seq).
  const combinedUsageRows: UsageEventRow[] = []
  const seenSessionSeq = new Set<string>()
  for (const r of usageRes.rows) {
    const k = `${r.session_id}\u0000${String(r.seq)}`
    seenSessionSeq.add(k)
    combinedUsageRows.push(r)
  }
  for (const d of deletedUsageRes.rows) {
    const k = `${d.session_id}\u0000${String(d.seq)}`
    if (seenSessionSeq.has(k)) continue
    seenSessionSeq.add(k)
    combinedUsageRows.push({
      session_id: d.session_id,
      seq: d.seq,
      received_at: d.received_at,
      source_stream: 'archived',
      usage: d.usage,
      agent_id: d.agent_id,
      device_id: d.device_id,
      worker: d.worker === true,
      bot_id: d.bot_id,
      executor_kind: d.executor_kind,
      project_id: d.project_id,
      parent_session_id: null,
      created_at: null,
    })
  }
  combinedUsageRows.sort((a, b) => a.session_id.localeCompare(b.session_id) || Number(a.seq) - Number(b.seq))

  // Check worker / monitor / reporter session ownership for sessions observed in the window
  const observedSessionIds = [...new Set([
    ...combinedUsageRows.map((r) => r.session_id),
    ...turnsRes.rows.map((r) => r.session_id),
  ])]
  const monitorSessionIds = new Set<string>()
  const reporterSessionIds = new Set<string>()
  if (observedSessionIds.length > 0) {
    const [monWinRes, repWinRes] = await Promise.all([
      db.query<{ session_id: string }>(
        `SELECT DISTINCT session_id FROM source_windows WHERE session_id = ANY($1::text[])`,
        [observedSessionIds],
      ).catch(() => ({ rows: [] as Array<{ session_id: string }> })),
      db.query<{ session_id: string }>(
        `SELECT DISTINCT session_id FROM report_worker_sessions WHERE session_id = ANY($1::text[])
         UNION
         SELECT DISTINCT worker_session_id AS session_id FROM periodic_report_runs WHERE worker_session_id = ANY($1::text[])`,
        [observedSessionIds],
      ).catch(() => ({ rows: [] as Array<{ session_id: string }> })),
    ])
    for (const r of monWinRes.rows) if (r.session_id) monitorSessionIds.add(r.session_id)
    for (const r of repWinRes.rows) if (r.session_id) reporterSessionIds.add(r.session_id)
  }

  // Build metadata lookup maps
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
        engineRuntime: typeof a.engine?.runtime === 'string' ? a.engine.runtime.trim().toLowerCase() : '',
        deviceId: d.id,
        deviceName: d.name,
      }
      byDeviceAgent.set(`${d.id}\u0000${id}`, decl)
      if (!byAgentFallback.has(id) || decl.kind === 'super' || decl.kind === 'server-bot') {
        byAgentFallback.set(id, decl)
      }
    }
  }

  const botsById = new Map<string, BotMetaRow>()
  const botByPrimarySession = new Map<string, BotMetaRow>()
  const dshBotByDeviceAgent = new Map<string, BotMetaRow>()
  const dshBotByHostAgent = new Map<string, BotMetaRow>()
  for (const b of botsRes.rows) {
    botsById.set(b.id, b)
    if (b.primary_session_id) botByPrimarySession.set(b.primary_session_id, b)
    if (b.executor_kind === 'dsh-builtin' && b.host_agent_id && !isReservedAliasId(b.host_agent_id)) {
      if (b.host_device_id) dshBotByDeviceAgent.set(`${b.host_device_id}\u0000${b.host_agent_id}`, b)
      if (!dshBotByHostAgent.has(b.host_agent_id) || b.status !== 'deleted') {
        dshBotByHostAgent.set(b.host_agent_id, b)
      }
    }
  }
  for (const bind of dshBindingsRes.rows) {
    const bot = botsById.get(bind.bot_id)
    if (bot && bind.device_id && bind.agent_id && !isReservedAliasId(bind.agent_id)) {
      dshBotByDeviceAgent.set(`${bind.device_id}\u0000${bind.agent_id}`, bot)
    }
  }

  const switchesBySession = new Map<string, SwitchHistoryRow[]>()
  const switchesByBot = new Map<string, SwitchHistoryRow[]>()
  for (const sw of switchesRes.rows) {
    if (sw.session_id) {
      const list = switchesBySession.get(sw.session_id) ?? []
      list.push(sw)
      switchesBySession.set(sw.session_id, list)
    }
    const botList = switchesByBot.get(sw.bot_id) ?? []
    botList.push(sw)
    switchesByBot.set(sw.bot_id, botList)
    const bot = botsById.get(sw.bot_id)
    if (bot) {
      if (sw.from_executor_kind === 'dsh-builtin' && sw.from_device_id && sw.from_agent_id && !isReservedAliasId(sw.from_agent_id)) {
        const k = `${sw.from_device_id}\u0000${sw.from_agent_id}`
        if (!dshBotByDeviceAgent.has(k)) dshBotByDeviceAgent.set(k, bot)
      }
      if (sw.to_executor_kind === 'dsh-builtin' && sw.to_device_id && sw.to_agent_id && !isReservedAliasId(sw.to_agent_id)) {
        const k = `${sw.to_device_id}\u0000${sw.to_agent_id}`
        if (!dshBotByDeviceAgent.has(k)) dshBotByDeviceAgent.set(k, bot)
      }
    }
  }

  const projectById = new Map<string, ProjectMetaRow>()
  const projectByBotId = new Map<string, ProjectMetaRow>()
  const projectBySessionId = new Map<string, ProjectMetaRow>()
  for (const p of projRes.rows) {
    projectById.set(p.id, p)
    if (p.bot_agent_id) projectByBotId.set(p.bot_agent_id, p)
    if (p.bot_session_id) projectBySessionId.set(p.bot_session_id, p)
  }

  const pluginTemplateByBotId = new Map<string, string>()
  for (const pb of projBotBindingsRes.rows) {
    if (pb.bot_id && pb.template_id) pluginTemplateByBotId.set(pb.bot_id, pb.template_id)
  }

  const classCtx: ClassificationContext = {
    byDeviceAgent,
    byAgentFallback,
    deviceNameById,
    botsById,
    botByPrimarySession,
    dshBotByDeviceAgent,
    dshBotByHostAgent,
    projectById,
    projectByBotId,
    projectBySessionId,
    pluginTemplateByBotId,
    switchesBySession,
    switchesByBot,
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

  // 1) Process session usage events per session:
  //    - skip fork-inherited usage copies (tagged `inheritedFromFork: true` OR legacy parent_session_id copies)
  //    - coalesce repeated `messageId` events within a session (taking max tokens)
  //    - suppress historical Claude stream-json `message_start` preludes (`output = 0`) even across interleaved context-only events
  const classCache = new Map<string, SessionClassification>()
  const contextOnlyByBotKey = new Map<string, number>()

  interface PreparedUsageItem {
    sessionId: string
    receivedAt: number
    cls: SessionClassification
    isDsh: boolean
    norm: NormalizedUsageEvent
  }

  const getSessionClass = (s: SessionClassifyInput): SessionClassification => {
    let cls = classCache.get(s.sessionId)
    if (!cls) {
      cls = classifySession(s, classCtx)
      classCache.set(s.sessionId, cls)
    }
    return cls
  }

  const prepared: PreparedUsageItem[] = []
  const msgIndexByKey = new Map<string, number>()
  for (const r of combinedUsageRows) {
    const sessInput: SessionClassifyInput = {
      sessionId: r.session_id,
      botId: r.bot_id,
      agentId: r.agent_id,
      deviceId: r.device_id,
      worker: r.worker === true,
      executorKind: r.executor_kind,
      projectId: r.project_id,
    }
    const cls = getSessionClass(sessInput)
    const receivedAt = Number(r.received_at)

    // Guard against double-counting parent usage events copied into forked child sessions.
    const isLegacyForkCopy = r.parent_session_id !== null
      && r.source_stream === null
      && r.created_at !== null
      && receivedAt <= Number(r.created_at)
    if (isLegacyForkCopy || r.usage?.['inheritedFromFork'] === true) {
      continue
    }

    const isDsh = resolveEventIsDshRuntime(sessInput, cls, receivedAt, classCtx)
    const norm = normalizeUsagePayload(r.usage === null ? null : { usage: r.usage }, { isDshRuntime: isDsh })
    if (!norm) {
      if (cls.category === 'system' && r.usage && typeof r.usage === 'object' && r.usage['context']) {
        contextOnlyByBotKey.set(cls.key, (contextOnlyByBotKey.get(cls.key) ?? 0) + 1)
      }
      continue
    }

    // Coalesce multi-block events sharing `(session_id, messageId)` (defense-in-depth for Claude multi-block frames).
    if (norm.messageId) {
      const msgKey = `${r.session_id}\u0000${norm.messageId}`
      const prevIdx = msgIndexByKey.get(msgKey)
      if (prevIdx !== undefined) {
        const prev = prepared[prevIdx]!
        if (norm.tokens.output >= prev.norm.tokens.output && norm.tokens.total >= prev.norm.tokens.total) {
          prepared[prevIdx] = { sessionId: r.session_id, receivedAt, cls, isDsh, norm }
        }
        continue
      }
      msgIndexByKey.set(msgKey, prepared.length)
    }
    prepared.push({ sessionId: r.session_id, receivedAt, cls, isDsh, norm })
  }

  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i]!
    const { cls, norm, isDsh } = item

    // Suppress historical Claude stream-json `message_start` preludes (`output=0`) followed by the matching
    // finalized `assistant` usage event (same input/cache, `output>0`) in the same session.
    if (!isDsh && norm.tokens.output === 0 && norm.tokens.input > 0 && i + 1 < prepared.length) {
      const next = prepared[i + 1]!
      if (
        next.sessionId === item.sessionId
        && Math.abs(next.receivedAt - item.receivedAt) <= 120_000
        && next.norm.tokens.output > 0
        && next.norm.tokens.input === norm.tokens.input
        && next.norm.tokens.cacheRead === norm.tokens.cacheRead
        && next.norm.tokens.cacheWrite === norm.tokens.cacheWrite
      ) {
        continue
      }
    }

    const date = dateOf(item.receivedAt)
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
        ...(cls.botId !== null ? { botId: cls.botId } : {}),
        ...(cls.executorKind !== null ? { executorKind: cls.executorKind } : {}),
        ...(cls.executorEngine !== null ? { executorEngine: cls.executorEngine } : {}),
      },
      norm.tokens,
    )
  }

  // 2) Process Core-side Monitor LLM runs (`extraction_runs`) -> system / monitor
  const monitorBot = botsById.get('ag_monitor') ?? [...botsById.values()].find((b) => b.kind === 'monitor' && b.status !== 'deleted')
  for (const er of extractRes.rows) {
    const tin = finiteNonNeg(er.tokens_in)
    const tout = finiteNonNeg(er.tokens_out)
    if (tin + tout <= 0) continue
    const date = dateOf(Number(er.started_at))
    addEntry(
      date,
      {
        key: 'system:monitor',
        category: 'system',
        role: 'monitor',
        agentId: monitorBot?.id ?? 'ag_monitor',
        agentName: monitorBot?.name || '信息源Bot',
        agentKind: 'server-bot',
        deviceId: null,
        deviceName: null,
        botId: monitorBot?.id ?? 'ag_monitor',
        executorKind: monitorBot?.executor_kind ?? 'server-llm',
        executorEngine: monitorBot?.executor_engine ?? null,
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
    const date = dateOf(Number(su.occurred_at))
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
        botId: null,
        executorKind: 'system-llm',
        executorEngine: null,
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

  // 4) Build `registeredBots` coverage so every active/disabled Bot is transparently accounted for.
  const turnsByBotKey = new Map<string, number>()
  for (const tr of turnsRes.rows) {
    const cls = getSessionClass({
      sessionId: tr.session_id,
      botId: tr.bot_id,
      agentId: tr.agent_id,
      deviceId: tr.device_id,
      worker: tr.worker === true,
      executorKind: tr.executor_kind,
      projectId: tr.project_id,
    })
    if (cls.category === 'system') {
      turnsByBotKey.set(cls.key, (turnsByBotKey.get(cls.key) ?? 0) + finiteNonNeg(tr.turns))
    }
  }
  for (const ej of extJobsRes.rows) {
    const bot = botsById.get(ej.bot_id)
    const key = bot ? canonicalKeyForBot(bot) : `system:bot:${ej.bot_id}`
    turnsByBotKey.set(key, (turnsByBotKey.get(key) ?? 0) + finiteNonNeg(ej.jobs))
  }

  const coverageMap = new Map<string, RegisteredBotCoverage>()
  for (const b of botsRes.rows) {
    if (b.status === 'deleted') continue
    const key = canonicalKeyForBot(b)
    const boundTpl = pluginTemplateByBotId.get(b.id)
    const hasProj = Boolean((b.project_id && projectById.has(b.project_id)) || projectByBotId.has(b.id))
    const role = roleForBot(b, boundTpl, hasProj)
    const tokensInPeriod = periodAgents.get(key)?.tokens.total ?? 0
    const turnsInPeriod = turnsByBotKey.get(key) ?? 0
    const contextOnlyEventsInPeriod = contextOnlyByBotKey.get(key) ?? 0
    const usageStatus: RegisteredBotCoverage['usageStatus'] = tokensInPeriod > 0
      ? 'reported'
      : (turnsInPeriod > 0 || contextOnlyEventsInPeriod > 0 ? 'executor_unreported' : 'no_activity')
    coverageMap.set(key, {
      key,
      botId: b.id,
      role,
      agentName: b.name || b.id,
      status: b.status === 'disabled' ? 'disabled' : 'active',
      executorKind: b.executor_kind ?? null,
      executorEngine: b.executor_engine ?? (b.executor_kind === 'dsh-builtin' ? 'dsh' : b.executor_kind === 'external-mcp' ? 'external' : (b.host_agent_id && isNonDshExecutorId(b.host_agent_id) ? b.host_agent_id.toLowerCase() : null)),
      deviceId: b.host_device_id ?? null,
      deviceName: b.host_device_id ? (deviceNameById.get(b.host_device_id) ?? null) : null,
      turnsInPeriod,
      contextOnlyEventsInPeriod,
      tokensInPeriod,
      usageStatus,
    })
  }
  // Include legacy active project bots that only exist on `projects.bot_agent_id` (not yet mirrored into `bots`).
  for (const p of projRes.rows) {
    if (p.status === 'archived' || !p.bot_agent_id) continue
    const key = `system:bot:${p.bot_agent_id}`
    if (coverageMap.has(key)) continue
    const tokensInPeriod = periodAgents.get(key)?.tokens.total ?? 0
    const turnsInPeriod = turnsByBotKey.get(key) ?? 0
    const contextOnlyEventsInPeriod = contextOnlyByBotKey.get(key) ?? 0
    const usageStatus: RegisteredBotCoverage['usageStatus'] = tokensInPeriod > 0
      ? 'reported'
      : (turnsInPeriod > 0 || contextOnlyEventsInPeriod > 0 ? 'executor_unreported' : 'no_activity')
    coverageMap.set(key, {
      key,
      botId: p.bot_agent_id,
      role: 'project_bot',
      agentName: `${p.name} 管家`,
      status: 'active',
      executorKind: 'dsh-builtin',
      executorEngine: 'dsh',
      deviceId: p.bot_device_id ?? null,
      deviceName: p.bot_device_id ? (deviceNameById.get(p.bot_device_id) ?? null) : null,
      turnsInPeriod,
      contextOnlyEventsInPeriod,
      tokensInPeriod,
      usageStatus,
    })
  }

  const ROLE_ORDER: Record<TokenAgentRole, number> = {
    chief: 0,
    monitor: 1,
    reporter: 2,
    project_bot: 3,
    plugin_bot: 4,
    custom_bot: 5,
    external_bot: 6,
    digest: 7,
    work_agent: 8,
  }
  const registeredBots = [...coverageMap.values()].sort(
    (a, b) =>
      (b.tokensInPeriod > 0 ? 1 : 0) - (a.tokensInPeriod > 0 ? 1 : 0)
      || (b.turnsInPeriod > 0 ? 1 : 0) - (a.turnsInPeriod > 0 ? 1 : 0)
      || (ROLE_ORDER[a.role] ?? 9) - (ROLE_ORDER[b.role] ?? 9)
      || b.tokensInPeriod - a.tokensInPeriod
      || a.agentName.localeCompare(b.agentName),
  )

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
    registeredBots,
  }
}
