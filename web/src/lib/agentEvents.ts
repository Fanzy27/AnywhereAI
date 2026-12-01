/**
 * Unified agent event model + incremental transcript assembler.
 *
 * Shape follows platform/docs/agent-chat-reference.md §5 (AgentEvent), itself modelled on DSH's session events
 * (deepseek-harness, MIT) and DS-Bot's mobile API (Apache-2.0). A real adapter (Claude Code / ACP / Codex / DSH)
 * emits `AgentEvent`s; `TranscriptFolder` folds them incrementally in O(1) per tail delta with Copy-on-Write node
 * snapshots so untouched `TNode`s keep strict `===` identity across streaming frames (`React.memo` skips 99% of rows).
 * `foldEvents(events)` remains pure and delegates to `TranscriptFolder`.
 */
import type { ChatMsg } from '../data/types'
import type { AgentModeDecl, BackgroundTaskSummary, SlashCommandDecl, TurnTrigger, TurnYieldMode, WorkingMode } from './api/protocol'
import { classifyTool, deriveDiffs, deriveTodos, formatAgentName, type ToolSemantic, type DerivedTodo } from '../../../packages/protocol/src/tool-semantics.ts'

export type ToolKind = 'read' | 'edit' | 'run' | 'search' | 'web' | 'other'
export type ApprovalDecision = 'allow_once' | 'allow_always' | 'deny'
export interface DiffFile { path: string; oldText: string | null; newText: string }
export interface UserAttachment {
  id: string
  name: string
  kind: 'image' | 'file' | 'paste'
  mediaType?: string
  size?: number
  ref?: string
  preview?: string
  content?: string
  status?: 'uploading' | 'ready' | 'error'
  progress?: number
  error?: string
}
export interface AgentQuestion { id: string; text: string; options: { id: string; label: string; hint?: string }[]; multi?: boolean; allowOther?: boolean; secret?: boolean }
export interface PlanEntry { text: string; status: 'pending' | 'running' | 'done' }
export interface ApprovalOption { id: string; kind: ApprovalDecision; name: string }

export type AgentEvent = { at: number; seq?: number; /** sub-agent lineage; absent/empty = root agent */ agentPath?: string[] } & (
  | { t:'doc.write'; path:string; revision:number; changesetId:string; change:'create'|'update'|'delete'|'revert'; /** writer label: `agent:<device>` / `vault-files` = observer mirror (hidden), anything else = explicit receipt */ session?:string }
  | { t: 'user'; id: string; text: string; from?: 'you' | 'chief' | 'project_bot'; attachments?: UserAttachment[]; origin?: { kind: 'user' | 'automation'; source?: string } }
  | { t: 'message'; id: string; role: 'user' | 'agent'; text: string; agentId?: string; from?: 'you' | 'chief' | 'project_bot'; result?: boolean; card?: ChatMsg['card']; executedOn?: ChatMsg['executedOn'] }
  | { t: 'turn.start'; turn: number; trigger?: TurnTrigger }
  | { t: 'turn.yield'; turn: number; mode: TurnYieldMode; activeTasks?: number }
  | { t: 'turn.end'; turn: number; reason: 'done' | 'cancelled' | 'error' | 'overflow'; error?: string }
  | { t: 'text.delta'; id: string; text: string }
  | { t: 'text.end'; id: string }
  | { t: 'thought.delta'; id: string; text: string }
  | { t: 'tool.start'; callId: string; name: string; kind: ToolKind; title?: string; input?: unknown; locations?: { path: string; line?: number }[]; server?: string; rawTool?: string }
  | { t: 'tool.update'; callId: string; status?: 'running' | 'done' | 'failed'; output?: string; outputTruncated?: boolean; outputBytes?: number; diff?: DiffFile[]; exitCode?: number; input?:unknown; inputPartial?:boolean }
  | { t: 'plan'; entries: PlanEntry[] }
  | { t: 'approval.request'; requestId: string; callId?: string; action: string; detail?: string; options: ApprovalOption[]; /** protocol request kind; 'unknown' = a request type the web cannot answer */ requestKind?: string }
  | { t: 'approval.resolve'; requestId: string; decision: ApprovalDecision; message?: string }
  | { t: 'question.request'; requestId: string; questions: AgentQuestion[]; persistent?: boolean }
  | { t: 'question.resolve'; requestId: string; answers: Record<string, string>; declined?: boolean }
  | { t: 'usage'; used?: number; window?: number; tokens?: { input: number; output: number } }
  | { t: 'compaction'; status: 'started' | 'done' | 'failed' | 'cancelled' }
  | { t: 'notice'; tone: 'info' | 'warn' | 'error' | 'stopped' | 'overflow'; text?: string; code?: string }
  | { t: 'retry'; attempt: number; maxAttempts?: number; delayMs?: number; reason?: string }
  | { t: 'info'; model?: string; effort?: string; serviceTier?: string; goal?: Record<string, unknown> | null }
  | { t: 'input.state'; inputId?: string; requestId?: string; state: 'queued' | 'handled' | 'dropped' | 'withdrawn'; reason?: string }
  | { t: 'state'; state: 'running' | 'waiting_user' | 'idle'; workingMode?: WorkingMode }
  /** Not a turn state: the hub/device parked the session (queued = waiting for the device, archived = closed). */
  | { t: 'session.state'; state: 'queued' | 'archived'; workingMode?: WorkingMode }
  | { t: 'result'; messageId: string; on: boolean }
  | { t: 'agent.link'; parent: string; child: string; via: string }
  | { t: 'task.start'; taskId: string; taskType?: string; nativeType?: string; description?: string; toolCallId?: string; childSessionId?: string; background?: boolean; persistent?: boolean; stoppable?: boolean; model?: string; effort?: string; cwd?: string }
  | { t: 'task.update'; taskId: string; nativeType?: string; status?: string; description?: string; error?: string; background?: boolean; persistent?: boolean; stoppable?: boolean; model?: string; effort?: string; cwd?: string }
  | { t: 'task.end'; taskId: string; status: 'completed' | 'failed' | 'stopped'; summary?: string }
  | { t: 'request.cancel'; requestId: string }
  | { t: 'commands.updated'; commands: SlashCommandDecl[]; modes?: AgentModeDecl[] }
  | { t: 'mode.changed'; planMode?: boolean; modeId?: string; permissionMode?: 'read' | 'write' | 'full'; reason?: string }
  | { t: 'command.result'; command: string; args?: string; ok: boolean; output?: string; error?: string; planMode?: boolean; modeId?: string }
)

