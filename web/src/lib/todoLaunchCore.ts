// Pure (store-free) logic for launching a todo into an agent session. See platform/docs/todo-sessions.md.
// lib/todoSessions.ts wraps this in the `useTodoLaunch()` hook; lib/store.tsx uses it inside the launch actions.
import type { Agent, Device, Session, SessionState, TodoApproval, TodoItem, TodoLaunchMode, TodoState } from '../data/types'

type T = (key: string, params?: Record<string, string | number>) => string

export type LaunchErrorCode = 'E_LAUNCH_FAILED' | 'E_TODO_NOT_FOUND' | 'E_ALREADY_LAUNCHED' | 'E_WRITE_LEASE_TAKEN' | 'E_NO_AGENT' | 'E_AGENT_UNAVAILABLE' | 'E_SESSION_NOT_FOUND' | 'E_SESSION_BOUND_ELSEWHERE' | 'E_NO_ENGINE_REF'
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

export interface Candidate { agent: Agent; device?: Device; score: number; online: boolean; excluded?: boolean; reasons: { key: string; n?: number }[] }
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
  blocker?: 'E_ALREADY_LAUNCHED' | 'E_WRITE_LEASE_TAKEN' | 'E_NO_AGENT' | 'E_AGENT_UNAVAILABLE'
}
export interface PreviewCtx { agents: Agent[]; devices: Device[]; sessions: Session[]; todos: TodoItem[] }

const CODE_RE = /实验|脚本|代码|跑|训练|评测|bug|repo|run |script|code|experiment|eval|seed|train|fix |refactor/i
const DOC_RE = /整理|回复|阅读|读完|写|纪要|提纲|总结|summar|read|draft|reply|write|notes|outline|path|answer/i
const eligible = (a: Agent) => (a.kind === 'cli' || a.kind === 'server-bot' || a.kind === 'device-bot') && !/提取|Extract/i.test(a.role)

export const sessionDevice = (agents: Agent[], s: Session) => agents.find((a) => a.id === s.agentId)?.deviceId ?? null

/** The live session holding the write lease on (device, cwd), if any. */
export function leaseHolder(ctx: Pick<PreviewCtx, 'agents' | 'sessions'>, deviceId: string | null, cwd: string, excludeId?: string): Session | undefined {
  if (!deviceId || !cwd) return undefined
  return ctx.sessions.find((s) => s.id !== excludeId && s.writes && s.cwd === cwd && s.state !== 'archived' && sessionDevice(ctx.agents, s) === deviceId)
}

export function rankAgents(ctx: PreviewCtx, todo: TodoItem): Candidate[] {
  const wantsCode = CODE_RE.test(todo.text), wantsDoc = DOC_RE.test(todo.text)
  return ctx.agents.filter(eligible).map((agent) => {
    const device = agent.deviceId ? ctx.devices.find((d) => d.id === agent.deviceId) : undefined
    const online = agent.state !== 'offline' && (!device || device.state !== 'offline')
    const reasons: Candidate['reasons'] = []
    let score = 0
    if (wantsCode && agent.kind === 'cli') { score += 3; reasons.push({ key: 'todoLaunch.why.code' }) }
    if (wantsDoc && !wantsCode && agent.kind === 'server-bot') { score += 3; reasons.push({ key: 'todoLaunch.why.docs' }) }
    if (!wantsCode && !wantsDoc && agent.kind === 'server-bot') score += 1
    if (todo.launch?.agentId === agent.id) { score += 5; reasons.push({ key: 'todoLaunch.why.saved' }) }
    if (todo.sessionIds?.some((id) => ctx.sessions.find((s) => s.id === id)?.agentId === agent.id)) { score += 4; reasons.push({ key: 'todoLaunch.why.history' }) }
    if (todo.sensitive) { if (agent.deviceId) { score += 1; reasons.push({ key: 'todoLaunch.why.private' }) } }
    const load = ctx.sessions.filter((s) => s.agentId === agent.id && (s.state === 'running' || s.state === 'waiting_user')).length
    if (load) { score -= load; reasons.push({ key: 'todoLaunch.why.busy', n: load }) }
    if (!online) { score -= 50; reasons.push({ key: 'todoLaunch.why.offline' }) }
    const excluded = !!todo.sensitive && !agent.deviceId
    if (excluded) { score -= 100; reasons.push({ key: 'todoLaunch.why.noServer' }) }
    return { agent, device, score, online, excluded, reasons }
  }).sort((a, b) => b.score - a.score)
}

