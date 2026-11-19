/**
 * Unified agent event model + transcript assembler.
 *
 * Shape follows platform/docs/agent-chat-reference.md §5 (AgentEvent), itself modelled on DSH's session events
 * (deepseek-harness, MIT) and DS-Bot's mobile API (Apache-2.0). A real adapter (Claude Code / ACP / Codex) only has to
 * emit `AgentEvent`s; `foldEvents` turns them into display nodes. The mock run in lib/mockAgentRun.ts emits the same events.
 *
 * Differences from the doc, on purpose:
 *  - hub-side events `user` / `message` are added (user input and legacy ChatMsg rows are not produced by an adapter);
 *  - `question.request` carries typed questions; `approval.resolve` / `question.resolve` record the answer in the log
 *    so a reload shows the same history;
 *  - events are stored without `engineRef`/`seq` here (the hub adds them); `at` is epoch ms.
 */
import type { ChatMsg } from '../data/types'

export type ToolKind = 'read' | 'edit' | 'run' | 'search' | 'web' | 'other'
export type ApprovalDecision = 'allow_once' | 'allow_always' | 'deny'
export interface DiffFile { path: string; oldText: string | null; newText: string }
export interface UserAttachment { id: string; name: string; kind: 'image' | 'file' | 'paste'; size?: number; preview?: string; content?: string }
export interface AgentQuestion { id: string; text: string; options: { id: string; label: string; hint?: string }[]; multi?: boolean }
export interface PlanEntry { text: string; status: 'pending' | 'running' | 'done' }
export interface ApprovalOption { id: string; kind: ApprovalDecision; name: string }

export type AgentEvent = { at: number; seq?: number; /** sub-agent lineage; absent/empty = root agent */ agentPath?: string[] } & (
  | { t: 'user'; id: string; text: string; from?: 'you' | 'chief'; attachments?: UserAttachment[] }
  | { t: 'message'; id: string; role: 'user' | 'agent'; text: string; agentId?: string; from?: 'you' | 'chief'; result?: boolean; card?: ChatMsg['card']; executedOn?: ChatMsg['executedOn'] }
  | { t: 'turn.start'; turn: number }
  | { t: 'turn.end'; turn: number; reason: 'done' | 'cancelled' | 'error' | 'overflow'; error?: string }
  | { t: 'text.delta'; id: string; text: string }
  | { t: 'text.end'; id: string }
  | { t: 'thought.delta'; id: string; text: string }
  | { t: 'tool.start'; callId: string; name: string; kind: ToolKind; title?: string; input?: unknown; locations?: { path: string; line?: number }[] }
  | { t: 'tool.update'; callId: string; status?: 'running' | 'done' | 'failed'; output?: string; diff?: DiffFile[]; exitCode?: number }
  | { t: 'plan'; entries: PlanEntry[] }
  | { t: 'approval.request'; requestId: string; callId?: string; action: string; detail?: string; options: ApprovalOption[]; /** protocol request kind; 'unknown' = a request type the web cannot answer */ requestKind?: string }
  | { t: 'approval.resolve'; requestId: string; decision: ApprovalDecision }
  | { t: 'question.request'; requestId: string; questions: AgentQuestion[] }
  | { t: 'question.resolve'; requestId: string; answers: Record<string, string> }
  | { t: 'usage'; used?: number; window?: number }
  | { t: 'compaction'; status: 'started' | 'done' }
  | { t: 'state'; state: 'running' | 'waiting_user' | 'idle' }
  | { t: 'result'; messageId: string; on: boolean }
  | { t: 'agent.link'; parent: string; child: string; via: string }
  | { t: 'task.start'; taskId: string; taskType?: string; description?: string; toolCallId?: string; childSessionId?: string; background?: boolean }
  | { t: 'task.update'; taskId: string; status?: string; description?: string; error?: string }
  | { t: 'task.end'; taskId: string; status: 'completed' | 'failed' | 'stopped'; summary?: string }
  | { t: 'request.cancel'; requestId: string }
)

