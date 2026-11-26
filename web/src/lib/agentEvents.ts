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
import { classifyTool, deriveDiffs, deriveTodos, formatAgentName, type ToolSemantic, type DerivedTodo } from '../../../packages/protocol/src/tool-semantics'

export type ToolKind = 'read' | 'edit' | 'run' | 'search' | 'web' | 'other'
export type ApprovalDecision = 'allow_once' | 'allow_always' | 'deny'
export interface DiffFile { path: string; oldText: string | null; newText: string }
export interface UserAttachment { id: string; name: string; kind: 'image' | 'file' | 'paste'; size?: number; preview?: string; content?: string }
export interface AgentQuestion { id: string; text: string; options: { id: string; label: string; hint?: string }[]; multi?: boolean; allowOther?: boolean; secret?: boolean }
export interface PlanEntry { text: string; status: 'pending' | 'running' | 'done' }
export interface ApprovalOption { id: string; kind: ApprovalDecision; name: string }

export type AgentEvent = { at: number; seq?: number; /** sub-agent lineage; absent/empty = root agent */ agentPath?: string[] } & (
  | { t:'doc.write'; path:string; revision:number; changesetId:string; change:'create'|'update'|'delete'|'revert'; /** writer label: `agent:<device>` / `vault-files` = observer mirror (hidden), anything else = explicit receipt */ session?:string }
  | { t: 'user'; id: string; text: string; from?: 'you' | 'chief'; attachments?: UserAttachment[]; origin?: { kind: 'user' | 'automation'; source?: string } }
  | { t: 'message'; id: string; role: 'user' | 'agent'; text: string; agentId?: string; from?: 'you' | 'chief'; result?: boolean; card?: ChatMsg['card']; executedOn?: ChatMsg['executedOn'] }
  | { t: 'turn.start'; turn: number }
  | { t: 'turn.end'; turn: number; reason: 'done' | 'cancelled' | 'error' | 'overflow'; error?: string }
  | { t: 'text.delta'; id: string; text: string }
  | { t: 'text.end'; id: string }
  | { t: 'thought.delta'; id: string; text: string }
  | { t: 'tool.start'; callId: string; name: string; kind: ToolKind; title?: string; input?: unknown; locations?: { path: string; line?: number }[] }
  | { t: 'tool.update'; callId: string; status?: 'running' | 'done' | 'failed'; output?: string; diff?: DiffFile[]; exitCode?: number; input?:unknown; inputPartial?:boolean }
  | { t: 'plan'; entries: PlanEntry[] }
  | { t: 'approval.request'; requestId: string; callId?: string; action: string; detail?: string; options: ApprovalOption[]; /** protocol request kind; 'unknown' = a request type the web cannot answer */ requestKind?: string }
  | { t: 'approval.resolve'; requestId: string; decision: ApprovalDecision }
  | { t: 'question.request'; requestId: string; questions: AgentQuestion[]; persistent?: boolean }
  | { t: 'question.resolve'; requestId: string; answers: Record<string, string> }
  | { t: 'usage'; used?: number; window?: number; tokens?: { input: number; output: number } }
  | { t: 'compaction'; status: 'started' | 'done' | 'failed' | 'cancelled' }
  | { t: 'notice'; tone: 'info' | 'warn' | 'error' | 'stopped' | 'overflow'; text?: string; code?: string }
  | { t: 'retry'; attempt: number; maxAttempts?: number; delayMs?: number; reason?: string }
  | { t: 'info'; model?: string; effort?: string; serviceTier?: string; goal?: Record<string, unknown> | null }
  | { t: 'input.state'; inputId?: string; requestId?: string; state: 'queued' | 'handled' | 'dropped' | 'withdrawn'; reason?: string }
  | { t: 'state'; state: 'running' | 'waiting_user' | 'idle' }
  /** Not a turn state: the hub/device parked the session (queued = waiting for the device, archived = closed). */
  | { t: 'session.state'; state: 'queued' | 'archived' }
  | { t: 'result'; messageId: string; on: boolean }
  | { t: 'agent.link'; parent: string; child: string; via: string }
  | { t: 'task.start'; taskId: string; taskType?: string; description?: string; toolCallId?: string; childSessionId?: string; background?: boolean; model?: string; effort?: string; cwd?: string }
  | { t: 'task.update'; taskId: string; status?: string; description?: string; error?: string; model?: string; effort?: string; cwd?: string }
  | { t: 'task.end'; taskId: string; status: 'completed' | 'failed' | 'stopped'; summary?: string }
  | { t: 'request.cancel'; requestId: string }
)

