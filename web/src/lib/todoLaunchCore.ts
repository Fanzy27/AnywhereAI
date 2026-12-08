// Pure (store-free) logic for launching a todo into an agent session. See platform/docs/todo-sessions.md.
// lib/todoSessions.ts wraps this in the `useTodoLaunch()` hook; lib/store.tsx uses it inside the launch actions.
import type { Agent, Device, ProjectView, Session, SessionState, TodoApproval, TodoItem, TodoLaunchMode, TodoState } from '../data/types'
import { isPathWithinRoot, normalizeProjectDocPath, pickDeepestProject, sameWorkspacePath } from './api/projects'
import { projectDirOf } from './docTree'
import { uiAgentId, wireAgentId } from './api/mappers'
import { collectProjectBotIds, isBuiltinWorkerBot, isDeviceExecutionAgent, isProjectBotAgent } from '../features/chat/botUi'

type T = (key: string, params?: Record<string, string | number>) => string

export type LaunchErrorCode = 'E_LAUNCH_FAILED' | 'E_TODO_NOT_FOUND' | 'E_ALREADY_LAUNCHED' | 'E_WRITE_LEASE_TAKEN' | 'E_NO_AGENT' | 'E_AGENT_UNAVAILABLE' | 'E_DEVICE_OFFLINE' | 'E_SESSION_NOT_FOUND' | 'E_SESSION_BOUND_ELSEWHERE' | 'E_NO_ENGINE_REF'
export type LaunchResult =
  | { ok: true; sessionId: string; queued: boolean; mode: TodoLaunchMode }
  | { ok: false; code: LaunchErrorCode; sessionId?: string; detail?: string }   // sessionId = the conflicting / holding session when relevant; detail = hub error code

export interface LaunchOptions {
  agentId?: string
  deviceId?: string
  cwd?: string
  writes?: boolean
  /** new sessions only: model / reasoning effort picked from the device catalogue (absent = the agent's default) */
  model?: string
  effort?: string
  mode?: TodoLaunchMode
  sessionId?: string                       // resume / attach target
  approval?: TodoApproval
  budget?: { minutes?: number; tokensK?: number }
  prompt?: string                          // custom first message (overrides generated template when non-empty)
  startedBy?: 'you' | 'chief'              // who pressed start (Chief proposals use 'chief')
  onLeaseTaken?: 'fail' | 'readonly'
  sendContext?: boolean                    // attach only: post the todo context as a message (default true)
}

export const TODO_ACTIVE: TodoState[] = ['launching', 'running', 'waiting_user']
export const TODO_LAUNCHABLE: TodoState[] = ['open', 'ready', 'review', 'blocked', 'failed', 'done', 'cancelled']
export const todoStateOf = (todo: Pick<TodoItem, 'state' | 'done'>): TodoState => todo.state ?? (todo.done ? 'done' : 'open')
export const isBusy = (s: SessionState) => s === 'running' || s === 'waiting_user' || s === 'queued'

/** session.state → todo.state (docs/todo-sessions.md §3.2). `idle` after a run means "the agent finished a turn" → review. */
export function deriveTodoState(sessionState: SessionState, current: TodoState): TodoState {
  if (current === 'done' || current === 'cancelled') return current
  switch (sessionState) {
    case 'running': return 'running'
    case 'waiting_user': return 'waiting_user'
    case 'queued': return 'launching'
    case 'idle': return current === 'running' || current === 'waiting_user' || current === 'launching' ? 'review' : current
    case 'archived': return current
  }
}