export type TNode =
  | { k:'doc'; id:string; path:string; revision:number; changesetId:string; change:'create'|'update'|'delete'|'revert'; at:number }
  | { k: 'user'; id: string; text: string; from: 'you' | 'chief' | 'project_bot'; attachments?: UserAttachment[]; at: number }
  /** A hub/runtime injection (wake batch, agent message, sub-agent settlement) — activity, not the human's own words. */
  | { k: 'hub'; id: string; text: string; source?: string; at: number; turn: number }
  | { k: 'assistant'; id: string; text: string; streaming: boolean; stopped?: boolean; at: number; agentId?: string; result?: boolean; card?: ChatMsg['card']; executedOn?: ChatMsg['executedOn']; turn: number }
  | { k: 'thought'; id: string; text: string; streaming: boolean; at: number; endAt?: number; turn: number }
  | { k: 'tool'; id: string; name: string; kind: ToolKind; title?: string; server?: string; rawTool?: string; input?: unknown; status: 'running' | 'done' | 'failed' | 'stopped'; output?: string; outputTruncated?: boolean; outputBytes?: number; diff?: DiffFile[]; exitCode?: number; locations?: { path: string; line?: number }[]; at: number; endAt?: number; turn: number; /** args are still streaming (string, may be invalid JSON) */ inputPartial?: boolean }
  | { k: 'plan'; id: string; entries: PlanEntry[]; turn: number }
  | { k: 'approval'; id: string; callId?: string; action: string; detail?: string; options: ApprovalOption[]; requestKind?: string; state: 'pending' | ApprovalDecision | 'expired'; at: number; turn: number; reply?: string }
  | { k: 'question'; id: string; questions: AgentQuestion[]; answers?: Record<string, string>; declined?: boolean; expired?: boolean; persistent?: boolean; at: number; turn: number }
  | { k: 'compaction'; id: string; status: 'started' | 'done' | 'failed' | 'cancelled'; at: number }
  | { k: 'notice'; id: string; tone: 'info' | 'warn' | 'stopped' | 'error' | 'overflow'; code?: string; text?: string; at: number }
  | { k: 'retry'; id: string; attempt: number; maxAttempts?: number; delayMs?: number; reason?: string; at: number }
  | { k: 'info'; id: string; model?: string; effort?: string; serviceTier?: string; goal?: Record<string, unknown> | null; at: number }
  /** A queued input was handled/dropped: a light status line, never a silent drop. */
  | { k: 'input'; id: string; state: 'queued' | 'handled' | 'dropped' | 'withdrawn'; reason?: string; at: number }
  /** The session itself was parked or archived (hub `session.state`, not a turn state). */
  | { k: 'session'; id: string; state: 'queued' | 'archived'; at: number }
  /** Structured output/error from an executed slash command. */
  | { k: 'command'; id: string; command: string; args?: string; ok: boolean; output?: string; error?: string; at: number }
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

export interface TurnMeta {
  startedAt: number
  endedAt?: number
  reason?: 'done' | 'cancelled' | 'error' | 'overflow'
  tokens?: number
  /** Foreground yielded while waiting on live background tasks (monitor / shell / workflow / subagent). */
  monitoring?: boolean
  /** Yield mode when `monitoring` is true. */
  yieldMode?: TurnYieldMode
  /** What initiated this turn (`task_notification` = standalone persistent monitor wakeup). */
  trigger?: TurnTrigger
  /** Cumulative active foreground working ms (excludes silent monitoring wait periods). */
  workedMs?: number
  /** Epoch ms when the current active foreground burst started (absent when paused in monitoring or ended). */
  activeSince?: number
}

export interface Transcript {
  nodes: TNode[]
  /** Root turn chrome. Native lifecycle times, never inferred from render time. */
  turns: Record<number, TurnMeta>
  /** Derived from `state` events when present, otherwise from turn.start/end + pending approvals/questions. */
  state: 'idle' | 'running' | 'waiting_user'
  /** Sub-mode while running or when persistent background monitors remain alive. */
  workingMode?: WorkingMode
  /** Currently live background tasks (monitors, background shells, workflows, background subagents). */
  backgroundTasks?: BackgroundTaskSummary[]
  turn: number
  usage?: { used: number; window?: number }
  pendingApproval?: ApprovalNode
  /** a pending request of a kind the web cannot answer (rendered as a generic "agent is waiting" card, never with invented options) */
  pendingUnknown?: ApprovalNode
  pendingQuestion?: QuestionNode
  lastAt: number
}

export const EMPTY_TRANSCRIPT: Transcript = Object.freeze({
  nodes: [],
  turns: {},
  state: 'idle' as const,
  turn: 0,
  lastAt: 0,
})

export const isProcessNode = (n: TNode): n is Extract<TNode, { k: 'thought' | 'tool' | 'plan' | 'agent' }> => n.k === 'thought' || n.k === 'tool' || n.k === 'plan' || n.k === 'agent'

/**
 * Runtime bookkeeping that older histories persisted as one notice per native event (DSH plugin events such as
 * `approval/policy`, `sandbox/mode`, `step/start`, `agent/inbox/spliced`; ACP session updates we do not map).
 */
export const QUIET_RUNTIME_NOTICE_CODES: ReadonlySet<string> = new Set(['E_DSH_UNKNOWN_EVENT', 'E_ACP_UNKNOWN_UPDATE'])

/**
 * The assistant node that owns a turn's footer (token count, time, "mark as result") — i.e. the turn's FINAL answer.
 */
