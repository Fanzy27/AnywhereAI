/**
 * Pure keeper-centric data model for mobile Scheme A ("direct" chat-first) and Scheme C ("roster" clean keeper list).
 * Zero React dependencies — directly unit-tested by `web/test/mobile-ux-layouts.test.ts`.
 *
 * Philosophy: on mobile you talk to a small, stable set of permanent Keepers (Chief + Project Keepers + optional
 * personal server Bots) without managing sessions or context. Underlying device CLI runs (Claude Code / Codex / Cursor /
 * DSH / etc.) are collected separately as background workers so they stay out of sight unless running or explicitly opened.
 */
import type { Agent, Device, ProjectView, Session } from '../../data/types'
import { isBot, isProjectBotAgent } from './botUi'
import { agentDeviceLabel, shortDeviceName } from './phoneProjects'
import { collectProjectKeepers, type ProjectKeeperEntry } from './projectSidebar'
import { isNonNormalPrivacy } from './sessionPreview'

export interface PhoneWorkerItem {
  session: Session
  title: string
  agent?: Agent
  agentShortName: string
  deviceLabel: string
  project?: ProjectView
  running: boolean
  monitoring: boolean
  waiting: boolean
  pendingCount: number
}

export interface PhoneKeeperItem {
  /** Stable key: `'chief'`, `'project:<projectId>'`, or `'bot:<agentId>'`. */
  id: string
  kind: 'chief' | 'project' | 'bot'
  name: string
  shortName: string
  agent?: Agent
  session?: Session
  sessionId?: string
  project?: ProjectView
  projectKeeperEntry?: ProjectKeeperEntry
  deviceLabel: string
  running: boolean
  waiting: boolean
  offline: boolean
  runningWorkerCount: number
  pendingCount: number
  unread: boolean
  lastAt: string
  preview: string
  workers: PhoneWorkerItem[]
}

export interface PhoneKeepersModel {
  keepers: PhoneKeeperItem[]
  chief?: PhoneKeeperItem
  secondaryKeepers: PhoneKeeperItem[]
  allWorkers: PhoneWorkerItem[]
  activeWorkers: PhoneWorkerItem[]
  plainProjects: ProjectView[]
  deviceAgents: Agent[]
}

function shortAgentName(agent?: Pick<Agent, 'name'>): string {
  if (!agent?.name) return ''
  const tail = agent.name.split(' · ').pop()
  return (tail || agent.name).trim()
}

function latestNonArchivedSession(agent: Agent, sessions: readonly Session[]): Session | undefined {
  let best: Session | undefined
  for (const s of sessions) {
    if (s.state === 'archived' || s.agentId !== agent.id) continue
    if (!best || s.lastAt.localeCompare(best.lastAt) > 0) best = s
  }
  return best
}

function workerPriority(w: PhoneWorkerItem): number {
  if (w.waiting) return 0
  if (w.running) return 1
  if (w.monitoring) return 2
  return 3
}

