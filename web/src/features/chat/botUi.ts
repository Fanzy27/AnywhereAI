/**
 * Bot rules shared by the chat page and scripts/live-api.mjs (pure: no React, no fetch).
 *
 * A Bot is the built-in super agent (`super`) or a user-created server Bot (`server-bot`). Both keep exactly ONE
 * permanent conversation: the hub returns the same session for every open and refuses to archive it. CLI agents
 * (`cli` / `device-bot` / `external`) keep the normal multi-session behaviour. Contract: bot-feature §2/§4/§6.
 */
import type { Agent, ProjectView, Session } from '../../data/types'
import { uiAgentId, wireAgentId } from '../../lib/api/mappers'

const BOT_KINDS: ReadonlySet<string> = new Set(['super', 'server-bot'])

type ValidBotTier = NonNullable<Agent['botTier']>
type ValidUiVisibility = NonNullable<Agent['uiVisibility']>

function normalizeBotTier(raw: unknown): ValidBotTier | undefined {
  return raw === 'chief' || raw === 'project_keeper' || raw === 'plugin_worker' || raw === 'custom_specialist'
    ? raw
    : undefined
}

function normalizeUiVisibility(raw: unknown): ValidUiVisibility | undefined {
  return raw === 'sidebar' || raw === 'project_drawer' || raw === 'worker_drawer'
    ? raw
    : undefined
}

function normalizeTemplateId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw.trim()
  return clean !== '' ? clean : undefined
}

/**
 * `true` for the built-in monitor bot (`信息源Bot`, legacy `监控员`), whether matched by `/api/v1/monitor`'s raw `agentId`
 * (against both UI-prefixed `dev:bot` and raw `bot` ids) or by its reserved `server-bot` name before `/monitor` resolves.
 */
const MONITOR_BOT_NAMES = new Set(['信息源bot', '监控员'])
const REPORTER_BOT_NAMES = new Set(['简报bot', '报告员'])

export function isMonitorAgent(
  agent: Pick<Agent, 'id' | 'deviceId' | 'kind' | 'name'> & Partial<Pick<Agent, 'botTier' | 'templateId'>>,
  monitorAgentId?: string | null,
): boolean {
  const tpl = normalizeTemplateId(agent.templateId)
  if (tpl === 'anywhere.sources:monitor') return true
  if (tpl !== undefined) return false
  const tier = normalizeBotTier(agent.botTier)
  if (tier !== undefined && tier !== 'plugin_worker') return false
  if (monitorAgentId) {
    const raw = agent.deviceId ? wireAgentId(agent.deviceId, agent.id) : agent.id
    if (agent.id === monitorAgentId || raw === monitorAgentId) return true
  }
  const raw = agent.deviceId ? wireAgentId(agent.deviceId, agent.id) : agent.id
  if (agent.id === 'ag_monitor' || raw === 'ag_monitor') return true
  return agent.kind === 'server-bot' && MONITOR_BOT_NAMES.has((agent.name ?? '').trim().toLowerCase())
}

/** `true` for the built-in periodic report worker bot (`简报Bot`, legacy `报告员`), never shown as a main-chat agent or deletable. */
export function isReporterAgent(
  agent: Pick<Agent, 'id' | 'deviceId' | 'kind' | 'name'> & Partial<Pick<Agent, 'botTier' | 'templateId'>>,
): boolean {
  const tpl = normalizeTemplateId(agent.templateId)
  if (tpl === 'anywhere.reports:reporter') return true
  if (tpl !== undefined) return false
  const tier = normalizeBotTier(agent.botTier)
  if (tier !== undefined && tier !== 'plugin_worker') return false
  const raw = agent.deviceId ? wireAgentId(agent.deviceId, agent.id) : agent.id
  if (agent.id === 'ag_reporter' || raw === 'ag_reporter') return true
  return agent.kind === 'server-bot' && REPORTER_BOT_NAMES.has((agent.name ?? '').trim().toLowerCase())
}

/** `true` for any built-in background worker bot (`信息源Bot` / `简报Bot`) excluded from main chat & deletion. */
export function isBuiltinWorkerBot(
  agent: Pick<Agent, 'id' | 'deviceId' | 'kind' | 'name'> & Partial<Pick<Agent, 'botTier' | 'templateId'>>,
  monitorAgentId?: string | null,
): boolean {
  return isMonitorAgent(agent, monitorAgentId) || isReporterAgent(agent)
}