export type TNode =
  | { k:'doc'; id:string; path:string; revision:number; changesetId:string; change:'create'|'update'|'delete'|'revert'; at:number }
  | { k: 'user'; id: string; text: string; from: 'you' | 'chief'; attachments?: UserAttachment[]; at: number }
  /** A hub/runtime injection (wake batch, agent message, sub-agent settlement) — activity, not the human's own words. */
  | { k: 'hub'; id: string; text: string; source?: string; at: number; turn: number }
  | { k: 'assistant'; id: string; text: string; streaming: boolean; stopped?: boolean; at: number; agentId?: string; result?: boolean; card?: ChatMsg['card']; executedOn?: ChatMsg['executedOn']; turn: number }
  | { k: 'thought'; id: string; text: string; streaming: boolean; at: number; endAt?: number; turn: number }
  | { k: 'tool'; id: string; name: string; kind: ToolKind; title?: string; input?: unknown; status: 'running' | 'done' | 'failed' | 'stopped'; output?: string; diff?: DiffFile[]; exitCode?: number; locations?: { path: string; line?: number }[]; at: number; endAt?: number; turn: number; /** args are still streaming (string, may be invalid JSON) */ inputPartial?: boolean }
  | { k: 'plan'; id: string; entries: PlanEntry[]; turn: number }
  | { k: 'approval'; id: string; callId?: string; action: string; detail?: string; options: ApprovalOption[]; requestKind?: string; state: 'pending' | ApprovalDecision | 'expired'; at: number; turn: number }
  | { k: 'question'; id: string; questions: AgentQuestion[]; answers?: Record<string, string>; expired?: boolean; persistent?: boolean; at: number; turn: number }
  | { k: 'compaction'; id: string; status: 'started' | 'done' | 'failed' | 'cancelled'; at: number }
  | { k: 'notice'; id: string; tone: 'info' | 'warn' | 'stopped' | 'error' | 'overflow'; text?: string; at: number }
  | { k: 'retry'; id: string; attempt: number; maxAttempts?: number; delayMs?: number; reason?: string; at: number }
  | { k: 'info'; id: string; model?: string; effort?: string; serviceTier?: string; goal?: Record<string, unknown> | null; at: number }
  /** A queued input was handled/dropped: a light status line, never a silent drop. */
  | { k: 'input'; id: string; state: 'queued' | 'handled' | 'dropped' | 'withdrawn'; reason?: string; at: number }
  /** The session itself was parked or archived (hub `session.state`, not a turn state). */
  | { k: 'session'; id: string; state: 'queued' | 'archived'; at: number }
  /** An event kind this build does not know yet: shown as one grey line, never dropped. */
  | { k: 'unknown'; id: string; name: string; data?: unknown; at: number }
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
  model?: string
  effort?: string
  cwd?: string
}
export type ApprovalNode = Extract<TNode, { k: 'approval' }>
export type QuestionNode = Extract<TNode, { k: 'question' }>
export type ToolNode = Extract<TNode, { k: 'tool' }>