export function finalAnswerIds(nodes: TNode[], turns: Transcript['turns'] = {}): Map<number, string> {
  const finished = (turn: number): boolean => { const m = turns[turn]; return m === undefined || m.endedAt !== undefined || m.monitoring === true }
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

const LANE_TYPES: ReadonlySet<string> = new Set(['text.delta', 'text.end', 'thought.delta', 'tool.start', 'tool.update', 'plan', 'notice', 'retry', 'compaction', 'usage', 'input.state'])
const ROOT_ALWAYS: ReadonlySet<string> = new Set(['approval.request', 'approval.resolve', 'question.request', 'question.resolve', 'request.cancel'])
const laneKey = (p: readonly string[]): string => p.join('/')
/** Call id (as it appears in the parent lane) of the tool that spawned the sub-agent at `path`. Mirrors protocol `laneId`. */
export const parentCallIdOf = (path: readonly string[]): string => (path.length <= 1 ? path[0] ?? '' : `${laneKey(path.slice(0, -1))}#${path[path.length - 1]}`)

interface TaskInfo {
  taskId: string
  taskType?: string
  nativeType?: string
  parentPath?: string[]
  description?: string
  toolCallId?: string
  childSessionId?: string
  status?: string
  ended?: 'completed' | 'failed' | 'stopped'
  summary?: string
  at?: number
  background?: boolean
  persistent?: boolean
  stoppable?: boolean
  model?: string
  effort?: string
  cwd?: string
}

const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set([
  'completed', 'failed', 'stopped', 'cancelled', 'canceled', 'done', 'error', 'killed',
])

function isActiveBackgroundTask(t: TaskInfo): boolean {
  if (t.ended) return false
  if (t.status && TERMINAL_TASK_STATUSES.has(t.status.toLowerCase())) return false
  if (t.background === false) return false
  return Boolean(
    t.background === true
    || t.persistent === true
    || t.nativeType === 'monitor'
    || t.nativeType === 'workflow'
    || t.nativeType === 'local_workflow'
    || t.nativeType === 'local_bash'
    || t.nativeType === 'background_shell'
    || t.taskType === 'monitor'
    || t.taskType === 'workflow',
  )
}

const NORM_TASK_STATUSES: ReadonlySet<string> = new Set(['pending', 'running', 'paused', 'completed', 'failed', 'stopped'])

function toBackgroundTaskSummary(t: TaskInfo): BackgroundTaskSummary {
  const normType: BackgroundTaskSummary['taskType'] =
    t.taskType === 'agent' || t.taskType === 'shell' || t.taskType === 'tool' || t.taskType === 'workflow' || t.taskType === 'other'
      ? t.taskType
      : 'tool'
  const normNative = t.nativeType ?? (t.taskType === 'monitor' || t.taskType === 'workflow' ? t.taskType : undefined)
  const rawStatus = t.status?.toLowerCase()
  const normStatus = rawStatus && NORM_TASK_STATUSES.has(rawStatus)
    ? (rawStatus as BackgroundTaskSummary['status'])
    : undefined
  return {
    taskId: t.taskId,
    taskType: normType,
    ...(normNative ? { nativeType: normNative } : {}),
    ...(t.description ? { description: t.description } : {}),
    ...(normStatus ? { status: normStatus } : {}),
    ...(t.at !== undefined ? { startedAt: t.at } : {}),
    ...(t.persistent !== undefined ? { persistent: t.persistent } : {}),
    ...(t.stoppable !== undefined ? { stoppable: t.stoppable } : {}),
  }
}

function nameOfAgent(path: readonly string[], parent: ToolNode | undefined, task: TaskInfo | undefined): string {
  if (task?.description) return formatAgentName(task.description) ?? task.description
  if (parent?.input && typeof parent.input === 'string') {
    try { const j = JSON.parse(parent.input) as Record<string, unknown>; const d = j.description ?? j.subagent_type ?? j.name; if (typeof d === 'string' && d.trim()) return (formatAgentName(d) ?? d).slice(0, 80) } catch { /* not JSON */ }
  }
  if (parent?.input && typeof parent.input === 'object' && !Array.isArray(parent.input)) {
    const j = parent.input as Record<string, unknown>
    const d = j.description ?? j.subagent_type ?? j.name
    if (typeof d === 'string' && d.trim()) return (formatAgentName(d) ?? d).slice(0, 80)
  }
  if (parent?.title) return parent.title.split('\n')[0].slice(0, 80)
  return path[path.length - 1] ?? 'agent'
}

function isDailyHidden(ev: AgentEvent): boolean {
  return (ev.t === 'user' && (ev.origin?.source === 'anywhere-daily-digest' || ev.origin?.source === 'anywhere-vault-feedback')) ||
    ((ev.t === 'user' || ev.t === 'message') && typeof ev.text === 'string' && (ev.text.startsWith('[Anywhere daily digest]') || ev.text.startsWith('[Anywhere 文档校验反馈')))
}

/* ---------------- Incremental Copy-on-Write Flat Folder (O(1) per tail delta) ---------------- */

class FlatFolder {
  private readonly nodes: TNode[] = []
  private turns: Transcript['turns'] = {}
  private turnsSnap: Transcript['turns'] = {}
  private turnsDirty = false
  private readonly index = new Map<string, number>()
  private readonly textNodes = new Map<string, number>()
  private readonly thoughtNodes = new Map<string, number>()
  private readonly nativeAssistants = new Map<string, number>()
  private readonly activeAssistants = new Set<number>()
  private readonly activeThoughts = new Set<number>()
  private readonly activeTools = new Set<number>()
  private readonly pendingApprovals = new Set<number>()
  private readonly pendingQuestions = new Set<number>()
  private turn = 0
  private maxTurn = 0
  private turnOpen = false
  private orphanTurn: number | undefined
  private orphanStartedAt: number | undefined
  private running = false
  private explicit: Transcript['state'] | undefined
  private workingMode: WorkingMode | undefined
  private usage: Transcript['usage']
  private lastAt = 0
  private cached: Transcript | null = EMPTY_TRANSCRIPT

  private resumeForegroundWork(turnNo: number, at: number): void {
    if (this.workingMode === 'monitoring') this.workingMode = undefined
    const cur = this.turns[turnNo]
    if (cur && cur.endedAt === undefined && cur.monitoring) {
      this.turns[turnNo] = { ...cur, monitoring: false, activeSince: at }
      this.turnsDirty = true
    }
  }

  private nextFreeTurn(): number {
    this.maxTurn = Math.max(this.maxTurn, this.turn) + 1
    return this.maxTurn
  }

  /**
   * Ensure post-gap / mid-turn content arriving AFTER a previous turn already ended never attaches to that
   * already-completed turn (which would hijack `finalAnswerIds` and overwrite its duration across hours).
   */
  private activeTurnForContent(at: number): number {
    if (this.turnOpen) return this.turn
    if (this.orphanTurn !== undefined) return this.orphanTurn
    if (this.turns[this.turn]?.endedAt !== undefined) {
      const next = this.nextFreeTurn()
      this.turn = next
      this.orphanTurn = next
      this.orphanStartedAt = at
      return next
    }
    return this.turn
  }

  private put<T extends TNode>(n: T): number {
    const idx = this.nodes.length
    this.nodes.push(n)
    this.index.set(`${n.k}:${n.id}`, idx)
    return idx
  }

  private getIdx(k: TNode['k'], id: string): number | undefined {
    return this.index.get(`${k}:${id}`)
  }

  private endThoughts(at: number): void {
    if (this.activeThoughts.size === 0) return
    for (const idx of this.activeThoughts) {
      const n = this.nodes[idx]
      if (n && n.k === 'thought' && n.streaming) this.nodes[idx] = { ...n, streaming: false, endAt: at }
    }
    this.activeThoughts.clear()
  }

  private closeStreams(at: number, stopped: boolean): void {
    if (this.activeAssistants.size > 0) {
      for (const idx of this.activeAssistants) {
        const n = this.nodes[idx]
        if (n && n.k === 'assistant' && n.streaming) this.nodes[idx] = stopped ? { ...n, streaming: false, stopped: true } : { ...n, streaming: false }
      }
      this.activeAssistants.clear()
    }
    this.endThoughts(at)
    if (this.activeTools.size > 0) {
      for (const idx of this.activeTools) {
        const n = this.nodes[idx]
        if (n && n.k === 'tool' && n.status === 'running') this.nodes[idx] = { ...n, status: stopped ? 'stopped' : 'failed', endAt: at }
      }
      this.activeTools.clear()
    }
  }

  private stableSuffix(ev: { seq?: number; at: number }): string {
    return ev.seq !== undefined ? `s${ev.seq}` : `a${ev.at}_${this.nodes.length}`
  }

  private assistantIdxFor(nativeId: string, turnNo: number, at: number, seq?: number): number {
    const key = `${turnNo}\u0000${nativeId}`
    const hit = this.textNodes.get(key)
    if (hit !== undefined) return hit
    // When durable `seq` is present, ALWAYS qualify with `#s${seq}` so repeated native IDs across turns
    // (e.g. DSH restart resetting its turn counter to `1:attempt-...`) never swap IDs on history prepend.
    const id = seq !== undefined
      ? `${nativeId}#s${seq}`
      : this.getIdx('assistant', nativeId) === undefined
        ? nativeId
        : `${nativeId}#a${at}#${this.nodes.length}`
    const idx = this.put({ k: 'assistant', id, text: '', streaming: true, at, turn: turnNo })
    this.textNodes.set(key, idx)
    this.nativeAssistants.set(nativeId, idx)
    this.activeAssistants.add(idx)
    return idx
  }

  private thoughtIdxFor(nativeId: string, turnNo: number, at: number, seq?: number): number {
    const key = `${turnNo}\u0000${nativeId}`
    const hit = this.thoughtNodes.get(key)
    if (hit !== undefined) return hit
    const id = seq !== undefined
      ? `${nativeId}#s${seq}`
      : this.getIdx('thought', nativeId) === undefined
        ? nativeId
        : `${nativeId}#a${at}#${this.nodes.length}`
    const idx = this.put({ k: 'thought', id, text: '', streaming: true, at, turn: turnNo })
    this.thoughtNodes.set(key, idx)
    this.activeThoughts.add(idx)
    return idx
  }

  push(ev: AgentEvent): void {
    if (isDailyHidden(ev)) return
    this.cached = null
    if (ev.at > this.lastAt) this.lastAt = ev.at

    switch (ev.t) {
      case 'doc.write': {
        // Document write events stay on the wire/timeline for live doc/calendar/digest sync,
        // but are intentionally not rendered as inline chat receipt rows.
        break
      }
      case 'user': {
        const fromChief = ev.from === 'chief' || ev.origin?.source === 'chief'
        const fromProjectBot = ev.from === 'project_bot' || ev.origin?.source === 'project_bot'
        if (ev.origin?.kind === 'automation' && !fromChief && !fromProjectBot) {
          this.put({ k: 'hub', id: ev.id, text: ev.text, ...(ev.origin.source ? { source: ev.origin.source } : {}), at: ev.at, turn: this.turnOpen ? this.turn : 0 })
        } else {
          this.put({ k: 'user', id: ev.id, text: ev.text, from: fromChief ? 'chief' : fromProjectBot ? 'project_bot' : 'you', attachments: ev.attachments, at: ev.at })
        }
        break
      }
      case 'message':
        if (ev.role === 'user') {
          this.put({ k: 'user', id: ev.id, text: ev.text, from: ev.from ?? 'you', at: ev.at })
        } else {
          // A standalone hub/receipt `message` arriving after a completed turn must get its own turn slot so it
          // never merges into and hides the previous user turn's real answer via `autoFoldBotTurn` + `finalAnswerIds`.
          const msgTurn = !this.turnOpen && this.turns[this.turn]?.endedAt !== undefined
            ? this.nextFreeTurn()
            : this.turn
          if (msgTurn > this.maxTurn) this.maxTurn = msgTurn
          this.put({ k: 'assistant', id: ev.id, text: ev.text, streaming: false, at: ev.at, agentId: ev.agentId, result: ev.result, card: ev.card, executedOn: ev.executedOn, turn: msgTurn })
        }
        break
      case 'turn.start':
        this.turn = ev.turn
        if (ev.turn > this.maxTurn) this.maxTurn = ev.turn
        this.turnOpen = true
        this.orphanTurn = undefined
        this.orphanStartedAt = undefined
        this.running = true
        this.explicit = undefined
        this.workingMode = undefined
        this.turns[this.turn] = {
          startedAt: ev.at,
          ...(ev.trigger ? { trigger: ev.trigger } : {}),
          workedMs: 0,
          activeSince: ev.at,
        }
        this.turnsDirty = true
        break
      case 'turn.yield': {
        const tNo = this.turnOpen ? this.turn : this.activeTurnForContent(ev.at)
        this.turn = tNo
        this.turnOpen = true
        this.running = true
        this.workingMode = ev.mode === 'monitoring' ? 'monitoring' : undefined
        // Close streaming prose/thought lanes while keeping background tools open.
        if (this.activeAssistants.size > 0) {
          for (const idx of this.activeAssistants) {
            const n = this.nodes[idx]
            if (n && n.k === 'assistant' && n.streaming) this.nodes[idx] = { ...n, streaming: false }
          }
          this.activeAssistants.clear()
        }
        this.endThoughts(ev.at)
        const cur = this.turns[tNo] ?? { startedAt: ev.at, workedMs: 0 }
        const burst = cur.activeSince !== undefined ? Math.max(0, ev.at - cur.activeSince) : 0
        this.turns[tNo] = {
          ...cur,
          monitoring: true,
          yieldMode: ev.mode,
          workedMs: (cur.workedMs ?? 0) + burst,
          activeSince: undefined,
        }
        this.turnsDirty = true
        break
      }
      case 'turn.end': {
        let target: number
        if (this.turnOpen) {
          target = this.turn
        } else if (this.orphanTurn !== undefined) {
          target = this.orphanTurn
          this.turn = this.orphanTurn
        } else {
          // Orphaned `turn.end` with no matching `turn.start`: never overwrite an already-closed earlier turn!
          target = this.turns[ev.turn]?.endedAt === undefined ? ev.turn : this.nextFreeTurn()
          if (target > this.maxTurn) this.maxTurn = target
          this.turn = target
        }
        const prev = this.turns[target] ?? { startedAt: this.orphanStartedAt ?? ev.at }
        const burst = prev.activeSince !== undefined ? Math.max(0, ev.at - prev.activeSince) : 0
        const workedMs = prev.workedMs !== undefined ? prev.workedMs + burst : undefined
        this.turns[target] = {
          ...prev,
          endedAt: ev.at,
          reason: ev.reason,
          monitoring: false,
          activeSince: undefined,
          ...(workedMs !== undefined ? { workedMs } : {}),
        }
        this.turnOpen = false
        this.orphanTurn = undefined
        this.orphanStartedAt = undefined
        this.turnsDirty = true
        this.running = false
        this.explicit = undefined
        this.workingMode = undefined
        this.closeStreams(ev.at, ev.reason === 'cancelled')
        if (this.pendingApprovals.size > 0) {
          for (const idx of this.pendingApprovals) {
            const n = this.nodes[idx]
            if (n && n.k === 'approval' && n.state === 'pending') this.nodes[idx] = { ...n, state: 'expired' }
          }
          this.pendingApprovals.clear()
        }
        if (this.pendingQuestions.size > 0) {
          for (const idx of [...this.pendingQuestions]) {
            const n = this.nodes[idx]
            if (n && n.k === 'question' && !n.answers && !n.declined && !n.persistent) {
              this.nodes[idx] = { ...n, expired: true }
              this.pendingQuestions.delete(idx)
            }
          }
        }
        if (ev.reason === 'cancelled') this.put({ k: 'notice', id: `n_stopped_${this.stableSuffix(ev)}`, tone: 'stopped', at: ev.at })
        if (ev.reason === 'error') this.put({ k: 'notice', id: `n_error_${this.stableSuffix(ev)}`, tone: 'error', text: ev.error, at: ev.at })
        if (ev.reason === 'overflow') this.put({ k: 'notice', id: `n_overflow_${this.stableSuffix(ev)}`, tone: 'overflow', at: ev.at })
        break
      }
      case 'text.delta': {
        this.endThoughts(ev.at)
        const tNo = this.activeTurnForContent(ev.at)
        this.resumeForegroundWork(tNo, ev.at)
        const idx = this.assistantIdxFor(ev.id, tNo, ev.at, ev.seq)
        const cur = this.nodes[idx] as Extract<TNode, { k: 'assistant' }>
        this.nodes[idx] = { ...cur, text: cur.text + ev.text }
        break
      }
      case 'text.end': {
        if (this.activeAssistants.size > 0) {
          for (const idx of [...this.activeAssistants]) {
            const n = this.nodes[idx]
            if (n && n.k === 'assistant' && n.streaming && (n.id === ev.id || n.id.startsWith(ev.id + '#'))) {
              this.nodes[idx] = { ...n, streaming: false }
              this.activeAssistants.delete(idx)
            }
          }
        }
        break
      }
      case 'thought.delta': {
        const tNo = this.activeTurnForContent(ev.at)
        this.resumeForegroundWork(tNo, ev.at)
        const idx = this.thoughtIdxFor(ev.id, tNo, ev.at, ev.seq)
        const cur = this.nodes[idx] as Extract<TNode, { k: 'thought' }>
        this.nodes[idx] = { ...cur, text: cur.text + ev.text }
        break
      }
      case 'tool.start': {
        this.endThoughts(ev.at)
        const tNo = this.activeTurnForContent(ev.at)
        this.resumeForegroundWork(tNo, ev.at)
        const idx = this.put({
          k: 'tool', id: ev.callId, name: ev.name, kind: ev.kind, title: ev.title,
          ...(ev.server ? { server: ev.server } : {}),
          ...(ev.rawTool ? { rawTool: ev.rawTool } : {}),
          input: ev.input, status: 'running', locations: ev.locations, at: ev.at, turn: tNo,
        })
        this.activeTools.add(idx)
        break
      }
      case 'tool.update': {
        const idx = this.getIdx('tool', ev.callId)
        if (idx === undefined) break
        const cur = this.nodes[idx] as ToolNode
        const next: ToolNode = {
          ...cur,
          ...(ev.status ? { status: ev.status, ...(ev.status !== 'running' ? { endAt: ev.at } : {}) } : {}),
          ...(ev.output !== undefined ? { output: ev.output } : {}),
          ...(ev.outputTruncated !== undefined ? { outputTruncated: ev.outputTruncated } : {}),
          ...(ev.outputBytes !== undefined ? { outputBytes: ev.outputBytes } : {}),
          ...(ev.input !== undefined ? { input: ev.input } : {}),
          ...(ev.inputPartial !== undefined ? { inputPartial: ev.inputPartial } : {}),
          ...(ev.diff ? { diff: ev.diff } : {}),
          ...(ev.exitCode !== undefined ? { exitCode: ev.exitCode } : {}),
        }
        this.nodes[idx] = next
        if (ev.status && ev.status !== 'running') this.activeTools.delete(idx)
        break
      }
      case 'plan': {
        const idx = this.getIdx('plan', 'plan')
        if (idx !== undefined) {
          const cur = this.nodes[idx] as Extract<TNode, { k: 'plan' }>
          this.nodes[idx] = { ...cur, entries: ev.entries }
        } else {
          this.put({ k: 'plan', id: 'plan', entries: ev.entries, turn: this.turn })
        }
        break
      }
      case 'approval.request': {
        this.endThoughts(ev.at)
        const idx = this.put({
          k: 'approval', id: ev.requestId, callId: ev.callId, action: ev.action, detail: ev.detail, options: ev.options,
          ...(ev.requestKind ? { requestKind: ev.requestKind } : {}), state: 'pending', at: ev.at, turn: this.turn,
        })
        this.pendingApprovals.add(idx)
        break
      }
      case 'approval.resolve': {
        const idx = this.getIdx('approval', ev.requestId)
        if (idx !== undefined) {
          const cur = this.nodes[idx] as ApprovalNode
          this.nodes[idx] = { ...cur, state: ev.decision, ...(ev.message ? { reply: ev.message } : {}) }
          this.pendingApprovals.delete(idx)
        }
        break
      }
      case 'question.request': {
        this.endThoughts(ev.at)
        const idx = this.put({
          k: 'question', id: ev.requestId, questions: ev.questions,
          ...(ev.persistent ? { persistent: true } : {}), at: ev.at, turn: this.turn,
        })
        this.pendingQuestions.add(idx)
        break
      }
      case 'question.resolve': {
        const idx = this.getIdx('question', ev.requestId)
        if (idx !== undefined) {
          const cur = this.nodes[idx] as QuestionNode
          this.nodes[idx] = { ...cur, ...(ev.declined ? { declined: true } : { answers: ev.answers }) }
          this.pendingQuestions.delete(idx)
        }
        break
      }
      case 'request.cancel': {
        const qIdx = this.getIdx('question', ev.requestId)
        if (qIdx !== undefined) {
          const cur = this.nodes[qIdx] as QuestionNode
          this.nodes[qIdx] = { ...cur, expired: true }
          this.pendingQuestions.delete(qIdx)
        }
        const aIdx = this.getIdx('approval', ev.requestId)
        if (aIdx !== undefined) {
          const cur = this.nodes[aIdx] as ApprovalNode
          this.nodes[aIdx] = { ...cur, state: 'expired' }
          this.pendingApprovals.delete(aIdx)
        }
        this.explicit = undefined
        break
      }
      case 'usage': {
        const nextUsed = ev.used ?? this.usage?.used
        const nextWindow = ev.window ?? this.usage?.window
        if (nextUsed !== undefined) {
          this.usage = { used: nextUsed, ...(nextWindow !== undefined ? { window: nextWindow } : {}) }
        } else if (nextWindow !== undefined && this.usage) {
          this.usage = { ...this.usage, window: nextWindow }
        }
        if (this.turns[this.turn] && ev.tokens) {
          this.turns[this.turn] = { ...this.turns[this.turn]!, tokens: ev.tokens.input + ev.tokens.output }
          this.turnsDirty = true
        }
        break
      }
      case 'compaction':
        this.put({ k: 'compaction', id: `c_${ev.status}_${this.stableSuffix(ev)}`, status: ev.status, at: ev.at })
        break
      case 'notice':
        if (ev.code !== undefined && QUIET_RUNTIME_NOTICE_CODES.has(ev.code)) break
        this.put({ k: 'notice', id: `notice_${ev.seq ?? `a${ev.at}_${this.nodes.length}`}`, tone: ev.tone, ...(ev.code ? { code: ev.code } : {}), text: ev.text ?? ev.code, at: ev.at })
        break
      case 'retry':
        this.put({ k: 'retry', id: `retry_${ev.seq ?? `a${ev.at}_${this.nodes.length}`}`, attempt: ev.attempt, maxAttempts: ev.maxAttempts, delayMs: ev.delayMs, reason: ev.reason, at: ev.at })
        break
      case 'info':
        if (ev.model || ev.effort || ev.serviceTier || ev.goal) {
          this.put({ k: 'info', id: `info_${ev.seq ?? `a${ev.at}_${this.nodes.length}`}`, model: ev.model, effort: ev.effort, serviceTier: ev.serviceTier, ...(ev.goal !== undefined ? { goal: ev.goal } : {}), at: ev.at })
        }
        break
      case 'input.state':
        this.put({ k: 'input', id: `input_${ev.inputId ?? ev.requestId ?? 'x'}_${this.stableSuffix(ev)}`, state: ev.state, ...(ev.reason ? { reason: ev.reason } : {}), at: ev.at })
        break
      case 'session.state':
        this.put({ k: 'session', id: `session_${ev.state}_${this.stableSuffix(ev)}`, state: ev.state, at: ev.at })
        if (ev.state === 'archived') { this.explicit = 'idle'; this.workingMode = undefined; this.closeStreams(ev.at, false) }
        break
      case 'agent.link':
      case 'task.start':
      case 'task.update':
      case 'task.end':
      case 'commands.updated':
      case 'mode.changed':
        break
      case 'command.result':
        if (!ev.ok || ev.error || ev.output) {
          this.put({
            k: 'command',
            id: `cmd_${ev.seq ?? `a${ev.at}_${this.nodes.length}`}`,
            command: ev.command,
            ...(ev.args ? { args: ev.args } : {}),
            ok: ev.ok,
            ...(ev.output ? { output: ev.output } : {}),
            ...(ev.error ? { error: ev.error } : {}),
            at: ev.at,
          })
        }
        break
      case 'state':
        this.explicit = ev.state
        this.workingMode = ev.workingMode
        if (ev.state === 'running' && ev.workingMode !== 'monitoring') {
          this.resumeForegroundWork(this.turn, ev.at)
        }
        break
      case 'result': {
        const idx = this.getIdx('assistant', ev.messageId) ?? this.nativeAssistants.get(ev.messageId)
        if (idx !== undefined) {
          const cur = this.nodes[idx] as Extract<TNode, { k: 'assistant' }>
          this.nodes[idx] = { ...cur, result: ev.on }
        }
        break
      }
      default: {
        const raw = ev as unknown as { t: string; name?: string; at?: number; seq?: number }
        this.put({ k: 'unknown', id: `unknown_${raw.seq ?? `a${raw.at ?? this.lastAt}_${this.nodes.length}`}`, name: raw.name ?? raw.t, data: raw, at: raw.at ?? this.lastAt })
        break
      }
    }
  }

  snapshot(): Transcript {
    if (this.cached !== null) return this.cached
    if (this.turnsDirty) {
      this.turnsSnap = { ...this.turns }
      this.turnsDirty = false
    }
    let pendingApproval: ApprovalNode | undefined
    let pendingApprovalIdx = -1
    let pendingUnknown: ApprovalNode | undefined
    let pendingUnknownIdx = -1
    for (const idx of this.pendingApprovals) {
      const n = this.nodes[idx]
      if (!n || n.k !== 'approval' || n.state !== 'pending') continue
      if (n.requestKind === 'unknown') {
        if (idx > pendingUnknownIdx) { pendingUnknownIdx = idx; pendingUnknown = n }
      } else if (idx > pendingApprovalIdx) {
        pendingApprovalIdx = idx; pendingApproval = n
      }
    }
    let pendingQuestion: QuestionNode | undefined
    let pendingQuestionIdx = -1
    for (const idx of this.pendingQuestions) {
      const n = this.nodes[idx]
      if (!n || n.k !== 'question' || n.answers || n.declined || n.expired) continue
      if (idx > pendingQuestionIdx) { pendingQuestionIdx = idx; pendingQuestion = n }
    }
    const state = this.explicit ?? (pendingApproval || pendingQuestion ? 'waiting_user' : this.running ? 'running' : 'idle')
    this.cached = {
      nodes: this.nodes.slice(),
      turns: this.turnsSnap,
      state,
      ...(this.workingMode ? { workingMode: this.workingMode } : {}),
      turn: this.turn,
      usage: this.usage,
      pendingApproval,
      pendingUnknown,
      pendingQuestion,
      lastAt: this.lastAt,
    }
    return this.cached
  }
}

/* ---------------- Full Incremental TranscriptFolder (Flat + Sub-Agent Lanes) ---------------- */

interface LaneEntry {
  path: string[]
  folder: FlatFolder
  firstAt?: number
}

export class TranscriptFolder {
  private readonly root = new FlatFolder()
  private readonly lanes = new Map<string, LaneEntry>()
  private readonly tasks = new Map<string, TaskInfo>()
  private hasAgents = false
  private cached: Transcript | null = EMPTY_TRANSCRIPT

  push(ev: AgentEvent): void {
    this.cached = null
    if (ev.t === 'session.state' && ev.state === 'archived') {
      for (const [id, t] of this.tasks) {
        if (!t.ended) this.tasks.set(id, { ...t, ended: 'stopped' })
      }
    }
    const path = ev.agentPath
    const isTaskOrLink = ev.t === 'task.start' || ev.t === 'task.update' || ev.t === 'task.end' || ev.t === 'agent.link'
    if (isTaskOrLink || (path && path.length > 0)) {
      this.hasAgents = true
      if (ev.t === 'task.start') {
        const rawPath = Array.isArray(path) && path.length > 0 ? path : undefined
        const parentPath = rawPath
          ? (ev.childSessionId && rawPath[rawPath.length - 1] === ev.childSessionId ? rawPath.slice(0, -1) : rawPath)
          : undefined
        this.tasks.set(ev.taskId, {
          ...this.tasks.get(ev.taskId),
          taskId: ev.taskId,
          ...(ev.taskType ? { taskType: ev.taskType } : {}),
          ...(ev.nativeType ? { nativeType: ev.nativeType } : {}),
          ...(parentPath && parentPath.length > 0 ? { parentPath } : {}),
          at: ev.at,
          background: ev.background,
          ...(ev.persistent !== undefined ? { persistent: ev.persistent } : {}),
          ...(ev.stoppable !== undefined ? { stoppable: ev.stoppable } : {}),
          ...(ev.model ? { model: ev.model } : {}),
          ...(ev.effort ? { effort: ev.effort } : {}),
          ...(ev.cwd ? { cwd: ev.cwd } : {}),
          ...(ev.description ? { description: ev.description } : {}),
          ...(ev.toolCallId ? { toolCallId: ev.toolCallId } : {}),
          ...(ev.childSessionId ? { childSessionId: ev.childSessionId } : {}),
        })
        return
      }
      if (ev.t === 'task.update') {
        const c = this.tasks.get(ev.taskId) ?? { taskId: ev.taskId, at: ev.at }
        const term = ev.status && TERMINAL_TASK_STATUSES.has(ev.status.toLowerCase())
          ? (ev.status.toLowerCase() === 'failed' || ev.status.toLowerCase() === 'error' ? 'failed' : ev.status.toLowerCase() === 'completed' || ev.status.toLowerCase() === 'done' ? 'completed' : 'stopped')
          : undefined
        this.tasks.set(ev.taskId, {
          ...c,
          ...(ev.nativeType ? { nativeType: ev.nativeType } : {}),
          ...(ev.background !== undefined ? { background: ev.background } : {}),
          ...(ev.persistent !== undefined ? { persistent: ev.persistent } : {}),
          ...(ev.stoppable !== undefined ? { stoppable: ev.stoppable } : {}),
          ...(ev.model ? { model: ev.model } : {}),
          ...(ev.effort ? { effort: ev.effort } : {}),
          ...(ev.cwd ? { cwd: ev.cwd } : {}),
          ...(ev.status ? { status: ev.status } : {}),
          ...(term ? { ended: term } : {}),
          ...(ev.description ? { description: ev.description } : {}),
        })
        return
      }
      if (ev.t === 'task.end') {
        const c = this.tasks.get(ev.taskId) ?? { taskId: ev.taskId }
        this.tasks.set(ev.taskId, { ...c, ended: ev.status, ...(ev.summary ? { summary: ev.summary } : {}) })
        return
      }
      if (ev.t === 'agent.link') return
      if (path && path.length > 0) {
        if (ROOT_ALWAYS.has(ev.t) || (ev.t === 'state' && ev.state !== 'idle')) {
          this.root.push(ev)
          return
        }
        if (!LANE_TYPES.has(ev.t)) return
        const k = laneKey(path)
        let l = this.lanes.get(k)
        if (!l) { l = { path: [...path], folder: new FlatFolder(), firstAt: ev.at }; this.lanes.set(k, l) }
        const { agentPath: _a, ...rest } = ev
        void _a
        l.folder.push(rest as AgentEvent)
        return
      }
    }
    this.root.push(ev)
  }

  pushAll(events: readonly AgentEvent[]): void {
    for (let i = 0; i < events.length; i++) this.push(events[i]!)
  }

  snapshot(): Transcript {
    if (this.cached !== null) return this.cached
    const rootSnap = this.root.snapshot()
    if (!this.hasAgents) {
      this.cached = rootSnap
      return rootSnap
    }

    const backgroundTasks: BackgroundTaskSummary[] = []
    for (const task of this.tasks.values()) {
      if (isActiveBackgroundTask(task)) backgroundTasks.push(toBackgroundTaskSummary(task))
    }
    backgroundTasks.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
    const hasPersistentMonitor = backgroundTasks.some((b) => b.persistent === true)
    const effectiveWorkingMode: WorkingMode | undefined =
      rootSnap.state === 'idle'
        ? (hasPersistentMonitor ? 'monitoring' : undefined)
        : (rootSnap.workingMode === 'monitoring' ? 'monitoring' : undefined)

    const attachBg = (snap: Transcript): Transcript => {
      const next: Transcript = { ...snap }
      if (effectiveWorkingMode) next.workingMode = effectiveWorkingMode
      else delete next.workingMode
      if (backgroundTasks.length > 0) next.backgroundTasks = backgroundTasks
      else delete next.backgroundTasks
      return next
    }

    const rootRunning = rootSnap.state !== 'idle'
    const isAgentTask = (t: TaskInfo): boolean => t.taskType === undefined || t.taskType === 'agent'
    const taskFor = (path: string[], parentCallId: string): TaskInfo | undefined => {
      const leaf = path[path.length - 1]
      for (const t of this.tasks.values()) {
        if (!isAgentTask(t)) continue
        if ((t.toolCallId && t.toolCallId === parentCallId) || t.childSessionId === leaf || t.taskId === leaf) return t
      }
      return undefined
    }

    const lanesList: Array<{ path: string[]; folder: FlatFolder | null; firstAt?: number }> = [...this.lanes.values()]
    for (const task of this.tasks.values()) {
      if (isAgentTask(task) && task.childSessionId && !lanesList.some((l) => l.path[l.path.length - 1] === task.childSessionId)) {
        lanesList.push({ path: [...(task.parentPath ?? []), task.childSessionId], folder: null, firstAt: task.at })
      }
    }
    if (lanesList.length === 0) {
      this.cached = attachBg(rootSnap)
      return this.cached
    }

    const byKey = new Map(lanesList.map((l) => [laneKey(l.path), l]))
    const children = new Map<string, typeof lanesList>()
    const topLevel: typeof lanesList = []
    for (const l of lanesList) {
      const pk = laneKey(l.path.slice(0, -1))
      if (l.path.length > 1 && byKey.has(pk)) {
        const arr = children.get(pk)
        if (arr) arr.push(l); else children.set(pk, [l])
      } else {
        topLevel.push(l)
      }
    }

    const insert = (nodes: TNode[], g: AgentGroupNode): void => {
      let idx = g.parentCallId ? nodes.findIndex((n) => n.k === 'tool' && n.id === g.parentCallId) : -1
      if (idx >= 0) {
        idx++
        while (idx < nodes.length && nodes[idx]!.k === 'agent' && (nodes[idx] as AgentGroupNode).parentCallId === g.parentCallId) idx++
        nodes.splice(idx, 0, g)
        return
      }
      const at = nodes.findIndex((n) => 'at' in n && n.at > g.at)
      nodes.splice(at < 0 ? nodes.length : at, 0, g)
    }

    const build = (l: { path: string[]; folder: FlatFolder | null; firstAt?: number }, container: TNode[]): AgentGroupNode => {
      const inner = l.folder ? l.folder.snapshot() : EMPTY_TRANSCRIPT
      const pcid = parentCallIdOf(l.path)
      const task0 = taskFor(l.path, pcid)
      const parentId = container.some((n) => n.k === 'tool' && n.id === pcid)
        ? pcid
        : task0?.toolCallId && container.some((n) => n.k === 'tool' && n.id === task0.toolCallId)
          ? task0.toolCallId
          : undefined
      const parent = parentId ? (container.find((n) => n.k === 'tool' && n.id === parentId) as ToolNode | undefined) : undefined
      let nodes = inner.nodes.slice()
      for (const c of children.get(laneKey(l.path)) ?? []) insert(nodes, build(c, nodes))
      const tools = nodes.filter((n): n is ToolNode => n.k === 'tool')
      const anyRunning = tools.some((n) => n.status === 'running')
      let status: AgentGroupNode['status']
      if (task0?.ended) status = task0.ended === 'completed' ? 'done' : task0.ended
      else if (task0?.background) status = 'running'
      else if (parent && parent.status !== 'running') status = parent.status === 'done' ? 'done' : parent.status
      else status = anyRunning || rootRunning ? 'running' : 'done'
      if (status === 'running' && !rootRunning && !anyRunning && !parent && !task0?.background) status = 'done'
      if (status !== 'running') {
        let needsClose = false
        for (const n of nodes) {
          if ((n.k === 'assistant' && n.streaming) || (n.k === 'thought' && n.streaming) || (n.k === 'tool' && n.status === 'running')) {
            needsClose = true; break
          }
        }
        if (needsClose) {
          nodes = nodes.map((n) => {
            if (n.k === 'assistant' && n.streaming) return { ...n, streaming: false }
            if (n.k === 'thought' && n.streaming) return { ...n, streaming: false, endAt: inner.lastAt }
            if (n.k === 'tool' && n.status === 'running') return { ...n, status: status === 'done' ? 'done' : 'stopped', endAt: inner.lastAt }
            return n
          })
        }
      }
      const last = tools[tools.length - 1]
      const at = l.firstAt ?? task0?.at ?? 0
      return {
        k: 'agent',
        id: `agent:${laneKey(l.path)}`,
        path: l.path,
        name: nameOfAgent(l.path, parent, task0),
        status,
        at,
        ...(status !== 'running' ? { endAt: inner.lastAt } : {}),
        ...(parentId ? { parentCallId: parentId } : {}),
        nodes,
        toolCount: tools.length,
        ...(last ? { lastTool: last.title ? `${last.name} ${last.title}`.slice(0, 120) : last.name } : {}),
        ...(task0?.summary ? { summary: task0.summary } : {}),
        ...(task0?.model ? { model: task0.model } : {}),
        ...(task0?.effort ? { effort: task0.effort } : {}),
        ...(task0?.cwd ? { cwd: task0.cwd } : {}),
      }
    }

    const mergedNodes = rootSnap.nodes.slice()
    for (const l of topLevel) insert(mergedNodes, build(l, mergedNodes))
    this.cached = attachBg({ ...rootSnap, nodes: mergedNodes })
    return this.cached
  }
}

/** Fold an event list (oldest first) into display nodes. Pure: same events → same transcript. Sub-agent events become `agent` groups. */
export function foldEvents(events: readonly AgentEvent[]): Transcript {
  if (events.length === 0) return EMPTY_TRANSCRIPT
  const folder = new TranscriptFolder()
  folder.pushAll(events)
  return folder.snapshot()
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
  if (first.k !== 'user' || first.from === 'chief' || first.from === 'project_bot') return nodes
  return nodes.map((n, i) => (i === at && n.k === 'user' ? { ...n, from: 'chief' as const } : n))
}

export function chatToEvents(msgs: ChatMsg[]): AgentEvent[] {
  return msgs.map((m) => ({ t: 'message', id: m.id, role: m.role, text: m.text, agentId: m.agentId, from: m.from, result: m.result, card: m.card, executedOn: m.executedOn, at: new Date(m.at).getTime() || 0 }))
}

/* ---------- tool arguments: one place that turns `input` into fields ---------- */
export interface ToolArgsView { args?: Record<string, unknown>; raw?: string; partial: boolean }

export function toolArgsView(input: unknown, partial = false): ToolArgsView {
  if (typeof input === 'string') {
    const text = input.trim()
    if (!text) return { partial }
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length) return { args: parsed as Record<string, unknown>, partial }
      return { partial }
    } catch { return { raw: input, partial: true } }
  }
  if (input && typeof input === 'object') {
    if (Array.isArray(input)) return { args: { items: input }, partial }
    return Object.keys(input).length ? { args: input as Record<string, unknown>, partial } : { partial }
  }
  return { partial }
}

