/**
 * Pure helpers for mobile (<720px) chat list, 3-way filter, project rows & push-nav Level 2 Project Detail (Feature 23).
 * Zero React dependencies — unit-tested directly by `web/test/projects-m5.test.ts`.
 */
import type { Agent, Device, ProjectView, Session } from '../../data/types'
import { uiAgentId, wireAgentId } from '../../lib/api/mappers'
import { computeProjectSidebarModel } from './projectSidebar'
import { isNonNormalPrivacy } from './sessionPreview'

export type PhoneFilterMode = 'all' | 'projects' | 'standalone'

export interface PhoneProjectRow {
  project: ProjectView
  sessions: Session[]
  childCount: number
  runningCount: number
  pendingApprovals: number
  latestSession?: Session
  latestTitle?: string
  botAgent?: Agent
  deviceShortName: string
}

export interface PhoneChatListModel {
  projectRows: PhoneProjectRow[]
  standaloneRows: Session[]
  totalProjectsCount: number
  totalStandaloneCount: number
}

export interface PhoneProjectAction {
  id: 'newSession' | 'settings' | 'openDoc' | 'archive'
  label: string
  danger?: boolean
}

/** Sort avatar rail agents: `super` (Anywhere) first, then global `server-bot`s, then device agents grouped by device. */
export function sortPhoneRailAgents<T extends Pick<Agent, 'kind' | 'name'> & { deviceId?: string | null; deviceName?: string | null }>(agents: readonly T[]): T[] {
  const rank = (kind: Agent['kind']): number =>
    kind === 'super' ? 0 : kind === 'server-bot' ? 1 : kind === 'device-bot' ? 2 : 3
  return [...agents].sort((a, b) => {
    const r = rank(a.kind) - rank(b.kind)
    if (r !== 0) return r
    const da = (a.deviceName ?? a.deviceId ?? '').trim()
    const db = (b.deviceName ?? b.deviceId ?? '').trim()
    if (da !== db) return da.localeCompare(db)
    return 0
  })
}

/** Human-readable device label for a device-bound agent (empty for global Chief / server-bots). */
export function agentDeviceLabel(
  agent: Pick<Agent, 'id' | 'kind' | 'deviceId' | 'deviceName'>,
  devices: readonly Pick<Device, 'id' | 'name'>[],
): string {
  if (agent.kind === 'super' || agent.kind === 'server-bot') return ''
  const dev = (agent.deviceId ? devices.find((d) => d.id === agent.deviceId) : undefined)
    ?? devices.find((d) => agent.id.startsWith(d.id + ':'))
  const raw = (dev?.name ?? agent.deviceName ?? (agent.deviceId ? agent.deviceId.replace(/^dev_/, '') : '')).trim()
  return raw
}

function findBotAgent(project: ProjectView, agents: readonly Agent[]): Agent | undefined {
  if (!project.hasBot || !project.botAgentId) return undefined
  const botDev = project.botDeviceId ?? project.deviceId
  const uiKey = botDev ? uiAgentId(botDev, project.botAgentId) : project.botAgentId
  return agents.find(
    (a) =>
      a.id === uiKey
      || a.id === project.botAgentId
      || a.projectId === project.id
      || (a.deviceId ? wireAgentId(a.deviceId, a.id) === project.botAgentId : false),
  )
}

export function shortDeviceName(project: Pick<ProjectView, 'deviceName' | 'deviceId'>): string {
  const raw = (project.deviceName ?? project.deviceId ?? '').trim()
  if (!raw) return ''
  return raw.split(/\s+/)[0] || raw
}

export function computePhoneChatListModel(opts: {
  projects: readonly ProjectView[]
  sessions: readonly Session[]
  agents: readonly Agent[]
  devices?: readonly Pick<Device, 'id' | 'name'>[]
  filter: PhoneFilterMode
  query: string
  previews: Record<string, string>
  projectBotIds?: ReadonlySet<string>
  translateTitle: (rawTitle: string) => string
}): PhoneChatListModel {
  const { projects, sessions, agents, devices = [], filter, query, previews, projectBotIds, translateTitle } = opts
  const needle = query.trim().toLowerCase()
  const model = computeProjectSidebarModel({
    projects,
    sessions,
    agents,
    pinned: new Set<string>(),
    filterMode: 'active',
    projectBotIds,
  })

  const allProjectRows: PhoneProjectRow[] = model.projectGroups.map((g) => {
    const latestSession = g.sessions[0]
    const latestTitle = latestSession
      ? (isNonNormalPrivacy(latestSession.privacy) ? '' : translateTitle(latestSession.title))
      : undefined
    return {
      project: g.project,
      sessions: g.sessions,
      childCount: g.totalCount,
      runningCount: g.runningCount,
      pendingApprovals: g.pendingApprovals,
      latestSession,
      latestTitle,
      botAgent: findBotAgent(g.project, agents),
      deviceShortName: shortDeviceName(g.project),
    }
  })

  const projectRows = needle
    ? allProjectRows.filter((row) => {
        const fields = [
          row.project.name,
          row.project.slug,
          row.project.statusSummary,
          row.project.deviceName,
          row.project.rootPath,
          ...row.sessions.flatMap((s) =>
            isNonNormalPrivacy(s.privacy) ? [] : [translateTitle(s.title), previews[s.id] ?? ''],
          ),
        ]
        return fields.some((f) => typeof f === 'string' && f.toLowerCase().includes(needle))
      })
    : allProjectRows

  const allStandalone = model.unassignedSessions
  const standaloneRows = needle
    ? allStandalone.filter((s) => {
        const title = translateTitle(s.title).toLowerCase()
        const prev = isNonNormalPrivacy(s.privacy) ? '' : (previews[s.id] ?? '').toLowerCase()
        const agent = agents.find((a) => a.id === s.agentId)
        const agentName = (agent?.name ?? '').toLowerCase()
        const devLabel = agent ? agentDeviceLabel(agent, devices).toLowerCase() : ''
        return title.includes(needle) || prev.includes(needle) || agentName.includes(needle) || devLabel.includes(needle)
      })
    : allStandalone

  return {
    projectRows: filter === 'standalone' ? [] : projectRows,
    standaloneRows: filter === 'projects' ? [] : standaloneRows,
    totalProjectsCount: allProjectRows.length,
    totalStandaloneCount: allStandalone.length,
  }
}

export function buildPhoneProjectActions(
  project: Pick<ProjectView, 'hasBot' | 'docPath'>,
  t: (key: string, params?: Record<string, string | number>) => string,
): PhoneProjectAction[] {
  const actions: PhoneProjectAction[] = [
    { id: 'newSession', label: t('projects.menu.newSession') },
    { id: 'settings', label: t(project.hasBot ? 'projects.menu.settings' : 'projects.menu.enableBot') },
  ]
  if (project.docPath) {
    actions.push({ id: 'openDoc', label: t('projects.menu.openDoc') })
  }
  actions.push({ id: 'archive', label: t('projects.menu.archive'), danger: true })
  return actions
}
