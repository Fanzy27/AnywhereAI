/**
 * Pure Desktop Chat sidebar grouping, filtering, and collapsed badge helpers for the Project Mechanism (Feature 19).
 * Zero React dependencies — directly unit-tested by `web/test/projects-m4.test.ts`.
 */
import type { Agent, AgentState, Device, DeviceState, ProjectView, Session } from '../../data/types'
import { uiAgentId, wireAgentId } from '../../lib/api/mappers'
import { chatListSessions, collectProjectBotIds, isBot, isBuiltinWorkerBot, isProjectBotAgent } from './botUi'

export type DesktopChatTab = 'bots' | 'projects'
export const DESKTOP_CHAT_TAB_KEY = 'aa.chat-desktop-tab.v1'
export type SidebarGroupMode = 'project' | 'all' | 'agent'
export type SidebarFilterMode = 'active' | 'all' | 'archived'

export const DESKTOP_KEEPER_PREVIEW_LIMIT = 3
export const PHONE_KEEPER_PREVIEW_LIMIT = 3
export const DESKTOP_PROJECT_VISIBLE_LIMIT = 5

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
  archivedProjects: ProjectView[]
  unassignedSessions: Session[]
}

/** Return archived projects sorted by most recently updated first. */
export function selectArchivedProjects(projects: readonly ProjectView[]): ProjectView[] {
  return projects
    .filter((p) => p.status === 'archived')
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name))
}

/**
 * Determine whether a Work Agent can be disconnected from THIS desktop app:
 * - Local machine CLI/device-bot (non-dsh) when `hasLocalDisconnect` is true and `agent.deviceId === localDeviceId`
 * - SSH-relay agent when `hasRemoteDisconnect` is true and `relayDeviceIds.has(agent.deviceId)`
 * Remote devices managed by other machines are NEVER offered a broken Disconnect button.
 */