export type TNode =
  | { k: 'user'; id: string; text: string; from: 'you' | 'chief'; attachments?: UserAttachment[]; at: number }
  | { k: 'assistant'; id: string; text: string; streaming: boolean; stopped?: boolean; at: number; agentId?: string; result?: boolean; card?: ChatMsg['card']; executedOn?: ChatMsg['executedOn']; turn: number }
  | { k: 'thought'; id: string; text: string; streaming: boolean; at: number; endAt?: number; turn: number }
  | { k: 'tool'; id: string; name: string; kind: ToolKind; title?: string; input?: unknown; status: 'running' | 'done' | 'failed' | 'stopped'; output?: string; diff?: DiffFile[]; exitCode?: number; locations?: { path: string; line?: number }[]; at: number; endAt?: number; turn: number }
  | { k: 'plan'; id: string; entries: PlanEntry[]; turn: number }
  | { k: 'approval'; id: string; callId?: string; action: string; detail?: string; options: ApprovalOption[]; requestKind?: string; state: 'pending' | ApprovalDecision | 'expired'; at: number; turn: number }
  | { k: 'question'; id: string; questions: AgentQuestion[]; answers?: Record<string, string>; expired?: boolean; at: number; turn: number }
  | { k: 'compaction'; id: string; status: 'started' | 'done'; at: number }
  | { k: 'notice'; id: string; tone: 'stopped' | 'error' | 'overflow'; text?: string; at: number }
  | AgentGroupNode

/** A sub-agent's work, shown under the tool row that spawned it (`parentCallId`) or at top level when the parent is unknown. */
export interface AgentGroupNode {
  k: 'agent'
  /** `agent:<agentPath joined by "/">`: stable across re-folds */
  id: string
  path: string[]
  name: string
  status: 'running' | 'done' | 'failed' | 'stopped'
  at: number
  endAt?: number
  /** root-level tool node this group hangs under (absent = top-level group) */
  parentCallId?: string
  nodes: TNode[]
  toolCount: number
  lastTool?: string
  summary?: string
}
export type ApprovalNode = Extract<TNode, { k: 'approval' }>
export type QuestionNode = Extract<TNode, { k: 'question' }>
export type ToolNode = Extract<TNode, { k: 'tool' }>

export interface Transcript {
  nodes: TNode[]
  /** Derived from `state` events when present, otherwise from turn.start/end + pending approvals/questions. */
  state: 'idle' | 'running' | 'waiting_user'
  turn: number
  usage?: { used: number; window?: number }
  pendingApproval?: ApprovalNode
  /** a pending request of a kind the web cannot answer (rendered as a generic "agent is waiting" card, never with invented options) */
  pendingUnknown?: ApprovalNode
  pendingQuestion?: QuestionNode
  lastAt: number
}

export const isProcessNode = (n: TNode): n is Extract<TNode, { k: 'thought' | 'tool' | 'plan' | 'agent' }> => n.k === 'thought' || n.k === 'tool' || n.k === 'plan' || n.k === 'agent'

const LANE_TYPES: ReadonlySet<string> = new Set(['text.delta', 'text.end', 'thought.delta', 'tool.start', 'tool.update', 'plan'])
const ROOT_ALWAYS: ReadonlySet<string> = new Set(['approval.request', 'approval.resolve', 'question.request', 'question.resolve', 'request.cancel'])
const laneKey = (p: readonly string[]): string => p.join('/')
/** Call id (as it appears in the parent lane) of the tool that spawned the sub-agent at `path`. Mirrors protocol `laneId`. */
export const parentCallIdOf = (path: readonly string[]): string => (path.length <= 1 ? path[0] ?? '' : `${laneKey(path.slice(0, -1))}#${path[path.length - 1]}`)

interface TaskInfo { taskId: string; description?: string; toolCallId?: string; childSessionId?: string; status?: string; ended?: 'completed' | 'failed' | 'stopped'; summary?: string }

function nameOfAgent(path: readonly string[], parent: ToolNode | undefined, task: TaskInfo | undefined): string {
  if (task?.description) return task.description
  if (parent?.input && typeof parent.input === 'string') {
    try { const j = JSON.parse(parent.input) as Record<string, unknown>; const d = j.description ?? j.subagent_type ?? j.name; if (typeof d === 'string' && d.trim()) return d.trim().slice(0, 80) } catch { /* not JSON */ }
  }
  if (parent?.title) return parent.title.split('\n')[0].slice(0, 80)
  return path[path.length - 1] ?? 'agent'
}

/** Fold an event list (oldest first) into display nodes. Pure: same events → same transcript. Sub-agent events become `agent` groups. */
export function foldEvents(events: AgentEvent[]): Transcript {
  if (events.some((e) => e.agentPath && e.agentPath.length > 0 || e.t === 'task.start')) return foldWithAgents(events)
  return foldFlat(events)
}

