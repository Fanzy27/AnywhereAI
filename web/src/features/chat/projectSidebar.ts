/**
 * Pure Desktop Chat sidebar grouping, filtering, and collapsed badge helpers for the Project Mechanism (Feature 19).
 * Zero React dependencies — directly unit-tested by `web/test/projects-m4.test.ts`.
 */
import type { Agent, AgentState, Device, DeviceState, ProjectView, Session } from '../../data/types'
import { uiAgentId, wireAgentId } from '../../lib/api/mappers'
import { chatListSessions, collectProjectBotIds } from './botUi'

export type SidebarGroupMode = 'project' | 'all' | 'agent'
export type SidebarFilterMode = 'active' | 'all' | 'archived'

export const DESKTOP_KEEPER_PREVIEW_LIMIT = 3
export const PHONE_KEEPER_PREVIEW_LIMIT = 3

export interface ProjectKeeperEntry {
  project: ProjectView
  botAgent?: Agent
  botSession?: Session
  keeperName?: string
  projectName: string
  displayState: AgentState
  pendingCount: number
  sessionId?: string
}

export interface ProjectSidebarGroup {
  project: ProjectView
  sessions: Session[]
  totalCount: number
  runningCount: number
  monitoringCount: number
  waitingCount: number
  pendingApprovals: number
}

export interface ProjectSidebarModel {
  pinnedSessions: Session[]
  restSessions: Session[]
  projectGroups: ProjectSidebarGroup[]
  unassignedSessions: Session[]
}

const byRecent = <T extends { lastAt: string }>(items: readonly T[]): T[] =>
  [...items].sort((a, b) => b.lastAt.localeCompare(a.lastAt))

/**
 * Compute session status counts for a project row:
 * - Collapsed terracotta badge uses `pendingApprovals` (sum of `pendingCount`, or 1 for `waiting_user` without explicit count).
 * - Live child session updates immediately surface even before `projects` poll catches up.
 */
export function computeProjectCounts(
  project: ProjectView,
  childSessions: readonly Session[],
  filterMode: SidebarFilterMode,
  rollupSessions: readonly Session[] = childSessions,
): { totalCount: number; runningCount: number; monitoringCount: number; waitingCount: number; pendingApprovals: number } {
  let runningCount = 0
  let monitoringCount = 0
  let waitingCount = 0
  let pendingApprovals = 0
  for (const s of rollupSessions) {
    if (s.workingMode === 'monitoring') monitoringCount++
    else if (s.state === 'running') runningCount++
    const p = s.pendingCount ?? 0
    if (s.state === 'waiting_user' || p > 0) {
      waitingCount++
      pendingApprovals += p > 0 ? p : 1
    }
  }
  const totalCount = childSessions.length
  if (filterMode === 'active' && project.stats) {
    runningCount = Math.max(runningCount, Math.max(0, project.stats.runningSessions - monitoringCount))
    waitingCount = Math.max(waitingCount, project.stats.waitingSessions)
    pendingApprovals = Math.max(pendingApprovals, project.stats.pendingApprovals)
  }
  return { totalCount, runningCount, monitoringCount, waitingCount, pendingApprovals }
}

