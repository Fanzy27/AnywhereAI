/**
 * Pure Desktop Chat sidebar grouping, filtering, and collapsed badge helpers for the Project Mechanism (Feature 19).
 * Zero React dependencies — directly unit-tested by `web/test/projects-m4.test.ts`.
 */
import type { Agent, AgentState, Device, DeviceState, ProjectView, Session } from '../../data/types'
import { chatListSessions, collectProjectBotIds } from './botUi'

export type SidebarGroupMode = 'project' | 'all' | 'agent'
export type SidebarFilterMode = 'active' | 'all' | 'archived'

export interface ProjectSidebarGroup {
  project: ProjectView
  sessions: Session[]
  totalCount: number
  runningCount: number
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
): { totalCount: number; runningCount: number; waitingCount: number; pendingApprovals: number } {
  let runningCount = 0
  let waitingCount = 0
  let pendingApprovals = 0
  for (const s of rollupSessions) {
    if (s.state === 'running') runningCount++
    const p = s.pendingCount ?? 0
    if (s.state === 'waiting_user' || p > 0) {
      waitingCount++
      pendingApprovals += p > 0 ? p : 1
    }
  }
  const totalCount = childSessions.length
  if (filterMode === 'active' && project.stats) {
    runningCount = Math.max(runningCount, project.stats.runningSessions)
    waitingCount = Math.max(waitingCount, project.stats.waitingSessions)
    pendingApprovals = Math.max(pendingApprovals, project.stats.pendingApprovals)
  }
  return { totalCount, runningCount, waitingCount, pendingApprovals }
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