function foldWithAgents(events: AgentEvent[]): Transcript {
  const rootEvents: AgentEvent[] = []
  const laneEvents = new Map<string, { path: string[]; events: AgentEvent[] }>()
  const tasks = new Map<string, TaskInfo>()
  for (const ev of events) {
    const path = ev.agentPath
    if (ev.t === 'task.start') tasks.set(ev.taskId, { ...tasks.get(ev.taskId), taskId: ev.taskId, ...(ev.description ? { description: ev.description } : {}), ...(ev.toolCallId ? { toolCallId: ev.toolCallId } : {}), ...(ev.childSessionId ? { childSessionId: ev.childSessionId } : {}) })
    else if (ev.t === 'task.update') { const c = tasks.get(ev.taskId); if (c) tasks.set(ev.taskId, { ...c, ...(ev.status ? { status: ev.status } : {}), ...(ev.description ? { description: ev.description } : {}) }) }
    else if (ev.t === 'task.end') { const c = tasks.get(ev.taskId) ?? { taskId: ev.taskId }; tasks.set(ev.taskId, { ...c, ended: ev.status, ...(ev.summary ? { summary: ev.summary } : {}) }) }
    if (!path || path.length === 0) { rootEvents.push(ev); continue }
    if (ROOT_ALWAYS.has(ev.t) || (ev.t === 'state' && ev.state !== 'idle')) { rootEvents.push(ev); continue }   // a sub-agent's approval must still reach the dock (and make the session waiting_user); its 'idle' never ends the root
    if (!LANE_TYPES.has(ev.t)) continue                                  // sub-agent usage/state/turn bookkeeping never touches the root turn
    const k = laneKey(path); const l = laneEvents.get(k) ?? { path: [...path], events: [] }
    l.events.push(ev); laneEvents.set(k, l)
  }
  const root = foldFlat(rootEvents)
  const rootRunning = root.state !== 'idle'
  const taskFor = (path: string[], parentCallId: string): TaskInfo | undefined => {
    const leaf = path[path.length - 1]
    for (const t of tasks.values()) if ((t.toolCallId && t.toolCallId === parentCallId) || t.childSessionId === leaf || t.taskId === leaf) return t
    return undefined
  }
  const lanes = [...laneEvents.values()]
  const byKey = new Map(lanes.map((l) => [laneKey(l.path), l]))
  const children = new Map<string, typeof lanes>()
  const topLevel: typeof lanes = []
  for (const l of lanes) {
    const pk = laneKey(l.path.slice(0, -1))
    if (l.path.length > 1 && byKey.has(pk)) children.set(pk, [...(children.get(pk) ?? []), l]); else topLevel.push(l)
  }
  const insert = (nodes: TNode[], g: AgentGroupNode): void => {
    let idx = g.parentCallId ? nodes.findIndex((n) => n.k === 'tool' && n.id === g.parentCallId) : -1
    if (idx >= 0) { idx++; while (idx < nodes.length && nodes[idx].k === 'agent' && (nodes[idx] as AgentGroupNode).parentCallId === g.parentCallId) idx++; nodes.splice(idx, 0, g); return }
    const at = nodes.findIndex((n) => 'at' in n && n.at > g.at)
    nodes.splice(at < 0 ? nodes.length : at, 0, g)
  }
  const build = (l: { path: string[]; events: AgentEvent[] }, container: TNode[]): AgentGroupNode => {
    const inner = foldFlat(l.events.map((e) => { const { agentPath: _a, ...rest } = e; void _a; return rest as AgentEvent }))
    const pcid = parentCallIdOf(l.path)
    const task0 = taskFor(l.path, pcid)
    // codex-style: the child's lane key is its thread id; the spawning tool comes from task_started{toolCallId}
    const parentId = container.some((n) => n.k === 'tool' && n.id === pcid) ? pcid : task0?.toolCallId && container.some((n) => n.k === 'tool' && n.id === task0.toolCallId) ? task0.toolCallId : undefined
    const parent = parentId ? (container.find((n) => n.k === 'tool' && n.id === parentId) as ToolNode | undefined) : undefined
    const nodes = inner.nodes
    for (const c of children.get(laneKey(l.path)) ?? []) insert(nodes, build(c, nodes))
    const tools = nodes.filter((n): n is ToolNode => n.k === 'tool')
    const anyRunning = tools.some((n) => n.status === 'running')
    let status: AgentGroupNode['status']
    if (task0?.ended) status = task0.ended === 'completed' ? 'done' : task0.ended
    else if (parent && parent.status !== 'running') status = parent.status === 'done' ? 'done' : parent.status
    else status = anyRunning || rootRunning ? 'running' : 'done'
    if (status === 'running' && !rootRunning && !anyRunning && !parent) status = 'done'
    if (status !== 'running') for (const n of nodes) {
      if (n.k === 'assistant' && n.streaming) n.streaming = false
      if (n.k === 'thought' && n.streaming) { n.streaming = false; n.endAt = inner.lastAt }
      if (n.k === 'tool' && n.status === 'running') { n.status = status === 'done' ? 'done' : 'stopped'; n.endAt = inner.lastAt }
    }
    const last = tools[tools.length - 1]
    const at = l.events[0].at
    return { k: 'agent', id: `agent:${laneKey(l.path)}`, path: l.path, name: nameOfAgent(l.path, parent, task0), status, at, ...(status !== 'running' ? { endAt: inner.lastAt } : {}), ...(parentId ? { parentCallId: parentId } : {}), nodes, toolCount: tools.length, ...(last ? { lastTool: last.title ? `${last.name} ${last.title}`.slice(0, 120) : last.name } : {}), ...(task0?.summary ? { summary: task0.summary } : {}) }
  }
  for (const l of topLevel) insert(root.nodes, build(l, root.nodes))
  return root
}