export interface Transcript {
  nodes: TNode[]
  /** Root turn chrome. Native lifecycle times, never inferred from render time. */
  turns: Record<number, { startedAt: number; endedAt?: number; reason?: 'done' | 'cancelled' | 'error' | 'overflow'; tokens?: number }>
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

/**
 * Runtime bookkeeping that older histories persisted as one notice per native event (DSH plugin events such as
 * `approval/policy`, `sandbox/mode`, `step/start`, `agent/inbox/spliced`; ACP session updates we do not map).
 * Their user-visible effects arrive as real events, so these rows are noise in the transcript: hide them instead of
 * rendering "runtime event: …" lines (new sessions no longer produce them at all — see agents/runtime/projector.mjs).
 */
export const QUIET_RUNTIME_NOTICE_CODES: ReadonlySet<string> = new Set(['E_DSH_UNKNOWN_EVENT', 'E_ACP_UNKNOWN_UPDATE'])

/**
 * The assistant node that owns a turn's footer (token count, time, "mark as result") — i.e. the turn's FINAL answer.
 *
 * An agent narrates before it acts: "I'll create a temp file, read it, modify it…" then runs tools, then answers. That interim
 * sentence must NOT be rendered as the answer (it used to get the footer the moment its text stopped streaming, so the user
 * saw tokens/time under a sentence while tools kept running). A node qualifies only when:
 *   - its text is non-empty and it is an `assistant` node;
 *   - no process step (tool / thought / plan / sub-agent group) appears after it in the same turn;
 *   - the turn has finished (`turn.end` seen). History without lifecycle events (loaded ChatMsg) counts as finished.
 * Sub-agent groups carry no `turn`; they are attributed to the turn of the node before them (they hang under that tool row).
 */
export function finalAnswerIds(nodes: TNode[], turns: Transcript['turns'] = {}): Map<number, string> {
  const finished = (turn: number): boolean => { const m = turns[turn]; return m === undefined || m.endedAt !== undefined }
  const turnAt: number[] = []
  let current = 0
  for (const n of nodes) {
    if ('turn' in n && typeof (n as { turn?: unknown }).turn === 'number') current = (n as { turn: number }).turn
    turnAt.push(current)
  }
  const blocked = new Set<number>()
  const out = new Map<number, string>()
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]!, turn = turnAt[i]!
    if (isProcessNode(n)) { blocked.add(turn); continue }
    if (n.k === 'assistant' && n.text.trim()) {
      if (!blocked.has(turn) && !out.has(turn) && finished(turn)) out.set(turn, n.id)
      blocked.add(turn)          // an earlier sentence of the same turn is commentary, never the answer
    }
  }
  return out
}

/** Events a sub-agent lane owns. Notices / retries / compaction / usage / queued-input state inside a lane are the
 *  sub-agent's own story: they must render inside its group instead of being dropped (a child's error used to vanish). */
const LANE_TYPES: ReadonlySet<string> = new Set(['text.delta', 'text.end', 'thought.delta', 'tool.start', 'tool.update', 'plan', 'notice', 'retry', 'compaction', 'usage', 'input.state'])
const ROOT_ALWAYS: ReadonlySet<string> = new Set(['approval.request', 'approval.resolve', 'question.request', 'question.resolve', 'request.cancel'])
const laneKey = (p: readonly string[]): string => p.join('/')
/** Call id (as it appears in the parent lane) of the tool that spawned the sub-agent at `path`. Mirrors protocol `laneId`. */
export const parentCallIdOf = (path: readonly string[]): string => (path.length <= 1 ? path[0] ?? '' : `${laneKey(path.slice(0, -1))}#${path[path.length - 1]}`)

interface TaskInfo { taskId: string; description?: string; toolCallId?: string; childSessionId?: string; status?: string; ended?: 'completed' | 'failed' | 'stopped'; summary?: string; at?:number; background?:boolean; model?: string; effort?: string; cwd?: string }