export interface Candidate { agent: Agent; device?: Device; score: number; online: boolean; excluded?: boolean; isProjectBotTarget?: boolean; reasons: { key: string; n?: number }[] }
export interface LaunchPreview {
  candidates: Candidate[]
  agent?: Agent
  device?: Device
  online: boolean
  mode: TodoLaunchMode
  boundSession?: Session                   // latest non-archived bound session (resume candidate)
  activeSession?: Session                  // currently driving the todo (launching/running/waiting_user)
  attachable: Session[]                    // same-agent live sessions not bound to another active todo
  cwd: string
  cwdSuggestions: string[]
  writes: boolean
  lease?: Session                          // optional legacy field; write launches do not check or block on other writers
  approval: TodoApproval
  budget?: { minutes: number; tokensK: number }
  willQueue: boolean                       // device offline → session starts `queued`
  blocker?: 'E_ALREADY_LAUNCHED' | 'E_WRITE_LEASE_TAKEN' | 'E_NO_AGENT' | 'E_AGENT_UNAVAILABLE' | 'E_DEVICE_OFFLINE'
  project?: ProjectView
  isProjectBotTarget?: boolean
  cwdLockedRoot?: string
}
export interface PreviewCtx { agents: Agent[]; devices: Device[]; sessions: Session[]; todos: TodoItem[]; projects?: ProjectView[] }

const CODE_RE = /实验|脚本|代码|跑|训练|评测|bug|repo|run |script|code|experiment|eval|seed|train|fix |refactor/i
const DOC_RE = /整理|回复|阅读|读完|写|纪要|提纲|总结|summar|read|draft|reply|write|notes|outline|path|answer/i
export const isExecAgentKind = (kind?: Agent['kind']): boolean => kind === 'cli' || kind === 'device-bot'
const eligible = (a: Agent) => (a.kind === 'cli' || a.kind === 'server-bot' || a.kind === 'device-bot') && !/提取|Extract/i.test(a.role)
const sessionBelongsToProject = (session: Pick<Session, 'projectId'>, project: ProjectView): boolean => session.projectId === project.id

function matchesProjectBotAgent(agent: Pick<Agent, 'id' | 'deviceId' | 'projectId'>, project: ProjectView): boolean {
  if (!project.hasBot || !project.botAgentId) return false
  if (agent.projectId && agent.projectId === project.id) return true
  const raw = agent.deviceId ? wireAgentId(agent.deviceId, agent.id) : agent.id
  if (agent.id === project.botAgentId || raw === project.botAgentId) return true
  const botDev = project.botDeviceId ?? project.deviceId
  return Boolean(botDev && agent.id === uiAgentId(botDev, project.botAgentId))
}

function isDocPathMatch(docPath: string, projectDocPath: string): boolean {
  const d = normalizeProjectDocPath(docPath)
  const p = normalizeProjectDocPath(projectDocPath)
  if (!d || !p) return false
  const dir = projectDirOf(p)
  return d === p || d === dir || (dir !== '' && d.startsWith(dir + '/'))
}

/**
 * Resolve a todo's bound Project using canonical precedence:
 * 1. Explicit `@project(<slug|id>)` tag
 * 2. `todo.doc?.path` / `todo.projectPath` matching `project.docPath` (deepest prefix)
 * 3. `@project(<name>)` (case-insensitive)
 * 4. `todo.launch?.cwd` deepest root match on device
 */
export function resolveTodoProject(projects: readonly ProjectView[], todo: TodoItem): ProjectView | undefined {
  const active = projects.filter((p) => p.status !== 'archived')
  if (active.length === 0) return undefined

  let tag = todo.project?.trim()
  if (!tag && todo.text) {
    const m = /@project\(([^)]+)\)/i.exec(todo.text)
    if (m?.[1]?.trim()) tag = m[1].trim()
  }
  if (tag) {
    const bySlugOrId = active.find((p) => p.slug === tag || p.id === tag)
    if (bySlugOrId) return bySlugOrId
  }

  const docPaths = [todo.projectPath, todo.doc?.path].filter((p): p is string => typeof p === 'string' && p.trim() !== '')
  for (const dp of docPaths) {
    let best: { project: ProjectView; len: number } | undefined
    for (const p of active) {
      if (!p.docPath) continue
      const normP = normalizeProjectDocPath(p.docPath)
      if (!normP || !isDocPathMatch(dp, normP)) continue
      const score = projectDirOf(normP).length || normP.length
      if (!best || score > best.len || (score === best.len && p.id < best.project.id)) {
        best = { project: p, len: score }
      }
    }
    if (best) return best.project
  }

  if (tag) {
    const tagLower = tag.toLowerCase()
    const byName = active.find((p) => p.name.trim().toLowerCase() === tagLower)
    if (byName) return byName
  }

  const launchCwd = todo.launch?.cwd?.trim()
  if (launchCwd) {
    const pool = todo.launch?.deviceId
      ? active.filter((p) => p.deviceId === todo.launch?.deviceId)
      : active
    return pickDeepestProject(pool, launchCwd)
  }

  return undefined
}