function foldFlat(events: AgentEvent[]): Transcript {
  const nodes: TNode[] = []
  const index = new Map<string, TNode>()
  let turn = 0, running = false, explicit: Transcript['state'] | undefined, usage: Transcript['usage'], lastAt = 0
  const put = <T extends TNode>(n: T) => { nodes.push(n); index.set(`${n.k}:${n.id}`, n); return n }
  const get = <K extends TNode['k']>(k: K, id: string) => index.get(`${k}:${id}`) as Extract<TNode, { k: K }> | undefined
  const closeStreams = (at: number, stopped: boolean) => {
    for (const n of nodes) {
      if (n.k === 'assistant' && n.streaming) { n.streaming = false; if (stopped) n.stopped = true }
      if (n.k === 'thought' && n.streaming) { n.streaming = false; n.endAt = at }
      if (n.k === 'tool' && n.status === 'running') { n.status = stopped ? 'stopped' : 'failed'; n.endAt = at }
    }
  }
  const endThought = (at: number) => { for (const n of nodes) if (n.k === 'thought' && n.streaming) { n.streaming = false; n.endAt = at } }

  for (const ev of events) {
    lastAt = Math.max(lastAt, ev.at)
    switch (ev.t) {
      case 'user': put({ k: 'user', id: ev.id, text: ev.text, from: ev.from ?? 'you', attachments: ev.attachments, at: ev.at }); break
      case 'message':
        if (ev.role === 'user') put({ k: 'user', id: ev.id, text: ev.text, from: ev.from ?? 'you', at: ev.at })
        else put({ k: 'assistant', id: ev.id, text: ev.text, streaming: false, at: ev.at, agentId: ev.agentId, result: ev.result, card: ev.card, executedOn: ev.executedOn, turn })
        break
      case 'turn.start': turn = ev.turn; running = true; explicit = undefined; break
      case 'turn.end': {
        running = false; explicit = undefined
        closeStreams(ev.at, ev.reason === 'cancelled')
        for (const n of nodes) {
          if (n.k === 'approval' && n.state === 'pending') n.state = 'expired' // fail closed
          if (n.k === 'question' && !n.answers) n.expired = true
        }
        if (ev.reason === 'cancelled') put({ k: 'notice', id: `n_${nodes.length}`, tone: 'stopped', at: ev.at })
        if (ev.reason === 'error') put({ k: 'notice', id: `n_${nodes.length}`, tone: 'error', text: ev.error, at: ev.at })
        if (ev.reason === 'overflow') put({ k: 'notice', id: `n_${nodes.length}`, tone: 'overflow', at: ev.at })
        break
      }
      case 'text.delta': {
        endThought(ev.at)
        const n = get('assistant', ev.id) ?? put({ k: 'assistant', id: ev.id, text: '', streaming: true, at: ev.at, turn })
        n.text += ev.text; break
      }
      case 'text.end': { const n = get('assistant', ev.id); if (n) n.streaming = false; break }
      case 'thought.delta': {
        const n = get('thought', ev.id) ?? put({ k: 'thought', id: ev.id, text: '', streaming: true, at: ev.at, turn })
        n.text += ev.text; break
      }
      case 'tool.start': endThought(ev.at); put({ k: 'tool', id: ev.callId, name: ev.name, kind: ev.kind, title: ev.title, input: ev.input, status: 'running', locations: ev.locations, at: ev.at, turn }); break
      case 'tool.update': {
        const n = get('tool', ev.callId); if (!n) break
        if (ev.status) { n.status = ev.status; if (ev.status !== 'running') n.endAt = ev.at }
        if (ev.output !== undefined) n.output = ev.output
        if (ev.diff) n.diff = ev.diff
        if (ev.exitCode !== undefined) n.exitCode = ev.exitCode
        break
      }
      case 'plan': { const n = get('plan', 'plan'); if (n) n.entries = ev.entries; else put({ k: 'plan', id: 'plan', entries: ev.entries, turn }); break }
      case 'approval.request': endThought(ev.at); put({ k: 'approval', id: ev.requestId, callId: ev.callId, action: ev.action, detail: ev.detail, options: ev.options, ...(ev.requestKind ? { requestKind: ev.requestKind } : {}), state: 'pending', at: ev.at, turn }); break
      case 'approval.resolve': { const n = get('approval', ev.requestId); if (n) n.state = ev.decision; break }
      case 'question.request': endThought(ev.at); put({ k: 'question', id: ev.requestId, questions: ev.questions, at: ev.at, turn }); break
      case 'question.resolve': { const n = get('question', ev.requestId); if (n) n.answers = ev.answers; break }
      case 'usage': usage = { used: ev.used ?? usage?.used ?? 0, window: ev.window ?? usage?.window }; break
      case 'compaction': put({ k: 'compaction', id: `c_${nodes.length}`, status: ev.status, at: ev.at }); break
      case 'state': explicit = ev.state; break
      case 'result': { const n = get('assistant', ev.messageId); if (n) n.result = ev.on; break }
    }
  }
  const pendingApproval = [...nodes].reverse().find((n): n is ApprovalNode => n.k === 'approval' && n.state === 'pending' && n.requestKind !== 'unknown')
  const pendingUnknown = [...nodes].reverse().find((n): n is ApprovalNode => n.k === 'approval' && n.state === 'pending' && n.requestKind === 'unknown')
  const pendingQuestion = [...nodes].reverse().find((n): n is QuestionNode => n.k === 'question' && !n.answers && !n.expired)
  const state = explicit ?? (pendingApproval || pendingQuestion ? 'waiting_user' : running ? 'running' : 'idle')
  return { nodes, state, turn, usage, pendingApproval, pendingUnknown, pendingQuestion, lastAt }
}