function nameOfAgent(path: readonly string[], parent: ToolNode | undefined, task: TaskInfo | undefined): string {
  if (task?.description) return formatAgentName(task.description) ?? task.description
  if (parent?.input && typeof parent.input === 'string') {
    try { const j = JSON.parse(parent.input) as Record<string, unknown>; const d = j.description ?? j.subagent_type ?? j.name; if (typeof d === 'string' && d.trim()) return (formatAgentName(d) ?? d).slice(0, 80) } catch { /* not JSON */ }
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
    if (ev.t === 'task.start') tasks.set(ev.taskId, { ...tasks.get(ev.taskId), taskId: ev.taskId, at:ev.at, background:ev.background, ...(ev.model ? { model: ev.model } : {}), ...(ev.effort ? { effort: ev.effort } : {}), ...(ev.cwd ? { cwd: ev.cwd } : {}), ...(ev.description ? { description: ev.description } : {}), ...(ev.toolCallId ? { toolCallId: ev.toolCallId } : {}), ...(ev.childSessionId ? { childSessionId: ev.childSessionId } : {}) })
    else if (ev.t === 'task.update') { const c = tasks.get(ev.taskId); if (c) tasks.set(ev.taskId, { ...c, ...(ev.model ? { model: ev.model } : {}), ...(ev.effort ? { effort: ev.effort } : {}), ...(ev.cwd ? { cwd: ev.cwd } : {}), ...(ev.status ? { status: ev.status } : {}), ...(ev.description ? { description: ev.description } : {}) }) }
    else if (ev.t === 'task.end') { const c = tasks.get(ev.taskId) ?? { taskId: ev.taskId }; tasks.set(ev.taskId, { ...c, ended: ev.status, ...(ev.summary ? { summary: ev.summary } : {}) }) }
    if (ev.t === 'agent.link') continue                                                     // `session_linked`: the child lane's group is the visible form
    if (ev.t === 'task.start' || ev.t === 'task.update' || ev.t === 'task.end') continue     // folded into `tasks` above; never a root display node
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
  // Background dispatches are visible immediately, before their first token.
  for(const task of tasks.values())if(task.childSessionId&&!lanes.some(l=>l.path.at(-1)===task.childSessionId))lanes.push({path:[task.childSessionId],events:[]})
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
    else if(task0?.background) status='running'
    else if (parent && parent.status !== 'running') status = parent.status === 'done' ? 'done' : parent.status
    else status = anyRunning || rootRunning ? 'running' : 'done'
    if (status === 'running' && !rootRunning && !anyRunning && !parent && !task0?.background) status = 'done'
    if (status !== 'running') for (const n of nodes) {
      if (n.k === 'assistant' && n.streaming) n.streaming = false
      if (n.k === 'thought' && n.streaming) { n.streaming = false; n.endAt = inner.lastAt }
      if (n.k === 'tool' && n.status === 'running') { n.status = status === 'done' ? 'done' : 'stopped'; n.endAt = inner.lastAt }
    }
    const last = tools[tools.length - 1]
    const at = l.events[0]?.at ?? task0?.at ?? 0
    return { k: 'agent', id: `agent:${laneKey(l.path)}`, path: l.path, name: nameOfAgent(l.path, parent, task0), status, at, ...(status !== 'running' ? { endAt: inner.lastAt } : {}), ...(parentId ? { parentCallId: parentId } : {}), nodes, toolCount: tools.length, ...(last ? { lastTool: last.title ? `${last.name} ${last.title}`.slice(0, 120) : last.name } : {}), ...(task0?.summary ? { summary: task0.summary } : {}), ...(task0?.model ? { model: task0.model } : {}), ...(task0?.effort ? { effort: task0.effort } : {}), ...(task0?.cwd ? { cwd: task0.cwd } : {}) }
  }
  for (const l of topLevel) insert(root.nodes, build(l, root.nodes))
  return root
}