/** `true` when an agent is a plugin template worker (`botTier === 'plugin_worker'` or explicit `templateId`). */
export function isPluginWorkerAgent(
  agent: Partial<Pick<Agent, 'botTier' | 'templateId'>>,
): boolean {
  return normalizeBotTier(agent.botTier) === 'plugin_worker' || normalizeTemplateId(agent.templateId) !== undefined
}

/** `true` when an agent belongs in the background Worker Drawer rather than the main sidebar or Project Drawer. */
export function isWorkerDrawerAgent(
  agent: Pick<Agent, 'id' | 'deviceId' | 'kind' | 'name'> & Partial<Pick<Agent, 'botTier' | 'uiVisibility' | 'templateId'>>,
  monitorAgentId?: string | null,
): boolean {
  const vis = normalizeUiVisibility(agent.uiVisibility)
  if (vis === 'worker_drawer') return true
  if (vis === 'sidebar' || vis === 'project_drawer') return false
  const tier = normalizeBotTier(agent.botTier)
  if (tier === 'plugin_worker') return true
  if (tier === 'chief' || tier === 'project_keeper' || tier === 'custom_specialist') return false
  if (normalizeTemplateId(agent.templateId) !== undefined) return true
  return isBuiltinWorkerBot(agent, monitorAgentId)
}

export function isProjectBotRole(role?: string | null): boolean {
  const clean = typeof role === 'string' ? role.trim().toLowerCase() : ''
  return clean === 'project-bot' || clean === '项目管家'
}

/** Collect both raw wire IDs and UI-prefixed IDs of all non-archived Project Bots. */
export function collectProjectBotIds(
  projects: readonly (Pick<ProjectView, 'status' | 'botAgentId' | 'botDeviceId'> & Partial<Pick<ProjectView, 'deviceId'>>)[],
): Set<string> {
  const ids = new Set<string>()
  for (const p of projects) {
    if (p.status === 'archived' || !p.botAgentId) continue
    ids.add(p.botAgentId)
    const devId = p.botDeviceId ?? p.deviceId
    if (devId) ids.add(uiAgentId(devId, p.botAgentId))
  }
  return ids
}

export function isProjectBotAgent(
  agent: Pick<Agent, 'id' | 'deviceId' | 'kind' | 'role' | 'projectId'> & Partial<Pick<Agent, 'botTier' | 'templateId'>>,
  projectBotIds?: ReadonlySet<string>,
): boolean {
  // Authoritative BotTier classification: only `project_keeper` is a Managed Project Keeper;
  // `plugin_worker` (even when `per_project` with `projectId`), `chief`, and `custom_specialist` never are.
  const tier = normalizeBotTier(agent.botTier)
  if (tier === 'project_keeper') return true
  if (
    tier === 'plugin_worker'
    || tier === 'chief'
    || tier === 'custom_specialist'
    || normalizeTemplateId(agent.templateId) !== undefined
  ) {
    return false
  }
  if (agent.projectId && agent.projectId.length > 0) return true
  if (isProjectBotRole(agent.role)) return true
  if (!projectBotIds || projectBotIds.size === 0) return false
  const raw = agent.deviceId ? wireAgentId(agent.deviceId, agent.id) : agent.id
  return projectBotIds.has(agent.id) || projectBotIds.has(raw)
}

export function isHiddenSidebarAgent(
  agent: Pick<Agent, 'id' | 'deviceId' | 'kind' | 'name' | 'role' | 'projectId'> & Partial<Pick<Agent, 'botTier' | 'uiVisibility' | 'templateId'>>,
  monitorAgentId?: string | null,
  projectBotIds?: ReadonlySet<string>,
): boolean {
  // Explicit `uiVisibility` takes precedence (non-headless plugin workers explicitly placed in `sidebar` stay visible!).
  const vis = normalizeUiVisibility(agent.uiVisibility)
  if (vis === 'sidebar') return false
  if (vis === 'worker_drawer' || vis === 'project_drawer') return true
  // Next authoritative `botTier` (avoiding name/role heuristics whenever the server supplied `botTier`).
  const tier = normalizeBotTier(agent.botTier)
  if (tier === 'plugin_worker' || tier === 'project_keeper') return true
  if (tier === 'chief' || tier === 'custom_specialist') return false
  if (normalizeTemplateId(agent.templateId) !== undefined) return true
  return isBuiltinWorkerBot(agent, monitorAgentId) || isProjectBotAgent(agent, projectBotIds)
}