export function canDisconnectWorkAgent(
  agent: Pick<Agent, 'id' | 'kind' | 'deviceId'>,
  ctx: {
    localDeviceId?: string | null
    hasLocalDisconnect?: boolean
    relayDeviceIds?: ReadonlySet<string>
    hasRemoteDisconnect?: boolean
  },
): 'local' | 'remote' | null {
  if (isBot(agent) || !agent.deviceId) return null
  if (agent.kind !== 'cli' && agent.kind !== 'device-bot') return null
  const engine = wireAgentId(agent.deviceId, agent.id)
  if (ctx.hasRemoteDisconnect && ctx.relayDeviceIds?.has(agent.deviceId)) return 'remote'
  if (ctx.hasLocalDisconnect && ctx.localDeviceId && agent.deviceId === ctx.localDeviceId && engine !== 'dsh') return 'local'
  return null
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
    archivedProjects: selectArchivedProjects(projects),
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

/** Whether a project child session counts as active (waiting, running, monitoring, queued, or unread). */
export function isProjectSessionActive(
  session: Pick<Session, 'state' | 'workingMode' | 'pendingCount'>,
  isUnread = false,
): boolean {
  if (session.workingMode === 'monitoring') return true
  if (session.state === 'running' || session.state === 'waiting_user' || session.state === 'queued') return true
  if ((session.pendingCount ?? 0) > 0) return true
  return isUnread
}

/** Priority order within an expanded project: waiting > running > monitoring > queued > unread > idle. */
export function projectSessionPriority(
  session: Pick<Session, 'state' | 'workingMode' | 'pendingCount'>,
  isUnread = false,
): number {
  if (session.state === 'waiting_user' || (session.pendingCount ?? 0) > 0) return 0
  if (session.state === 'running' && session.workingMode !== 'monitoring') return 1
  if (session.workingMode === 'monitoring') return 2
  if (session.state === 'queued') return 3
  if (isUnread) return 4
  return 5
}

export interface ProjectSessionSlice {
  visible: Session[]
  hiddenCount: number
  totalItems: number
  activeCount: number
  overflowedByActive: boolean
  selectedInHidden: boolean
  canFold: boolean
}

/**
 * Smart per-project entry budget:
 * - Default cap is 5 entries (including the pinned Project Keeper if present).
 * - Whenever active entries exceed the default cap (e.g. 7 active entries), expand automatically to reveal all active ones.
 * - Avoids a pointless "+1 more" button when only a single idle session would be hidden.
 */
export function sliceProjectSessions(
  sessions: readonly Session[],
  opts: {
    hasKeeper: boolean
    keeperActive?: boolean
    unread?: Readonly<Record<string, boolean>>
    limit?: number
    expanded?: boolean
    selectedSessionId?: string
  },
): ProjectSessionSlice {
  const limit = opts.limit ?? DESKTOP_PROJECT_VISIBLE_LIMIT
  const keeperSlots = opts.hasKeeper ? 1 : 0
  const unread = opts.unread
  const isUnread = (id: string) => Boolean(unread?.[id])

  const sorted = [...sessions].sort(
    (a, b) =>
      projectSessionPriority(a, isUnread(a.id)) - projectSessionPriority(b, isUnread(b.id))
      || b.lastAt.localeCompare(a.lastAt),
  )

  let activeSessionCount = 0
  for (const s of sorted) {
    if (isProjectSessionActive(s, isUnread(s.id))) activeSessionCount++
  }

  const activeCount = activeSessionCount + (opts.hasKeeper && opts.keeperActive ? 1 : 0)
  const totalItems = keeperSlots + sorted.length
  const targetTotal = Math.max(limit, keeperSlots + activeSessionCount)
  const targetSessionCount = Math.max(activeSessionCount, targetTotal - keeperSlots)
  const overflowedByActive = keeperSlots + activeSessionCount > limit
  // Anti-"+1" folding: only fold when at least 2 idle sessions would be tucked away.
  const canFold = sorted.length > targetSessionCount + 1

  if (opts.expanded || !canFold) {
    return {
      visible: sorted,
      hiddenCount: 0,
      totalItems,
      activeCount,
      overflowedByActive,
      selectedInHidden: false,
      canFold,
    }
  }

  const visible = sorted.slice(0, targetSessionCount)
  const hidden = sorted.slice(targetSessionCount)
  let selectedInHidden = false

  if (opts.selectedSessionId) {
    const selectedHidden = hidden.find((s) => s.id === opts.selectedSessionId)
    if (selectedHidden) {
      if (visible.length > activeSessionCount) {
        visible[visible.length - 1] = selectedHidden
      } else {
        selectedInHidden = true
      }
    }
  }

  return {
    visible,
    hiddenCount: sorted.length - visible.length,
    totalItems,
    activeCount,
    overflowedByActive,
    selectedInHidden,
    canFold,
  }
}

/* ---------------- Desktop 2-Tab (Bot | 项目) & Folded Work Agents helpers ---------------- */

export function parseDesktopChatTab(raw: string | null | undefined): DesktopChatTab {
  if (!raw) return 'bots'
  const trimmed = raw.trim()
  if (trimmed === 'projects' || trimmed === '"projects"') return 'projects'
  return 'bots'
}

export function readDesktopChatTab(): DesktopChatTab {
  try {
    return typeof localStorage === 'undefined'
      ? 'bots'
      : parseDesktopChatTab(localStorage.getItem(DESKTOP_CHAT_TAB_KEY))
  } catch {
    return 'bots'
  }
}

export function writeDesktopChatTab(tab: DesktopChatTab): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(DESKTOP_CHAT_TAB_KEY, tab)
  } catch {
    /* storage blocked */
  }
}

/**
 * Determine which desktop left-sidebar tab owns the active conversation target:
 *  - Super Agent (Chief) and global Custom Bots -> `'bots'`
 *  - Project Keepers (pinned inside each project), Work Agent execution sessions & drafts -> `'projects'`
 */