function foldFlat(events: AgentEvent[]): Transcript {
  const nodes: TNode[] = []
  const turns: Transcript['turns'] = {}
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
  // Per-turn streams: native ids may repeat across turns, so the lookup key is `(turn, native id)`; the first use of a taken
  // native id in a later turn gets a scoped node id (`<id>#t<turn>#<n>`) that stable across the turn's deltas.
  const textNodes = new Map<string, Extract<TNode, { k: 'assistant' }>>()
  const thoughtNodes = new Map<string, Extract<TNode, { k: 'thought' }>>()
  const assistantFor = (nativeId: string, turnNo: number, at: number) => {
    const key = `${turnNo}\u0000${nativeId}`
    const hit = textNodes.get(key)
    if (hit !== undefined) return hit
    const free = get('assistant', nativeId) === undefined
    const n = put({ k: 'assistant', id: free ? nativeId : `${nativeId}#t${turnNo}#${nodes.length}`, text: '', streaming: true, at, turn: turnNo })
    textNodes.set(key, n); return n
  }
  const thoughtFor = (nativeId: string, turnNo: number, at: number) => {
    const key = `${turnNo}\u0000${nativeId}`
    const hit = thoughtNodes.get(key)
    if (hit !== undefined) return hit
    const free = get('thought', nativeId) === undefined
    const n = put({ k: 'thought', id: free ? nativeId : `${nativeId}#t${turnNo}#${nodes.length}`, text: '', streaming: true, at, turn: turnNo })
    thoughtNodes.set(key, n); return n
  }

  for (const ev of events) {
    // Daily-digest input is an automation message from the bridge, not the user's words. Keep it out of the transcript;
    // the Chief's normal assistant reply after it is the completion notice the user sees.
    const dailyHidden = (ev.t === 'user' && ev.origin?.source === 'anywhere-daily-digest') ||
      ((ev.t === 'user' || ev.t === 'message') && typeof ev.text === 'string' && ev.text.startsWith('[Anywhere daily digest]'))
    if (dailyHidden) continue
    lastAt = Math.max(lastAt, ev.at)
    switch (ev.t) {
      case 'doc.write': {
        // Owner rule 2026-11-23: native file edits mirrored by the vault observer belong to the document revision history,
        // not the conversation. Only explicit doc tools/commits produce a chat receipt.
        const writer = ev.session ?? ''
        if (writer.startsWith('agent:') || writer === 'vault-files') break
        put({k:'doc',id:`doc:${ev.seq??ev.changesetId+':'+ev.path}`,path:ev.path,revision:ev.revision,changesetId:ev.changesetId,change:ev.change,at:ev.at})
        break
      }
      case 'user': {
        // Who spoke: a Chief-sent message is `{kind:'automation', source:'chief'}` yet is still conversation (a bubble
        // labelled "Chief →"). Other automation (hub wake batches, bot/runtime injections) is activity, not speech.
        const fromChief = ev.from === 'chief' || ev.origin?.source === 'chief'
        if (ev.origin?.kind === 'automation' && !fromChief) put({ k: 'hub', id: ev.id, text: ev.text, ...(ev.origin.source ? { source: ev.origin.source } : {}), at: ev.at, turn })
        else put({ k: 'user', id: ev.id, text: ev.text, from: fromChief ? 'chief' : 'you', attachments: ev.attachments, at: ev.at })
        break
      }
      case 'message':
        if (ev.role === 'user') put({ k: 'user', id: ev.id, text: ev.text, from: ev.from ?? 'you', at: ev.at })
        else put({ k: 'assistant', id: ev.id, text: ev.text, streaming: false, at: ev.at, agentId: ev.agentId, result: ev.result, card: ev.card, executedOn: ev.executedOn, turn })
        break
      case 'turn.start': turn = ev.turn; running = true; explicit = undefined; turns[turn] = { startedAt: ev.at }; break
      case 'turn.end': {
        // The device digest ordinal can be zero-based while the web's inferred
        // display turn is one-based. Close the active display turn.
        turns[turn] = { ...(turns[turn] ?? { startedAt: ev.at }), endedAt: ev.at, reason: ev.reason }
        running = false; explicit = undefined
        closeStreams(ev.at, ev.reason === 'cancelled')
        for (const n of nodes) {
          if (n.k === 'approval' && n.state === 'pending') n.state = 'expired' // fail closed
          if (n.k === 'question' && !n.answers && !n.persistent) n.expired = true
        }
        if (ev.reason === 'cancelled') put({ k: 'notice', id: `n_${nodes.length}`, tone: 'stopped', at: ev.at })
        if (ev.reason === 'error') put({ k: 'notice', id: `n_${nodes.length}`, tone: 'error', text: ev.error, at: ev.at })
        if (ev.reason === 'overflow') put({ k: 'notice', id: `n_${nodes.length}`, tone: 'overflow', at: ev.at })
        break
      }
      case 'text.delta': {
        endThought(ev.at)
        // A runtime may reuse a native message/attempt id in a later turn (DSH attempt ids restart per turn). Reusing the
        // earlier node would append the new answer to an old message far above, so each turn gets its own node keyed by
        // (turn, native id) and the text stays where it was said.
        const n = assistantFor(ev.id, turn, ev.at)
        n.text += ev.text; break
      }
      case 'text.end': {
        // Close every stream that carries this native id, including turn-scoped copies (`<id>#t<turn>#<n>`).
        for (const n of nodes) if (n.k === 'assistant' && n.streaming && (n.id === ev.id || n.id.startsWith(ev.id + '#'))) n.streaming = false
        break
      }
      case 'thought.delta': {
        const n = thoughtFor(ev.id, turn, ev.at)
        n.text += ev.text; break
      }
      case 'tool.start': endThought(ev.at); put({ k: 'tool', id: ev.callId, name: ev.name, kind: ev.kind, title: ev.title, input: ev.input, status: 'running', locations: ev.locations, at: ev.at, turn }); break
      case 'tool.update': {
        const n = get('tool', ev.callId); if (!n) break
        if (ev.status) { n.status = ev.status; if (ev.status !== 'running') n.endAt = ev.at }
        if (ev.output !== undefined) n.output = ev.output
        if (ev.input !== undefined) n.input = ev.input
        if (ev.inputPartial !== undefined) n.inputPartial = ev.inputPartial
        if (ev.diff) n.diff = ev.diff
        if (ev.exitCode !== undefined) n.exitCode = ev.exitCode
        break
      }
      case 'plan': { const n = get('plan', 'plan'); if (n) n.entries = ev.entries; else put({ k: 'plan', id: 'plan', entries: ev.entries, turn }); break }
      case 'approval.request': endThought(ev.at); put({ k: 'approval', id: ev.requestId, callId: ev.callId, action: ev.action, detail: ev.detail, options: ev.options, ...(ev.requestKind ? { requestKind: ev.requestKind } : {}), state: 'pending', at: ev.at, turn }); break
      case 'approval.resolve': { const n = get('approval', ev.requestId); if (n) n.state = ev.decision; break }
      case 'question.request': endThought(ev.at); put({ k: 'question', id: ev.requestId, questions: ev.questions, ...(ev.persistent ? { persistent: true } : {}), at: ev.at, turn }); break
      case 'question.resolve': { const n = get('question', ev.requestId); if (n) n.answers = ev.answers; break }
      case 'request.cancel': {
        const q = get('question', ev.requestId); if (q) q.expired = true
        const a = get('approval', ev.requestId); if (a) a.state = 'expired'
        explicit = undefined
        break
      }
      case 'usage': usage = { used: ev.used ?? usage?.used ?? 0, window: ev.window ?? usage?.window }; if (turns[turn] && ev.tokens) turns[turn]!.tokens=ev.tokens.input+ev.tokens.output; break
      case 'compaction': put({ k: 'compaction', id: `c_${nodes.length}`, status: ev.status, at: ev.at }); break
      case 'notice':
        // Bookkeeping notices stay out of the conversation (see QUIET_RUNTIME_NOTICE_CODES).
        if (ev.code !== undefined && QUIET_RUNTIME_NOTICE_CODES.has(ev.code)) break
        put({ k: 'notice', id: `notice_${ev.seq ?? nodes.length}`, tone: ev.tone, text: ev.text ?? ev.code, at: ev.at }); break
      case 'retry': put({ k: 'retry', id: `retry_${ev.seq ?? nodes.length}`, attempt: ev.attempt, maxAttempts: ev.maxAttempts, delayMs: ev.delayMs, reason: ev.reason, at: ev.at }); break
      case 'info':
        // Model/effort/serviceTier AND goal updates both land in the log (a goal change used to be dropped here).
        if (ev.model || ev.effort || ev.serviceTier || ev.goal) put({ k: 'info', id: `info_${ev.seq ?? nodes.length}`, model: ev.model, effort: ev.effort, serviceTier: ev.serviceTier, ...(ev.goal !== undefined ? { goal: ev.goal } : {}), at: ev.at })
        break
      case 'input.state':
        put({ k: 'input', id: `input_${ev.inputId ?? ev.requestId ?? nodes.length}_${nodes.length}`, state: ev.state, ...(ev.reason ? { reason: ev.reason } : {}), at: ev.at })
        break
      case 'session.state':
        put({ k: 'session', id: `session_${ev.state}_${nodes.length}`, state: ev.state, at: ev.at })
        if (ev.state === 'archived') { explicit = 'idle'; closeStreams(ev.at, false) }
        break
      // Parent/child linkage and task bookkeeping are carried by the sub-agent groups (`foldWithAgents`); they never
      // become a root row of their own. Listing them explicitly keeps them out of the unknown fallback below.
      case 'agent.link': break
      case 'task.start': case 'task.update': case 'task.end': break
      case 'state': explicit = ev.state; break
      case 'result': { const n = get('assistant', ev.messageId); if (n) n.result = ev.on; break }
      default: {
        // Forward-compatible fallback (DSH `fallback.ts`): an event kind this build does not know is shown, never dropped.
        const raw = ev as unknown as { t: string; name?: string; at?: number; seq?: number }
        put({ k: 'unknown', id: `unknown_${raw.seq ?? nodes.length}`, name: raw.name ?? raw.t, data: raw, at: raw.at ?? lastAt })
        break
      }
    }
  }
  const pendingApproval = [...nodes].reverse().find((n): n is ApprovalNode => n.k === 'approval' && n.state === 'pending' && n.requestKind !== 'unknown')
  const pendingUnknown = [...nodes].reverse().find((n): n is ApprovalNode => n.k === 'approval' && n.state === 'pending' && n.requestKind === 'unknown')
  const pendingQuestion = [...nodes].reverse().find((n): n is QuestionNode => n.k === 'question' && !n.answers && !n.expired)
  const state = explicit ?? (pendingApproval || pendingQuestion ? 'waiting_user' : running ? 'running' : 'idle')
  return { nodes, turns, state, turn, usage, pendingApproval, pendingUnknown, pendingQuestion, lastAt }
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
/**
 * Legacy sessions started by the Chief stored their kickoff message without per-message provenance (origin was `user`
 * before deliveries carried it). The FIRST user message of a `startedBy:'chief'` session is that kickoff: label it as the
 * Chief's so it reads as a "Chief →" bubble instead of the owner's own message. Later human replies stay the owner's.
 */
export function markChiefKickoff(nodes: TNode[], startedBy?: string): TNode[] {
  if (startedBy !== 'chief') return nodes
  const at = nodes.findIndex((n) => n.k === 'user')
  if (at < 0) return nodes
  const first = nodes[at]!
  if (first.k !== 'user' || first.from === 'chief') return nodes
  return nodes.map((n, i) => (i === at && n.k === 'user' ? { ...n, from: 'chief' as const } : n))
}

export function chatToEvents(msgs: ChatMsg[]): AgentEvent[] {
  return msgs.map((m) => ({ t: 'message', id: m.id, role: m.role, text: m.text, agentId: m.agentId, from: m.from, result: m.result, card: m.card, executedOn: m.executedOn, at: new Date(m.at).getTime() || 0 }))
}

/* ---------- tool arguments: one place that turns `input` into fields ----------
 * The hub bridge parses tool arguments into objects (`packages/protocol/src/web-bridge.ts` `parseToolInput`): a literal `{}`
 * means "no arguments". Older logs / adapters still carry the raw JSON string, and while `tool_call_input_delta` streams the
 * arguments are a *partial* string that may not parse yet — all three cases are handled here so the row never prints `{}`.
 */
export interface ToolArgsView { args?: Record<string, unknown>; raw?: string; partial: boolean }

export function toolArgsView(input: unknown, partial = false): ToolArgsView {
  if (typeof input === 'string') {
    const text = input.trim()
    if (!text) return { partial }
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length) return { args: parsed as Record<string, unknown>, partial }
      return { partial }                                        // `{}` / `null`: no arguments, not an empty tree
    } catch { return { raw: input, partial: true } }            // streaming partial: show as text
  }
  if (input && typeof input === 'object') {
    if (Array.isArray(input)) return { args: { items: input }, partial }
    return Object.keys(input).length ? { args: input as Record<string, unknown>, partial } : { partial }
  }
  return { partial }
}