export function buildPhoneKeepersModel(opts: {
  agents: readonly Agent[]
  projects: readonly ProjectView[]
  sessions: readonly Session[]
  devices: readonly Device[]
  unread: Readonly<Record<string, boolean>>
  previews: Readonly<Record<string, string>>
  projectBotIds?: ReadonlySet<string>
  translateTitle: (raw: string) => string
  keeperSuffix: string
  query?: string
}): PhoneKeepersModel {
  const {
    agents,
    projects,
    sessions,
    devices,
    unread,
    previews,
    projectBotIds,
    translateTitle,
    keeperSuffix,
    query = '',
  } = opts
  const needle = query.trim().toLowerCase()
  const activeSessions = sessions.filter((s) => s.state !== 'archived')
  const activeProjects = projects.filter((p) => p.status !== 'archived')
  const projectById = new Map(activeProjects.map((p) => [p.id, p]))
  const agentById = new Map(agents.map((a) => [a.id, a]))

  // Identify every Bot / Project Bot session ID so underlying execution sessions stay strictly separated.
  const botSessionIds = new Set<string>()
  for (const p of activeProjects) {
    if (p.botSessionId) botSessionIds.add(p.botSessionId)
  }
  const botAgentIdSet = new Set<string>()
  for (const a of agents) {
    if (isBot(a) || isProjectBotAgent(a, projectBotIds)) botAgentIdSet.add(a.id)
  }
  if (projectBotIds) {
    for (const id of projectBotIds) botAgentIdSet.add(id)
  }

  // Build background worker items (all non-bot active sessions).
  const allWorkersRaw: PhoneWorkerItem[] = activeSessions
    .filter((s) => !botSessionIds.has(s.id) && !botAgentIdSet.has(s.agentId))
    .map((s) => {
      const a = agentById.get(s.agentId)
      const proj = s.projectId ? projectById.get(s.projectId) : undefined
      const waiting = s.state === 'waiting_user' || (s.pendingCount ?? 0) > 0
      const monitoring = s.workingMode === 'monitoring'
      const running = s.state === 'running' && !monitoring
      const title = isNonNormalPrivacy(s.privacy)
        ? (shortAgentName(a) || translateTitle(''))
        : translateTitle(s.title)
      return {
        session: s,
        title,
        agent: a,
        agentShortName: shortAgentName(a),
        deviceLabel: a ? agentDeviceLabel(a, devices) : (proj ? shortDeviceName(proj) : ''),
        project: proj,
        running,
        monitoring,
        waiting,
        pendingCount: s.pendingCount ?? (waiting ? 1 : 0),
      }
    })
    .sort((a, b) => {
      const p = workerPriority(a) - workerPriority(b)
      if (p !== 0) return p
      return b.session.lastAt.localeCompare(a.session.lastAt)
    })

  const workersByProject = new Map<string, PhoneWorkerItem[]>()
  for (const w of allWorkersRaw) {
    const pid = w.project?.id
    if (!pid) continue
    const list = workersByProject.get(pid)
    if (list) list.push(w)
    else workersByProject.set(pid, [w])
  }

  // 1. Chief (super agent)
  const chiefAgent = agents.find((a) => a.kind === 'super')
  let chief: PhoneKeeperItem | undefined
  if (chiefAgent) {
    const sess = latestNonArchivedSession(chiefAgent, activeSessions)
    const waiting = Boolean(sess && (sess.state === 'waiting_user' || (sess.pendingCount ?? 0) > 0))
    const running = chiefAgent.state === 'working' || sess?.state === 'running'
    const offline = chiefAgent.state === 'offline'
    const activeCount = allWorkersRaw.filter((w) => w.running || w.monitoring || w.waiting).length
    const preview = (sess && !isNonNormalPrivacy(sess.privacy) ? previews[sess.id] : '')
      || chiefAgent.doing
      || ''
    chief = {
      id: 'chief',
      kind: 'chief',
      name: chiefAgent.name,
      shortName: shortAgentName(chiefAgent),
      agent: chiefAgent,
      session: sess,
      sessionId: sess?.id,
      deviceLabel: '',
      running,
      waiting,
      offline,
      runningWorkerCount: activeCount,
      pendingCount: sess?.pendingCount ?? (waiting ? 1 : 0),
      unread: Boolean(sess && unread[sess.id]),
      lastAt: sess?.lastAt ?? '',
      preview,
      workers: allWorkersRaw.filter((w) => !w.project),
    }
  }

  // 2. Project Keepers (active projects with a Keeper Bot)
  const projectKeepers = collectProjectKeepers({
    projects: activeProjects,
    agents,
    sessions: activeSessions,
  })
  const projectKeeperItems: PhoneKeeperItem[] = projectKeepers.map((entry) => {
    const p = entry.project
    const childWorkers = workersByProject.get(p.id) ?? []
    const childRunning = childWorkers.filter((w) => w.running || w.monitoring).length
    const childWaiting = childWorkers.some((w) => w.waiting)
    const childPending = childWorkers.reduce((sum, w) => sum + w.pendingCount, 0)
    const botRunning = entry.displayState === 'working'
    const botWaiting = entry.displayState === 'waiting_user'
    const sess = entry.botSession
    const latestChildAt = childWorkers[0]?.session.lastAt ?? ''
    const botAt = sess?.lastAt ?? ''
    const lastAt = botAt.localeCompare(latestChildAt) >= 0 ? botAt : latestChildAt
    const rawPreview = p.statusSummary.trim()
      || (sess && !isNonNormalPrivacy(sess.privacy) ? (previews[sess.id] ?? '') : '')
      || entry.botAgent?.doing
      || ''
    return {
      id: `project:${p.id}`,
      kind: 'project',
      name: entry.keeperName || `${p.name} ${keeperSuffix}`.trim(),
      shortName: p.name,
      agent: entry.botAgent,
      session: sess,
      sessionId: entry.sessionId ?? p.botSessionId ?? undefined,
      project: p,
      projectKeeperEntry: entry,
      deviceLabel: shortDeviceName(p),
      running: botRunning || childRunning > 0,
      waiting: botWaiting || childWaiting,
      offline: entry.displayState === 'offline',
      runningWorkerCount: childRunning,
      pendingCount: entry.pendingCount + childPending,
      unread: Boolean(sess && unread[sess.id]),
      lastAt,
      preview: rawPreview,
      workers: childWorkers,
    }
  })

  // 3. Other permanent global server Bots (non-chief, non-project)
  const globalBotItems: PhoneKeeperItem[] = agents
    .filter((a) => a.kind === 'server-bot' && !isProjectBotAgent(a, projectBotIds))
    .map((a) => {
      const sess = latestNonArchivedSession(a, activeSessions)
      const waiting = Boolean(sess && (sess.state === 'waiting_user' || (sess.pendingCount ?? 0) > 0))
      const running = a.state === 'working' || sess?.state === 'running'
      const preview = (sess && !isNonNormalPrivacy(sess.privacy) ? previews[sess.id] : '')
        || a.doing
        || a.role
        || ''
      return {
        id: `bot:${a.id}`,
        kind: 'bot',
        name: a.name,
        shortName: shortAgentName(a),
        agent: a,
        session: sess,
        sessionId: sess?.id,
        deviceLabel: '',
        running,
        waiting,
        offline: a.state === 'offline',
        runningWorkerCount: 0,
        pendingCount: sess?.pendingCount ?? (waiting ? 1 : 0),
        unread: Boolean(sess && unread[sess.id]),
        lastAt: sess?.lastAt ?? '',
        preview,
        workers: [],
      }
    })

  // Order secondary keepers: waiting/running first, then recency.
  const secondaryAll = [...projectKeeperItems, ...globalBotItems].sort((a, b) => {
    const ap = a.waiting ? 0 : a.running ? 1 : 2
    const bp = b.waiting ? 0 : b.running ? 1 : 2
    if (ap !== bp) return ap - bp
    return b.lastAt.localeCompare(a.lastAt) || a.name.localeCompare(b.name)
  })

  const keepersAll = chief ? [chief, ...secondaryAll] : secondaryAll
  const plainProjectsAll = activeProjects.filter((p) => !p.hasBot)
  const deviceAgentsAll = agents.filter((a) => !isBot(a) && !isProjectBotAgent(a, projectBotIds))

  if (!needle) {
    return {
      keepers: keepersAll,
      chief,
      secondaryKeepers: secondaryAll,
      allWorkers: allWorkersRaw,
      activeWorkers: allWorkersRaw.filter((w) => w.running || w.monitoring || w.waiting),
      plainProjects: plainProjectsAll,
      deviceAgents: deviceAgentsAll,
    }
  }

  const matchKeeper = (k: PhoneKeeperItem) =>
    [k.name, k.shortName, k.preview, k.deviceLabel, k.project?.slug, k.project?.rootPath]
      .some((f) => typeof f === 'string' && f.toLowerCase().includes(needle))

  const matchWorker = (w: PhoneWorkerItem) =>
    [w.title, w.agentShortName, w.deviceLabel, w.project?.name]
      .some((f) => typeof f === 'string' && f.toLowerCase().includes(needle))

  const filteredKeepers = keepersAll.filter(matchKeeper)
  const filteredWorkers = allWorkersRaw.filter(matchWorker)
  const filteredPlain = plainProjectsAll.filter((p) =>
    [p.name, p.slug, p.rootPath, p.deviceName].some((f) => typeof f === 'string' && f.toLowerCase().includes(needle)),
  )

  return {
    keepers: filteredKeepers,
    chief: chief && matchKeeper(chief) ? chief : undefined,
    secondaryKeepers: secondaryAll.filter(matchKeeper),
    allWorkers: filteredWorkers,
    activeWorkers: filteredWorkers.filter((w) => w.running || w.monitoring || w.waiting),
    plainProjects: filteredPlain,
    deviceAgents: deviceAgentsAll.filter((a) =>
      [a.name, agentDeviceLabel(a, devices)].some((f) => f.toLowerCase().includes(needle)),
    ),
  }
}

/** Resolve which Keeper item currently owns the active session/agent (if any). */
export function findActivePhoneKeeper(
  keepers: readonly PhoneKeeperItem[],
  opts: { sessionId?: string; agentId?: string },
): PhoneKeeperItem | undefined {
  if (opts.sessionId) {
    const bySession = keepers.find((k) => k.sessionId === opts.sessionId)
    if (bySession) return bySession
  }
  if (opts.agentId) {
    const byAgent = keepers.find((k) => k.agent?.id === opts.agentId)
    if (byAgent) return byAgent
  }
  return undefined
}