export function resolveDesktopTabForTarget(opts: {
  agent?: Pick<Agent, 'id' | 'kind' | 'role' | 'projectId' | 'deviceId'> | null
  session?: Pick<Session, 'id' | 'agentId' | 'projectId'> | null
  isProjectBot?: boolean
  isDraft?: boolean
  projectBotIds?: ReadonlySet<string>
}): DesktopChatTab {
  const { agent, session, isProjectBot, isDraft, projectBotIds } = opts
  if (isProjectBot) return 'projects'
  if (agent) {
    if (isProjectBotAgent(agent, projectBotIds)) return 'projects'
    if (isBot(agent)) return 'bots'
    return 'projects'
  }
  if (isDraft) return 'projects'
  if (session) {
    if (projectBotIds?.has(session.agentId)) return 'projects'
    if (session.agentId === 'chief' || session.agentId === 'ag_chief' || session.id === 'se_chief') return 'bots'
    return 'projects'
  }
  return 'bots'
}

export type FoldedWorkAgentStatus = 'ready' | 'needs_login' | 'offline'

export interface FoldedWorkAgentItem {
  agent: Agent
  displayName: string
  status: FoldedWorkAgentStatus
  deviceState: DeviceState
}

export interface FoldedWorkAgentDeviceGroup {
  key: string
  name: string
  device?: Device
  deviceState: DeviceState
  agents: FoldedWorkAgentItem[]
  readyCount: number
  needsLoginCount: number
}

export interface FoldedWorkAgentsModel {
  groups: FoldedWorkAgentDeviceGroup[]
  totalCount: number
  readyCount: number
  needsLoginCount: number
  offlineCount: number
  hasNeedsLogin: boolean
}

function stripDevicePrefix(name: string): string {
  if (!name.includes('·')) return name
  const tail = name.split('·').slice(1).join('·').trim()
  return tail || name
}

/**
 * Build the folded `Work Agents` model for the bottom of the Desktop `Bot` tab:
 * excludes hidden built-in worker bots, super agents, server-bots, and project-bots;
 * groups execution agents by device and counts ready vs needs_login vs offline.
 */
export function computeFoldedWorkAgentsModel(
  devices: readonly Device[],
  agents: readonly Agent[],
  opts?: {
    monitorAgentId?: string | null
    projectBotIds?: ReadonlySet<string>
  },
): FoldedWorkAgentsModel {
  const monitorAgentId = opts?.monitorAgentId ?? null
  const projectBotIds = opts?.projectBotIds
  const workAgents = agents.filter(
    (a) =>
      !isBot(a)
      && !isBuiltinWorkerBot(a, monitorAgentId)
      && !isProjectBotAgent(a, projectBotIds),
  )

  const rawGroups = new Map<string, { key: string; name: string; device?: Device; agents: Agent[] }>()
  for (const agent of workAgents) {
    const device = (agent.deviceId ? devices.find((d) => d.id === agent.deviceId) : undefined)
      ?? devices.find((d) => agent.id.startsWith(d.id + ':'))
    const key = device?.id ?? agent.deviceId ?? '__other__'
    const name = device?.name ?? agent.deviceName ?? (agent.deviceId ? agent.deviceId.replace(/^dev_/, '') : '')
    const existing = rawGroups.get(key)
    if (existing) existing.agents.push(agent)
    else rawGroups.set(key, { key, name, device, agents: [agent] })
  }

  const deviceRank = (key: string) => {
    const idx = devices.findIndex((d) => d.id === key)
    return idx < 0 ? devices.length : idx
  }
  const orderedRaw = [...rawGroups.values()].sort((a, b) => deviceRank(a.key) - deviceRank(b.key))

  let totalCount = 0
  let readyCount = 0
  let needsLoginCount = 0
  let offlineCount = 0

  const groups: FoldedWorkAgentDeviceGroup[] = orderedRaw.map((g) => {
    const deviceState = resolveDeviceGroupPresence(g.device, g.agents)
    let groupReady = 0
    let groupNeedsLogin = 0
    const items: FoldedWorkAgentItem[] = g.agents.map((agent) => {
      const offline = deviceState === 'offline' || agent.state === 'offline'
      const needsLogin = !offline && (agent.needsLogin === true || agent.state === 'blocked')
      const status: FoldedWorkAgentStatus = offline ? 'offline' : needsLogin ? 'needs_login' : 'ready'
      totalCount++
      if (status === 'ready') {
        readyCount++
        groupReady++
      } else if (status === 'needs_login') {
        needsLoginCount++
        groupNeedsLogin++
      } else {
        offlineCount++
      }
      return {
        agent,
        displayName: stripDevicePrefix(agent.name),
        status,
        deviceState,
      }
    })
    return {
      key: g.key,
      name: g.name,
      device: g.device,
      deviceState,
      agents: items,
      readyCount: groupReady,
      needsLoginCount: groupNeedsLogin,
    }
  })

  return {
    groups,
    totalCount,
    readyCount,
    needsLoginCount,
    offlineCount,
    hasNeedsLogin: needsLoginCount > 0,
  }
}