/** `true` when an agent is an execution CLI/device agent belonging to `deviceId` (excludes all Bots & Project Bots). */
export function isDeviceExecutionAgent(
  agent: Pick<Agent, 'id' | 'deviceId' | 'kind' | 'role' | 'projectId'> & Partial<Pick<Agent, 'botTier' | 'templateId' | 'uiVisibility'>>,
  deviceId: string,
  projectBotIds?: ReadonlySet<string>,
): boolean {
  if (!deviceId || normalizeBotTier(agent.botTier) !== undefined || isBotKind(agent.kind) || isProjectBotAgent(agent, projectBotIds)) return false
  return agent.deviceId === deviceId || agent.id.startsWith(deviceId + ':')
}

/** `true` for the kinds that are Bots. `kind` is an open string in the protocol, so anything unknown is never a Bot. */
export function isBotKind(kind: string | null | undefined): boolean {
  return typeof kind === 'string' && BOT_KINDS.has(kind)
}

/** Bot check for a mapped UI agent; an absent agent (a session whose agent is gone) is not a Bot. */
export const isBot = (
  agent: (Pick<Agent, 'kind'> & Partial<Pick<Agent, 'botTier'>>) | null | undefined,
): boolean => isBotKind(agent?.kind) || normalizeBotTier(agent?.botTier) !== undefined

/** Ids of the Bot agents in a list, so a session list can drop their single conversations in one pass. */
export function botAgentIds(agents: readonly (Pick<Agent, 'id' | 'kind'> & Partial<Pick<Agent, 'botTier'>>)[]): Set<string> {
  const ids = new Set<string>()
  for (const agent of agents) if (isBot(agent)) ids.add(agent.id)
  return ids
}

/**
 * Sessions shown under 「全部会话」/「项目」: Bot conversations are excluded by design — they stay reachable only through
 * the Bot's agent row or Project Keeper row (one Bot = one conversation). Sessions whose agent is unknown are kept:
 * a missing agent row is no evidence of a Bot. Returns a shallow copy in every case, so callers may sort the result.
 */
export function chatListSessions<T extends Pick<Session, 'agentId'> & Partial<Pick<Session, 'botId'>>>(
  sessions: readonly T[],
  agents: readonly Pick<Agent, 'id' | 'kind'>[],
  extraExcludedAgentIds?: ReadonlySet<string>,
): T[] {
  const bots = botAgentIds(agents)
  if (extraExcludedAgentIds) {
    for (const id of extraExcludedAgentIds) bots.add(id)
  }
  return sessions.filter((session) => !session.botId && !bots.has(session.agentId))
}

/**
 * Find an agent's most recent non-archived conversation in the local session list so clicking Anywhere / any Bot
 * navigates in 0ms (same fast path as Project Keepers) instead of blocking on `POST /api/v1/sessions`.
 * Prefers server-authoritative `primarySessionId` and `session.botId` (survives executor/device rebinding)
 * before falling back to `agentId`.
 */
export function findLatestAgentSession<T extends Pick<Session, 'id' | 'agentId' | 'state' | 'lastAt'> & Partial<Pick<Session, 'botId'>>>(
  agent: Pick<Agent, 'id' | 'kind' | 'deviceId'> & Partial<Pick<Agent, 'botId' | 'primarySessionId' | 'botTier'>>,
  sessions: readonly T[],
): T | undefined {
  if (agent.primarySessionId) {
    const primary = sessions.find((s) => s.id === agent.primarySessionId && s.state !== 'archived')
    if (primary) return primary
  }
  const botWireId = isBot(agent)
    ? (agent.botId ?? (agent.deviceId ? wireAgentId(agent.deviceId, agent.id) : agent.id))
    : null
  const isSuper = agent.botTier === 'chief' || agent.kind === 'super'
  let best: T | undefined
  for (const s of sessions) {
    if (s.state === 'archived') continue
    const matched =
      (botWireId !== null && s.botId === botWireId)
      || (isSuper && s.botId === 'chief')
      || (!s.botId && s.agentId === agent.id)
      || (isBot(agent) && s.agentId === agent.id)
      || (botWireId !== null && !s.agentId.includes(':') && s.agentId === botWireId)
      || (isSuper && (s.agentId === 'chief' || s.agentId === 'ag_chief' || s.agentId.endsWith(':chief')))
    if (!matched) continue
    if (!best || s.lastAt.localeCompare(best.lastAt) > 0) best = s
  }
  return best
}

/**
 * Resolve the owning UI `Agent` for a session.
 * When a Bot has switched to a local CLI executor (`claude` / `codex`), `session.agentId` points at the
 * underlying host CLI while `session.botId` preserves Bot ownership — match by `botId`/`primarySessionId` first.
 */