export const toolArgsOf = (n: ToolNode): ToolArgsView => toolArgsView(n.input, n.inputPartial)

/**
 * Best-effort top-level string field extractor for incomplete or truncated JSON objects
 * (e.g. streamed `input_json_delta` chunks like `{"command":"node - <<'EOF'\n...`).
 * Walks JSON string tokens properly so escaped quotes/newlines decode cleanly and keys nested
 * inside other string values are never matched.
 */
export function extractPartialJsonStringField(raw: string, ...keys: string[]): string | undefined {
  if (!raw || keys.length === 0) return undefined
  const len = raw.length
  let i = 0
  const skipWs = (): void => { while (i < len && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\n' || raw[i] === '\r')) i++ }
  const readJsonString = (): { value: string; complete: boolean } | undefined => {
    if (raw[i] !== '"') return undefined
    i++
    let out = ''
    while (i < len) {
      const ch = raw[i]!
      if (ch === '"') { i++; return { value: out, complete: true } }
      if (ch === '\\') {
        i++
        if (i >= len) return { value: out, complete: false }
        const esc = raw[i++]!
        if (esc === '"') out += '"'
        else if (esc === '\\') out += '\\'
        else if (esc === '/') out += '/'
        else if (esc === 'b') out += '\b'
        else if (esc === 'f') out += '\f'
        else if (esc === 'n') out += '\n'
        else if (esc === 'r') out += '\r'
        else if (esc === 't') out += '\t'
        else if (esc === 'u') {
          if (i + 4 > len) return { value: out, complete: false }
          const hex = raw.slice(i, i + 4)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return { value: out, complete: false }
          out += String.fromCharCode(parseInt(hex, 16))
          i += 4
        } else {
          out += esc
        }
        continue
      }
      out += ch
      i++
    }
    return { value: out, complete: false }
  }
  const skipContainer = (): boolean => {
    const open = raw[i]
    if (open !== '{' && open !== '[') return false
    let depth = 0
    while (i < len) {
      const ch = raw[i]!
      if (ch === '"') {
        const s = readJsonString()
        if (!s || !s.complete) return false
        continue
      }
      if (ch === '{' || ch === '[') depth++
      else if (ch === '}' || ch === ']') {
        depth--
        i++
        if (depth === 0) return true
        continue
      }
      i++
    }
    return false
  }

  skipWs()
  if (i >= len || raw[i] !== '{') return undefined
  i++
  const wanted = new Set(keys)
  const found = new Map<string, string>()

  while (i < len) {
    skipWs()
    if (i < len && raw[i] === ',') { i++; skipWs() }
    if (i >= len || raw[i] === '}') break
    const keyTok = readJsonString()
    if (!keyTok || !keyTok.complete) break
    skipWs()
    if (i >= len || raw[i] !== ':') break
    i++
    skipWs()
    if (i >= len) break
    const ch = raw[i]!
    if (ch === '"') {
      const valTok = readJsonString()
      if (!valTok) break
      if (wanted.has(keyTok.value) && valTok.value.trim()) {
        found.set(keyTok.value, valTok.value)
        if (keyTok.value === keys[0]) return valTok.value
      }
      if (!valTok.complete) break
    } else if (ch === '{' || ch === '[') {
      if (!skipContainer()) break
    } else {
      while (i < len && raw[i] !== ',' && raw[i] !== '}' && raw[i] !== ' ' && raw[i] !== '\t' && raw[i] !== '\n' && raw[i] !== '\r') i++
    }
  }
  for (const k of keys) {
    const val = found.get(k)
    if (val) return val
  }
  return undefined
}

/** First non-empty string among `keys` in the parsed arguments (e.g. `command`/`cmd`). Falls back to unparsed raw text when not streaming. */
export function toolField(n: ToolNode, ...keys: string[]): string | undefined {
  const v = toolArgsOf(n)
  if (v.args) for (const k of keys) { const x = v.args[k]; if (typeof x === 'string' && x.trim()) return x }
  if (v.raw && !n.inputPartial) {
    const extracted = extractPartialJsonStringField(v.raw, ...keys)
    if (extracted) return extracted
    return v.raw
  }
  return undefined
}

/** Extract a field from incomplete streamed JSON arguments (for live shell/path previews while `inputPartial` is true). */
export function toolPartialField(n: ToolNode, ...keys: string[]): string | undefined {
  const v = toolArgsOf(n)
  if (v.args) for (const k of keys) { const x = v.args[k]; if (typeof x === 'string' && x.trim()) return x }
  if (v.raw) return extractPartialJsonStringField(v.raw, ...keys)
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
  return classifyTool(n.name, n.input, { hintKind: n.kind, server: n.server }, n.locations)
}

/** Diff for the row: the runtime's own when it sent one, else derived from the call's arguments (Claude Edit/MultiEdit/Write/DSH/Codex patch). */
export function toolDiffs(n: ToolNode): DiffFile[] {
  if (n.diff?.length) return n.diff
  if (n.inputPartial) return []
  return deriveDiffs(n.name, n.input)
}

export function toolTodos(n: ToolNode): DerivedTodo[] {
  return n.inputPartial ? [] : deriveTodos(n.name, n.input)
}

export interface DockedTodoList {
  source: 'plan' | 'todo'
  items: DerivedTodo[]
  doneCount: number
  totalCount: number
  activeItem?: DerivedTodo
}

/**
 * Latest active plan or todo checklist in the transcript (scans backward from the end; O(1) amortized).
 * Powers the Orca-style collapsible docked task strip above the composer.
 */
export function latestDockedTodos(nodes: readonly TNode[]): DockedTodoList | null {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]!
    if (n.k === 'plan' && n.entries.length > 0) {
      const items: DerivedTodo[] = n.entries.map((e) => ({ text: e.text, status: e.status }))
      const doneCount = items.filter((it) => it.status === 'done').length
      const activeItem = items.find((it) => it.status === 'running') ?? items.find((it) => it.status === 'pending')
      return { source: 'plan', items, doneCount, totalCount: items.length, activeItem }
    }
    if (n.k === 'tool') {
      const todos = toolTodos(n)
      if (todos.length > 0) {
        const doneCount = todos.filter((it) => it.status === 'done').length
        const activeItem = todos.find((it) => it.status === 'running') ?? todos.find((it) => it.status === 'pending')
        return { source: 'todo', items: todos, doneCount, totalCount: todos.length, activeItem }
      }
    }
  }
  return null
}