export function computeProjectSidebarModel(opts: {
  projects: readonly ProjectView[]
  sessions: readonly Session[]
  agents: readonly Pick<Agent, 'id' | 'kind'>[]
  pinned: ReadonlySet<string>
  filterMode: SidebarFilterMode
  projectBotIds?: ReadonlySet<string>
}): ProjectSidebarModel {
  const { projects, sessions, agents, pinned, filterMode, projectBotIds } = opts
  const mergedBotIds = collectProjectBotIds(projects)
  if (projectBotIds) {
    for (const id of projectBotIds) mergedBotIds.add(id)
  }
  const botSessionIds = new Set(
    projects.map((p) => p.botSessionId).filter((id): id is string => Boolean(id)),
  )

  const allNonBotListed = chatListSessions(sessions, agents, mergedBotIds).filter(
    (s) => !botSessionIds.has(s.id),
  )
  const filtered = allNonBotListed.filter((s) =>
    filterMode === 'all' ? true : filterMode === 'active' ? s.state !== 'archived' : s.state === 'archived',
  )
  const pinnedSessions = byRecent(filtered.filter((s) => pinned.has(s.id)))
  const restSessions = filtered.filter((s) => !pinned.has(s.id))

  const visibleProjects = projects
    .filter((p) => p.status !== 'archived')
    .slice()
    .sort((a, b) => {
      if (a.hasBot !== b.hasBot) return a.hasBot ? -1 : 1
      return b.updatedAt - a.updatedAt || a.name.localeCompare(b.name)
    })

  const visibleProjectIds = new Set(visibleProjects.map((p) => p.id))
  const byProject = new Map<string, Session[]>()
  const unassigned: Session[] = []

  for (const s of restSessions) {
    if (s.projectId && visibleProjectIds.has(s.projectId)) {
      const arr = byProject.get(s.projectId)
      if (arr) arr.push(s)
      else byProject.set(s.projectId, [s])
    } else {
      unassigned.push(s)
    }
  }

  const nonArchivedByProject = new Map<string, Session[]>()
  for (const s of allNonBotListed) {
    if (s.state === 'archived' || !s.projectId || !visibleProjectIds.has(s.projectId)) continue
    const arr = nonArchivedByProject.get(s.projectId)
    if (arr) arr.push(s)
    else nonArchivedByProject.set(s.projectId, [s])
  }

  const projectGroups: ProjectSidebarGroup[] = visibleProjects.map((project) => {
    const childSessions = byRecent(byProject.get(project.id) ?? [])
    const rollupSessions = filterMode === 'archived'
      ? childSessions
      : (nonArchivedByProject.get(project.id) ?? [])
    const counts = computeProjectCounts(project, childSessions, filterMode, rollupSessions)
    return {
      project,
      sessions: childSessions,
      ...counts,
    }
  })

  return {
    pinnedSessions,
    restSessions: byRecent(restSessions),
    projectGroups,
    unassignedSessions: byRecent(unassigned),
  }
}

export function computeFloatingMenuPosition(opts: {
  anchor: { top: number; bottom: number; left: number; right: number }
  menuWidth: number
  menuHeight: number
  viewportWidth: number
  viewportHeight: number
  margin?: number
  gap?: number
}): { top: number; left: number } {
  const margin = opts.margin ?? 8
  const gap = opts.gap ?? 6
  const width = Math.min(opts.menuWidth, Math.max(160, opts.viewportWidth - margin * 2))
  const left = Math.max(margin, Math.min(opts.anchor.right - width, opts.viewportWidth - width - margin))
  const belowTop = opts.anchor.bottom + gap
  const fitsBelow = belowTop + opts.menuHeight <= opts.viewportHeight - margin
  const fitsAbove = opts.anchor.top - gap - opts.menuHeight >= margin
  const top = fitsBelow
    ? belowTop
    : fitsAbove
      ? opts.anchor.top - gap - opts.menuHeight
      : Math.max(margin, opts.viewportHeight - opts.menuHeight - margin)
  return { top: Math.round(top), left: Math.round(left) }
}

export function parseSidebarViewPref(raw: string | null): { group: SidebarGroupMode; filter: SidebarFilterMode } {
  try {
    const v = JSON.parse(raw || '{}') as { group?: unknown; filter?: unknown }
    const group: SidebarGroupMode =
      v.group === 'all' || v.group === 'agent' || v.group === 'project'
        ? v.group
        : 'project' // migrates legacy 'workspace' -> 'project'
    const filter: SidebarFilterMode = v.filter === 'all' || v.filter === 'archived' ? v.filter : 'active'
    return { group, filter }
  } catch {
    return { group: 'project', filter: 'active' }
  }
}

/** Resolve a device group's connectivity state (`online` / `intermittent` / `offline`) for the chat sidebar. */
export function resolveDeviceGroupPresence(
  device: Pick<Device, 'state'> | undefined,
  agents: readonly Pick<Agent, 'state'>[],
): DeviceState {
  if (device) return device.state
  if (agents.length > 0 && agents.every((a) => a.state === 'offline')) return 'offline'
  return 'online'
}

/**
 * Multi-session device agents (`cli` / `device-bot` / `external`) do not have an idle/busy status.
 * Device connectivity lives on the parent device row; only surface an agent-specific issue (`blocked`,
 * or an individual `offline` agent while its host device is still online).
 */
export function resolveDeviceAgentRowIssue(
  agent: Pick<Agent, 'state'>,
  parentDeviceState: DeviceState,
): 'blocked' | 'offline' | null {
  if (agent.state === 'blocked') return 'blocked'
  if (parentDeviceState !== 'offline' && agent.state === 'offline') return 'offline'
  return null
}