export function resolveSessionAgent<A extends Pick<Agent, 'id' | 'kind' | 'deviceId'> & Partial<Pick<Agent, 'botId' | 'primarySessionId' | 'botTier'>>>(
  session: (Pick<Session, 'id' | 'agentId'> & Partial<Pick<Session, 'botId'>>) | null | undefined,
  agents: readonly A[],
): A | undefined {
  if (!session) return undefined
  if (session.botId) {
    const byBot = agents.find((a) => {
      if (a.primarySessionId && a.primarySessionId === session.id) return true
      if (a.botId && a.botId === session.botId) return true
      if (session.botId === 'chief' && (a.botTier === 'chief' || a.kind === 'super')) return true
      if (isBot(a)) {
        const raw = a.deviceId ? wireAgentId(a.deviceId, a.id) : a.id
        if (raw === session.botId) return true
      }
      return false
    })
    if (byBot) return byBot
  }
  const byPrimary = agents.find((a) => a.primarySessionId && a.primarySessionId === session.id)
  if (byPrimary) return byPrimary
  return agents.find((a) => a.id === session.agentId)
}

/**
 * Pick session IDs to warm in `sessionStore` on Chat list mount:
 * always prioritizes Anywhere (`chiefSessionId`) first — since it is always pinned first on the mobile rail
 * and desktop sidebar — followed by the `limit` most recently active non-archived sessions (deduped).
 */
export function selectWarmSessionIds(opts: {
  sessions: readonly Pick<Session, 'id' | 'state' | 'lastAt'>[]
  chiefSessionId?: string
  excludeId?: string
  limit?: number
}): string[] {
  const { sessions, chiefSessionId, excludeId, limit = 5 } = opts
  const active = sessions.filter((s) => s.state !== 'archived' && s.id !== excludeId)
  const out: string[] = []
  const seen = new Set<string>()
  if (chiefSessionId && chiefSessionId !== excludeId && active.some((s) => s.id === chiefSessionId)) {
    out.push(chiefSessionId)
    seen.add(chiefSessionId)
  }
  const recent = active
    .slice()
    .sort((a, b) => b.lastAt.localeCompare(a.lastAt))
    .slice(0, limit)
  for (const s of recent) {
    if (seen.has(s.id)) continue
    seen.add(s.id)
    out.push(s.id)
  }
  return out
}

const GENERIC_BOT_ROLE_TOKENS: ReadonlySet<string> = new Set([
  'bot',
  'server-bot',
  'super',
  'super agent',
  'chief',
  'anywhereai bot',
  'anywhereai super agent',
  'anywhereai dsh',
  'custom',
  'assistant',
  'project-bot',
  '项目管家',
  '自定义 bot',
])

const SYNTHETIC_RUNTIME_ROLE_RE = /\b(?:dsh|claude|codex|acp)\s+\d+\.\d+(?:\.\d+)?(?:-[a-z0-9.-]+)?\b/i

/**
 * Return a Bot's genuine human-readable duty/role text, or `''` if `raw` is empty, a generic platform marker,
 * or a synthesized `<deviceName> <runtime> <version>` fallback string (e.g. `AnywhereAI Super Agent dsh 0.2.2-rc.1`).
 */
export function cleanBotDutyText(
  raw: string | null | undefined,
  agent?: Pick<Agent, 'deviceName' | 'runtime'>,
): string {
  const r = (raw ?? '').trim()
  if (!r) return ''
  const low = r.toLowerCase()
  if (GENERIC_BOT_ROLE_TOKENS.has(low)) return ''
  if (SYNTHETIC_RUNTIME_ROLE_RE.test(r)) return ''
  const devName = (agent?.deviceName ?? '').trim().toLowerCase()
  const rt = (agent?.runtime ?? '').trim().toLowerCase()
  if (devName && (low === devName || (rt && low.startsWith(`${devName} ${rt}`)))) return ''
  if (rt && (low === rt || low.startsWith(`${rt} `))) return ''
  return r
}

const KNOWN_EFFORT_KEYS: ReadonlySet<string> = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/** Localized label for a reasoning effort option (prefers i18n over vendor English names for standard levels). */
export function formatEffortLabel(
  effort: { id: string; name?: string },
  t: (key: string) => string,
): string {
  const id = effort.id.trim().toLowerCase()
  if (KNOWN_EFFORT_KEYS.has(id)) {
    const key = `cx.effort.${id}`
    const translated = t(key)
    if (translated && translated !== key) return translated
  }
  return effort.name?.trim() || effort.id
}