export const sessionDevice = (agents: Agent[], s: Session) => agents.find((a) => a.id === s.agentId)?.deviceId ?? null

/** The live session holding the write lease on (device, cwd), if any. */
export function leaseHolder(ctx: Pick<PreviewCtx, 'agents' | 'sessions'>, deviceId: string | null, cwd: string, excludeId?: string): Session | undefined {
  if (!deviceId || !cwd) return undefined
  return ctx.sessions.find((s) => s.id !== excludeId && s.writes && s.cwd === cwd && s.state !== 'archived' && sessionDevice(ctx.agents, s) === deviceId)
}

export function rankAgents(ctx: PreviewCtx, todo: TodoItem): Candidate[] {
  const wantsCode = CODE_RE.test(todo.text), wantsDoc = DOC_RE.test(todo.text)
  const boundProject = ctx.projects?.length ? resolveTodoProject(ctx.projects, todo) : undefined
  const projectBotIds = ctx.projects?.length ? collectProjectBotIds(ctx.projects) : undefined

  const pool = ctx.agents.filter((a) => {
    if (!eligible(a) || isBuiltinWorkerBot(a)) return false
    if (boundProject) {
      return matchesProjectBotAgent(a, boundProject) || isDeviceExecutionAgent(a, boundProject.deviceId, projectBotIds)
    }
    return !isProjectBotAgent(a, projectBotIds)
  })

  return pool.map((agent) => {
    const isBotTarget = boundProject ? matchesProjectBotAgent(agent, boundProject) : false
    const device = agent.deviceId ? ctx.devices.find((d) => d.id === agent.deviceId) : undefined
    const boundDevice = boundProject ? ctx.devices.find((d) => d.id === boundProject.deviceId) : undefined
    const boundOnline = boundProject ? (boundProject.deviceOnline !== false && (!boundDevice || boundDevice.state !== 'offline')) : true
    const online = isBotTarget ? boundOnline : (agent.state !== 'offline' && (!device || device.state !== 'offline'))
    const reasons: Candidate['reasons'] = []
    let score = 0
    if (isBotTarget) {
      score += 100
      reasons.push({ key: 'todoLaunch.why.projectBot' })
    } else {
      if (wantsCode && isExecAgentKind(agent.kind)) { score += 3; reasons.push({ key: 'todoLaunch.why.code' }) }
      if (wantsDoc && !wantsCode && agent.kind === 'server-bot') { score += 3; reasons.push({ key: 'todoLaunch.why.docs' }) }
      if (!wantsCode && !wantsDoc && agent.kind === 'server-bot') score += 1
      if (boundProject?.defaultAgentId && (agent.id === boundProject.defaultAgentId || wireAgentId(boundProject.deviceId, agent.id) === boundProject.defaultAgentId)) {
        score += 4
      }
    }
    if (todo.launch?.agentId === agent.id) { score += 5; reasons.push({ key: 'todoLaunch.why.saved' }) }
    if (todo.sessionIds?.some((id) => {
      const s = ctx.sessions.find((x) => x.id === id)
      return s?.agentId === agent.id && (!boundProject || sessionBelongsToProject(s, boundProject))
    })) { score += 4; reasons.push({ key: 'todoLaunch.why.history' }) }
    if (todo.sensitive) { if (agent.deviceId) { score += 1; reasons.push({ key: 'todoLaunch.why.private' }) } }
    const load = ctx.sessions.filter((s) => s.agentId === agent.id && (s.state === 'running' || s.state === 'waiting_user')).length
    if (load && !isBotTarget) { score -= load; reasons.push({ key: 'todoLaunch.why.busy', n: load }) }
    if (!online && !isBotTarget) { score -= 50; reasons.push({ key: 'todoLaunch.why.offline' }) }
    const excluded = !boundProject && !!todo.sensitive && !agent.deviceId
    if (excluded) { score -= 100; reasons.push({ key: 'todoLaunch.why.noServer' }) }
    return { agent, device: isBotTarget ? (boundDevice ?? device) : device, score, online, excluded, ...(isBotTarget ? { isProjectBotTarget: true } : {}), reasons }
  }).sort((a, b) => b.score - a.score)
}