export const toolArgsOf = (n: ToolNode): ToolArgsView => toolArgsView(n.input, n.inputPartial)

/** First non-empty string among `keys` in the parsed arguments (e.g. `command`/`cmd`). Falls back to unparsed raw text. */
export function toolField(n: ToolNode, ...keys: string[]): string | undefined {
  const v = toolArgsOf(n)
  if (v.args) for (const k of keys) { const x = v.args[k]; if (typeof x === 'string' && x.trim()) return x }
  if (v.raw && !n.inputPartial) return v.raw
  return undefined
}

/** True when there is a real argument object to show as a tree (never for `{}` or a partial string). */
export const toolHasArgs = (n: ToolNode): boolean => toolArgsOf(n).args !== undefined

/** Rough token estimate (≈3.5 chars/token) used by the context meter when the adapter reports no `usage`. */
export function estimateTokens(nodes: TNode[]): number {
  let chars = 0
  for (const n of nodes) {
    if (n.k === 'user' || n.k === 'assistant' || n.k === 'thought') chars += n.text.length
    else if (n.k === 'tool') chars += (n.output?.length ?? 0) + (n.title?.length ?? 0) + (n.diff ?? []).reduce((s, d) => s + d.newText.length, 0)
  }
  return Math.round(chars / 3.5)
}

/** What this tool call IS (category, target, intent label). Pure; derived from name + args, never from display text. */
export function toolSemantic(n: ToolNode): ToolSemantic {
  return classifyTool(n.name, n.input, { hintKind: n.kind }, n.locations)
}

/** Diff for the row: the runtime's own when it sent one, else derived from the call's arguments (Claude Edit/MultiEdit/Write). */
export function toolDiffs(n: ToolNode): DiffFile[] {
  if (n.diff?.length) return n.diff
  if (n.inputPartial) return []
  return deriveDiffs(n.name, n.input)
}
export function toolTodos(n: ToolNode): DerivedTodo[] { return n.inputPartial ? [] : deriveTodos(n.name, n.input) }