export function resolveLaunchPreview(ctx: PreviewCtx, todo: TodoItem, o: Partial<LaunchOptions> = {}): LaunchPreview {
  const state = todoStateOf(todo)
  const saved = todo.launch ?? {}
  const bound = (todo.sessionIds ?? []).map((id) => ctx.sessions.find((s) => s.id === id)).filter((s): s is Session => !!s && s.state !== 'archived')
  const boundSession = bound[bound.length - 1]
  const activeSession = TODO_ACTIVE.includes(state) ? ctx.sessions.find((s) => s.id === todo.activeSessionId && s.state !== 'archived') : undefined
  const candidates = rankAgents(ctx, todo)
  const target = o.sessionId ? ctx.sessions.find((s) => s.id === o.sessionId) : undefined
  const mode: TodoLaunchMode = o.mode ?? (target ? 'attach' : boundSession?.engineRef && !activeSession ? 'resume' : saved.mode ?? 'new')
  const modeSession = mode === 'resume' ? (target ?? boundSession) : mode === 'attach' ? target : undefined
  const agentId = o.agentId ?? modeSession?.agentId ?? saved.agentId ?? candidates.find((c) => !c.excluded)?.agent.id
  const agent = ctx.agents.find((a) => a.id === agentId)
  const device = agent?.deviceId ? ctx.devices.find((d) => d.id === agent.deviceId) : undefined
  const online = !!agent && agent.state !== 'offline' && (!device || device.state !== 'offline')
  const liveSessions = ctx.sessions.filter((s) => s.agentId === agentId && s.state !== 'archived')
  const cwdSuggestions = Array.from(new Set([saved.cwd, modeSession?.cwd, ...bound.map((s) => s.cwd), ...liveSessions.map((s) => s.cwd)].filter((c): c is string => !!c)))
  const cwd = agent?.kind === 'cli' ? (o.cwd ?? modeSession?.cwd ?? saved.cwd ?? cwdSuggestions[0] ?? '') : ''
  const wantsWrite = o.writes ?? saved.writes ?? (agent ? agent.docScope.write !== '—' : false)
  const writes = !!wantsWrite
  const attachable = liveSessions.filter((s) => !ctx.todos.some((x) => x.id !== todo.id && TODO_ACTIVE.includes(todoStateOf(x)) && x.activeSessionId === s.id))
  let blocker: LaunchPreview['blocker']
  if (!agent) blocker = 'E_NO_AGENT'
  else if (agent.state === 'offline' && !agent.deviceId) blocker = 'E_AGENT_UNAVAILABLE'
  else if (activeSession && mode !== 'attach') blocker = 'E_ALREADY_LAUNCHED'
  const explicitBudget = o.budget ?? saved.budget
  const budget = explicitBudget && explicitBudget.minutes !== undefined && explicitBudget.tokensK !== undefined
    ? { minutes: explicitBudget.minutes, tokensK: explicitBudget.tokensK }
    : undefined
  return {
    candidates, agent, device, online, mode, boundSession, activeSession, attachable, cwd, cwdSuggestions, writes,
    approval: o.approval ?? saved.approval ?? (agent?.kind === 'cli' ? 'ask' : 'edits'),
    budget,
    willQueue: !!agent && !online && !!agent.deviceId,
    blocker,
  }
}

/** Todo → first prompt (docs/todo-sessions.md §5). Every section is skipped when empty; budget is omitted unless explicitly provided. */
export function buildFirstPrompt(todo: TodoItem, t: T, opts: { cwd?: string; writes?: boolean; budget?: { minutes: number; tokensK: number }; mode?: TodoLaunchMode } = {}): string {
  const out: string[] = [t('todoLaunch.prompt.todo', { text: todo.text })]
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