/** Single-session platform Bots (`super` / `server-bot`) keep a conversation-level status in the sidebar. */
export function resolveBotDisplayState(
  agent: Pick<Agent, 'state'>,
  latestSession?: Pick<Session, 'state' | 'pendingCount'>,
): AgentState {
  if (agent.state === 'offline') return 'offline'
  if (latestSession && (latestSession.state === 'waiting_user' || (latestSession.pendingCount ?? 0) > 0)) {
    return 'waiting_user'
  }
  if (latestSession && (latestSession.state === 'running' || latestSession.state === 'queued')) {
    return 'working'
  }
  return agent.state
}

/** Resolve the live `Agent` entity backing a Managed Project's Keeper Bot, matching projectId, UI-prefixed, and raw wire IDs. */
export function findProjectBotAgent(
  project: Pick<ProjectView, 'id' | 'hasBot' | 'botAgentId' | 'botDeviceId' | 'deviceId'>,
  agents: readonly Agent[],
): Agent | undefined {
  if (!project.hasBot) return undefined
  const botDev = project.botDeviceId ?? project.deviceId
  const uiKey = project.botAgentId && botDev ? uiAgentId(botDev, project.botAgentId) : project.botAgentId
  return agents.find(
    (a) =>
      (Boolean(a.projectId) && a.projectId === project.id)
      || (Boolean(project.botAgentId) && (
        a.id === uiKey
        || a.id === project.botAgentId
        || (a.deviceId ? wireAgentId(a.deviceId, a.id) === project.botAgentId : false)
      )),
  )
}

/**
 * Collect shortcut entries for all active Managed Projects' Keepers, ordered consistently with the Projects sidebar.
 * Pure helper shared by Desktop `SessionList` and Mobile `PhoneChatList`.
 */
export function collectProjectKeepers(opts: {
  projects: readonly ProjectView[]
  agents: readonly Agent[]
  sessions: readonly Session[]
}): ProjectKeeperEntry[] {
  const { projects, agents, sessions } = opts
  const activeSessions = sessions.filter((s) => s.state !== 'archived')
  const sessionById = new Map(activeSessions.map((s) => [s.id, s]))

  return projects
    .filter((p) => p.status !== 'archived' && p.hasBot && Boolean(p.botSessionId || p.botAgentId))
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name))
    .map((project) => {
      const botAgent = findProjectBotAgent(project, agents)
      const botSession = (project.botSessionId ? sessionById.get(project.botSessionId) : undefined)
        ?? (botAgent
          ? activeSessions
              .filter((s) => s.agentId === botAgent.id)
              .sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]
          : undefined)
      const baseAgentState: AgentState = botAgent?.state ?? 'idle'
      const displayState = resolveBotDisplayState({ state: baseAgentState }, botSession)
      const pendingCount = botSession?.pendingCount
        ? botSession.pendingCount
        : (displayState === 'waiting_user' ? 1 : 0)
      return {
        project,
        botAgent,
        botSession,
        keeperName: botAgent?.name?.trim() || undefined,
        projectName: project.name,
        displayState,
        pendingCount,
        sessionId: project.botSessionId ?? botSession?.id,
      }
    })
}

/**
 * Progressive folding for long Project Keeper lists:
 * only folds when at least 2 entries would be hidden (avoids a "+1 more" control taking the same space as the item itself).
 */
export function sliceProjectKeepers<T extends Pick<ProjectKeeperEntry, 'project' | 'sessionId' | 'botAgent'>>(
  keepers: readonly T[],
  opts: {
    limit: number
    expanded: boolean
    selectedSessionId?: string
    selectedAgentId?: string
  },
): {
  visible: T[]
  hiddenCount: number
  selectedInHidden: boolean
  canFold: boolean
} {
  const { limit, expanded, selectedSessionId, selectedAgentId } = opts
  const canFold = keepers.length > limit + 1
  if (expanded || !canFold) {
    return { visible: keepers.slice(), hiddenCount: 0, selectedInHidden: false, canFold }
  }
  const visible = keepers.slice(0, limit)
  const hidden = keepers.slice(limit)
  const selectedInHidden = hidden.some((k) =>
    Boolean(
      (selectedSessionId && (k.sessionId === selectedSessionId || k.project.botSessionId === selectedSessionId))
      || (selectedAgentId && k.botAgent?.id === selectedAgentId),
    ),
  )
  return { visible, hiddenCount: hidden.length, selectedInHidden, canFold }
}