export function resolveLaunchPreview(ctx: PreviewCtx, todo: TodoItem, o: Partial<LaunchOptions> = {}): LaunchPreview {
  const state = todoStateOf(todo)
  const saved = todo.launch ?? {}
  const boundProject = ctx.projects?.length ? resolveTodoProject(ctx.projects, todo) : undefined
  const bound = (todo.sessionIds ?? []).map((id) => ctx.sessions.find((s) => s.id === id)).filter((s): s is Session => !!s && s.state !== 'archived')
  const boundForProject = boundProject ? bound.filter((s) => sessionBelongsToProject(s, boundProject)) : bound
  const boundSessionRaw = boundForProject[boundForProject.length - 1]
  const activeSession = TODO_ACTIVE.includes(state) ? ctx.sessions.find((s) => s.id === todo.activeSessionId && s.state !== 'archived') : undefined
  const candidates = rankAgents(ctx, todo)
  const allowedAgentIds = new Set(candidates.map((c) => c.agent.id))

  const rawTarget = o.sessionId ? ctx.sessions.find((s) => s.id === o.sessionId) : undefined
  const target = rawTarget && (!boundProject || sessionBelongsToProject(rawTarget, boundProject)) ? rawTarget : undefined
  const firstBest = candidates.find((c) => !c.excluded)?.agent.id
  const savedAgentOk = saved.agentId && (!boundProject || allowedAgentIds.has(saved.agentId)) ? saved.agentId : undefined
  const boundSessionOk = boundSessionRaw && (!boundProject || (allowedAgentIds.has(boundSessionRaw.agentId) && sessionBelongsToProject(boundSessionRaw, boundProject))) ? boundSessionRaw : undefined

  const savedMode = saved.mode === 'resume' && !boundSessionOk ? 'new' : saved.mode
  const prelimMode: TodoLaunchMode = o.mode ?? (target ? 'attach' : boundSessionOk?.engineRef && !activeSession ? 'resume' : savedMode ?? 'new')
  const prelimModeSession = prelimMode === 'resume' ? (target ?? boundSessionOk) : prelimMode === 'attach' ? target : undefined
  const modeAgentOk = prelimModeSession?.agentId && (!boundProject || allowedAgentIds.has(prelimModeSession.agentId)) ? prelimModeSession.agentId : undefined
  const explicitAgentOk = o.agentId && (!boundProject || allowedAgentIds.has(o.agentId)) ? o.agentId : undefined

  const agentId = explicitAgentOk ?? modeAgentOk ?? savedAgentOk ?? firstBest
  const agent = ctx.agents.find((a) => a.id === agentId)
  const isProjectBotTarget = Boolean(boundProject?.hasBot && agent && matchesProjectBotAgent(agent, boundProject))

  const mode: TodoLaunchMode = isProjectBotTarget ? 'new' : prelimMode
  const boundSession = isProjectBotTarget ? undefined : boundSessionOk
  const modeSession = isProjectBotTarget ? undefined : prelimModeSession

  const boundDevice = boundProject ? ctx.devices.find((d) => d.id === boundProject.deviceId) : undefined
  const boundDeviceOnline = boundProject ? (boundProject.deviceOnline !== false && (!boundDevice || boundDevice.state !== 'offline')) : true
  const device = boundProject ? boundDevice : (agent?.deviceId ? ctx.devices.find((d) => d.id === agent.deviceId) : undefined)
  const online = boundProject
    ? boundDeviceOnline
    : (!!agent && agent.state !== 'offline' && (!device || device.state !== 'offline'))

  const liveSessions = isProjectBotTarget
    ? []
    : ctx.sessions.filter((s) => s.agentId === agentId && s.state !== 'archived' && (!boundProject || sessionBelongsToProject(s, boundProject)))
  const rawCwdCandidates = [saved.cwd, modeSession?.cwd, ...boundForProject.map((s) => s.cwd), ...liveSessions.map((s) => s.cwd)].filter((c): c is string => !!c)
  let cwdSuggestions: string[] = []
  let cwd = ''
  if (!isProjectBotTarget && isExecAgentKind(agent?.kind)) {
    if (boundProject) {
      const within = rawCwdCandidates.filter((c) => isPathWithinRoot(c, boundProject.rootPath))
      for (const candidate of [boundProject.rootPath, ...within]) {
        if (!cwdSuggestions.some((x) => sameWorkspacePath(x, candidate))) cwdSuggestions.push(candidate)
      }
      const chosen = [o.cwd, modeSession?.cwd, saved.cwd].find((c) => typeof c === 'string' && c.trim() !== '' && isPathWithinRoot(c, boundProject.rootPath))
      cwd = chosen ?? boundProject.rootPath
    } else {
      cwdSuggestions = Array.from(new Set(rawCwdCandidates))
      cwd = o.cwd ?? modeSession?.cwd ?? saved.cwd ?? cwdSuggestions[0] ?? ''
    }
  }

  const wantsWrite = o.writes ?? saved.writes ?? (boundProject ? boundProject.defaultPermission !== 'read' : (agent ? agent.docScope.write !== '—' : false))
  const writes = !!wantsWrite
  const attachable = isProjectBotTarget
    ? []
    : liveSessions.filter((s) => !ctx.todos.some((x) => x.id !== todo.id && TODO_ACTIVE.includes(todoStateOf(x)) && x.activeSessionId === s.id))

  let blocker: LaunchPreview['blocker']
  if (boundProject && !boundDeviceOnline) blocker = 'E_DEVICE_OFFLINE'
  else if (!agent) blocker = 'E_NO_AGENT'
  else if (agent.state === 'offline' && !agent.deviceId) blocker = 'E_AGENT_UNAVAILABLE'
  else if (activeSession && mode !== 'attach') blocker = 'E_ALREADY_LAUNCHED'

  const explicitBudget = o.budget ?? saved.budget
  const budget = explicitBudget && explicitBudget.minutes !== undefined && explicitBudget.tokensK !== undefined
    ? { minutes: explicitBudget.minutes, tokensK: explicitBudget.tokensK }
    : undefined

  return {
    candidates,
    agent,
    device,
    online,
    mode,
    boundSession,
    activeSession,
    attachable,
    cwd,
    cwdSuggestions,
    writes,
    approval: o.approval ?? saved.approval ?? (agent?.kind === 'cli' ? 'ask' : 'edits'),
    budget,
    willQueue: !blocker && !!agent && !online && !!agent.deviceId,
    blocker,
    ...(boundProject ? { project: boundProject, cwdLockedRoot: boundProject.rootPath } : {}),
    ...(isProjectBotTarget ? { isProjectBotTarget: true } : {}),
  }
}