export interface ProjectsTabBadge {
  activeCount: number
  waitingCount: number
  runningCount: number
}

/** Count active/running/waiting work sessions for the subtle badge on the Desktop `项目` tab. */
export function computeProjectsTabBadge(model: ProjectSidebarModel): ProjectsTabBadge {
  const seen = new Set<string>()
  let waitingCount = 0
  let runningCount = 0
  const visit = (s: Session) => {
    if (seen.has(s.id) || s.state === 'archived') return
    seen.add(s.id)
    if (s.state === 'waiting_user' || (s.pendingCount ?? 0) > 0) {
      waitingCount++
    } else if (s.state === 'running' || s.workingMode === 'monitoring' || s.state === 'queued') {
      runningCount++
    }
  }
  for (const s of model.pinnedSessions) visit(s)
  for (const g of model.projectGroups) {
    for (const s of g.sessions) visit(s)
  }
  for (const s of model.unassignedSessions) visit(s)
  return {
    activeCount: waitingCount + runningCount,
    waitingCount,
    runningCount,
  }
}

export interface ProjectSessionThread {
  session: Session
  forks: Session[]
}

const FORK_TITLE_SUFFIX_RE = /(\s*\(fork\))+$/i

/**
 * Group `(fork)` sibling sessions under their matching base session inside a project,
 * preserving display order so forked conversations render cleanly indented beneath their parent.
 */
export function groupForkedProjectSessions(sessions: readonly Session[]): ProjectSessionThread[] {
  const baseOwner = new Map<string, Session>()
  for (const s of sessions) {
    const raw = (s.title || '').trim()
    if (!raw || FORK_TITLE_SUFFIX_RE.test(raw)) continue
    const key = raw.toLowerCase()
    if (!baseOwner.has(key)) baseOwner.set(key, s)
  }

  const forksByParentId = new Map<string, Session[]>()
  const attachedForkIds = new Set<string>()
  for (const s of sessions) {
    const raw = (s.title || '').trim()
    if (!raw || !FORK_TITLE_SUFFIX_RE.test(raw)) continue
    const baseKey = raw.replace(FORK_TITLE_SUFFIX_RE, '').trim().toLowerCase()
    const parent = baseOwner.get(baseKey)
    if (parent && parent.id !== s.id) {
      const list = forksByParentId.get(parent.id) ?? []
      list.push(s)
      forksByParentId.set(parent.id, list)
      attachedForkIds.add(s.id)
    }
  }

  const threads: ProjectSessionThread[] = []
  for (const s of sessions) {
    if (attachedForkIds.has(s.id)) continue
    threads.push({
      session: s,
      forks: forksByParentId.get(s.id) ?? [],
    })
  }
  return threads
}