/** Append for storage: consecutive deltas for the same id are merged so persisted logs stay small. */
export function appendEvent(list: AgentEvent[], ev: AgentEvent): AgentEvent[] {
  const last = list[list.length - 1]
  if (last && (ev.t === 'text.delta' || ev.t === 'thought.delta') && last.t === ev.t && last.id === ev.id) {
    return [...list.slice(0, -1), { ...last, text: last.text + ev.text, at: ev.at } as AgentEvent]
  }
  return [...list, ev]
}

/** A run that was interrupted by a reload has no process behind it any more: close it so the UI is not stuck "running". */
export function sealInterrupted(list: AgentEvent[]): AgentEvent[] {
  const t = foldEvents(list)
  if (t.state === 'idle' && !list.some((e) => e.t === 'turn.start')) return list
  const open = list.reduce((s, e) => (e.t === 'turn.start' ? s + 1 : e.t === 'turn.end' ? s - 1 : s), 0)
  return open > 0 ? [...list, { t: 'turn.end', turn: t.turn, reason: 'cancelled', at: t.lastAt || Date.now() }] : list
}

/** Existing store ChatMsg rows → events, so seeded demo history renders through the same assembler. */
export function chatToEvents(msgs: ChatMsg[]): AgentEvent[] {
  return msgs.map((m) => ({ t: 'message', id: m.id, role: m.role, text: m.text, agentId: m.agentId, from: m.from, result: m.result, card: m.card, executedOn: m.executedOn, at: new Date(m.at).getTime() || 0 }))
}

/** Rough token estimate (≈3.5 chars/token) used by the context meter when the adapter reports no `usage`. */
export function estimateTokens(nodes: TNode[]): number {
  let chars = 0
  for (const n of nodes) {
    if (n.k === 'user' || n.k === 'assistant' || n.k === 'thought') chars += n.text.length
    else if (n.k === 'tool') chars += (n.output?.length ?? 0) + (n.title?.length ?? 0) + (n.diff ?? []).reduce((s, d) => s + d.newText.length, 0)
  }
  return Math.round(chars / 3.5)
}