/**
 * Resolve all todos linked to `sessionId`.
 * In Live mode, Hub sessions do not carry a `todoIds` array (the Markdown vault is the source of truth),
 * so match directly on `todo.activeSessionId` and `todo.sessionIds`.
 * In Demo mode, honor `session.todoIds` when present while still matching `activeSessionId`.
 */
export function resolveTodosForSession(
  todos: readonly TodoItem[],
  sessions: readonly Session[],
  sessionId: string,
  live: boolean,
): TodoItem[] {
  if (!sessionId) return []
  if (live) {
    return todos.filter((x) => x.activeSessionId === sessionId || Boolean(x.sessionIds?.includes(sessionId)))
  }
  const sess = sessions.find((s) => s.id === sessionId)
  if (!sess?.todoIds) {
    return todos.filter((x) => x.activeSessionId === sessionId || Boolean(x.sessionIds?.includes(sessionId)))
  }
  return todos.filter((x) => x.activeSessionId === sessionId || (Boolean(x.sessionIds?.includes(sessionId)) && sess.todoIds!.includes(x.id)))
}

/** Todo → first prompt (docs/todo-sessions.md §5). Every section is skipped when empty; budget is omitted unless explicitly provided. */
export function buildFirstPrompt(todo: TodoItem, t: T, opts: { cwd?: string; writes?: boolean; budget?: { minutes: number; tokensK: number }; mode?: TodoLaunchMode; includeRef?: boolean } = {}): string {
  const out: string[] = [t('todoLaunch.prompt.todo', { text: todo.text })]
  if (opts.includeRef) {
    const refParts = [`todo_id=${todo.id}`, ...(todo.doc?.path ? [`doc=${todo.doc.path}`] : [])]
    out.push(`[${refParts.join(' · ')}]`)
  }
  if (todo.project) out.push(t('todoLaunch.prompt.project', { project: todo.project }))
  if (todo.due) out.push(t('todoLaunch.prompt.due', { due: todo.due }))
  if (todo.priority) out.push(t('todoLaunch.prompt.priority', { priority: t(`todoLaunch.prio.${todo.priority}`) }))
  if (todo.source) out.push(t('todoLaunch.prompt.source', { source: todo.source.source, quote: todo.source.quote }))
  if (todo.notes) out.push(t('todoLaunch.prompt.notes', { notes: todo.notes }))
  if (todo.acceptance?.length) out.push(t('todoLaunch.prompt.acceptance') + '\n' + todo.acceptance.map((a) => `- ${a}`).join('\n'))
  const allLinks = Array.from(new Set([...(todo.detailDoc ? [todo.detailDoc] : []), ...(todo.links ?? [])]))
  if (allLinks.length) out.push(t('todoLaunch.prompt.links') + '\n' + allLinks.map((a) => /^https?:\/\//.test(a) ? `- ${a}` : `- [[${a.replace(/^\[\[|\]\]$/g, '')}]]`).join('\n'))
  const rules = [opts.cwd ? t('todoLaunch.prompt.cwd', { cwd: opts.cwd }) : '', opts.writes === false ? t('todoLaunch.prompt.readonly') : '', opts.budget ? t('todoLaunch.prompt.budget', { minutes: opts.budget.minutes, tokens: opts.budget.tokensK }) : '', t('todoLaunch.prompt.report')].filter(Boolean)
  out.push(t('todoLaunch.prompt.rules') + '\n' + rules.map((r) => `- ${r}`).join('\n'))
  const body = out.join('\n\n')
  return opts.mode === 'resume' ? t('todoLaunch.prompt.reopen', { text: todo.text }) + '\n\n' + body : body
}

export const todoSessionTitle = (todo: Pick<TodoItem, 'text'>) => '☑ ' + (todo.text.length > 36 ? todo.text.slice(0, 35) + '…' : todo.text)
