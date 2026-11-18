// Shared domain types. Mirrors the platform design (v1.3): devices, agents, tasks, proposals, documents.

export type Platform = 'macos' | 'windows' | 'linux' | 'android' | 'ios' | 'web'
export type DeviceState = 'online' | 'intermittent' | 'offline'
export type AgentState = 'idle' | 'working' | 'waiting_user' | 'blocked' | 'offline'
export type Tier = 'read' | 'act' | 'control' | 'never'

export interface Device {
  id: string
  name: string
  platform: Platform
  state: DeviceState
  active: boolean            // the device the owner is using right now
  battery?: number           // 0..1
  lastSeen: string           // ISO
  focusApp?: string
  tools: { name: string; tier: Tier }[]
}

export interface Agent {
  id: string
  name: string
  role: string
  kind: 'super' | 'server-bot' | 'device-bot' | 'cli' | 'external'
  deviceId: string | null    // null = server
  state: AgentState
  taskId?: string
  doing?: string             // one-line "what it is doing now"
  model: string
  tokensToday: number
  docScope: { read: string; write: string }
}

export type TaskState = 'queued' | 'running' | 'paused' | 'manual' | 'waiting_user' | 'waiting_device' | 'review' | 'done' | 'failed' | 'cancelled'
export interface Task {
  id: string
  title: string
  goal: string
  state: TaskState
  agentId: string
  deviceId?: string
  proposalId?: string
  progress?: number          // 0..1
  startedAt: string
  doneWhen: string[]
  result?: string
}

export type Confidence = 'sure' | 'likely' | 'unsure'

export interface SourceRef {
  source: string             // e.g. "Chat · Alex"
  at: string
  quote: string
}

export type InboxKind = 'proposal' | 'confirm' | 'suggestion' | 'conflict' | 'question'
export interface InboxItem {
  id: string
  kind: InboxKind
  urgency: 'blocking' | 'pending'
  title: string              // plain-language headline of the action
  why: string                // one-line reason
  impact: string[]           // what changes / who executes / reversible / external
  external: boolean          // has outside side-effects → never auto-approve
  reversible: boolean
  confidence: Confidence
  source: SourceRef
  createdAt: string
  agentId: string
  plan?: string[]
  tokenEstimate?: string
  attachedEvents?: string[]  // ids of calendar events created as pending with this
  diff?: { before?: string; after: string; doc: string }
  options?: string[]         // for question kind
}

export interface CalEvent {
  id: string
  title: string
  start: string              // ISO
  end: string                // ISO
  allDay?: boolean
  status: 'confirmed' | 'pending' | 'cancelled'
  project?: string
  people?: string[]
  location?: string
  syncedTo?: string
  reminder?: string
  local?: boolean
  by: 'human' | 'agent' | 'sync'
  conflictWith?: string
  /** Where this event lives: the Markdown doc (path + 1-based line). Set by lib/mdEvents.ts; the doc is the source of truth. */
  doc?: { path: string; line: number }
}

export interface TodoItem {
  id: string
  text: string
  due?: string               // YYYY-MM-DD
  priority?: 'high' | 'medium' | 'low'
  project?: string
  done: boolean
  by: 'human' | 'agent'
  // --- todo ⇄ session binding (docs/todo-sessions.md). All optional: a plain todo has none of these. ---
  state?: TodoState                  // lifecycle; absent = derived from `done` ('open' | 'done')
  notes?: string                     // free-form context packed into the first prompt
  acceptance?: string[]              // done-criteria packed into the first prompt (-> Task.doneWhen)
  links?: string[]                   // linked document paths
  source?: SourceRef                 // the message this todo was extracted from
  sensitive?: boolean                // privacy: prefer device agents, never server agents
  launch?: TodoLaunchConfig          // saved launch defaults (agent/device/cwd/mode/budget/auto)
  sessionIds?: string[]              // every session ever bound (history, oldest first)
  activeSessionId?: string           // the session currently driving the todo
  taskId?: string                    // platform task created for the current run
  blockedReason?: string
  resultSummary?: string             // agent's result text written back on review/done
  parentId?: string                  // subtask of
  recur?: string                     // RRULE-ish, e.g. "weekly"; spawns a fresh todo on done
  /** Where this todo lives: the Markdown doc (path + 1-based line). Set by lib/mdTodos.ts; the doc is the source of truth. */
  doc?: { path: string; line: number }
}

/** open → ready → launching → running ⇄ waiting_user → review → done; side exits blocked / failed / cancelled. */
export type TodoState = 'open' | 'ready' | 'launching' | 'running' | 'waiting_user' | 'review' | 'done' | 'blocked' | 'failed' | 'cancelled'
export type TodoApproval = 'ask' | 'edits' | 'auto'     // ask on every tool / auto-accept edits / full auto (still never `never`-tier)
export type TodoLaunchMode = 'new' | 'resume' | 'attach'
export interface TodoLaunchConfig {
  agentId?: string
  deviceId?: string
  cwd?: string
  writes?: boolean
  mode?: TodoLaunchMode
  sessionId?: string                 // resume / attach target
  approval?: TodoApproval
  budget?: { minutes?: number; tokensK?: number }
  auto?: boolean                     // auto-launch rule: start without asking when ready
}

export interface Settled {
  id: string
  kind?: 'capture' | 'approval'
  text: string
  docTitle: string
  docPath: string
  at: string
  by: string                 // agent name
  undone?: boolean
}

export interface DocNode {
  id: string
  title: string
  path: string
  type: string               // project | daily | person | paper | note | folder ...
  zone: 'open' | 'personal' | 'system' | 'sealed'
  children?: DocNode[]
  updatedAt?: string
  by?: 'human' | 'agent'
  /** Optional tree fields (spec custom-modules §5.6; all derived by lib/docTree.ts, additive). */
  landing?: string           // folder node whose `x/index` acts as the landing page (vault path)
  virtual?: boolean          // auto group node (year / month of a sharded dir): no file behind it, `id` is `v:` + path
  guide?: string             // path of the directory's AGENTS.md (shown as a small icon in the spec; still a child row today)
  module?: string            // path of the directory's _module.md
  order?: number             // frontmatter `order` (ascending, before natural order)
}

export interface Source {
  id: string
  name: string
  kind: 'bridge' | 'protocol' | 'manual' | 'official'
  state: 'ok' | 'quiet' | 'error' | 'off'
  last: string
  perDay: number
  note?: string
  screening: boolean
}

/**
 * A conversation thread inside one agent. Device CLIs (Claude Code, Codex, dsh…) are natively multi-session:
 * each session = engine session id + working dir. Chief keeps a default long-lived session and supports new threads.
 */
export type SessionState = 'running' | 'waiting_user' | 'idle' | 'queued' | 'archived'
export interface Session {
  id: string
  agentId: string
  title: string
  cwd?: string                      // working directory on the device (CLI agents)
  engineRef?: string                // the CLI's own session id, used to resume (e.g. claude --resume <id>)
  state: SessionState
  startedBy: 'you' | 'chief' | 'device'   // 'device' = opened directly on the device, discovered & synced
  writes: boolean                   // holds the write lease for its cwd (max one writer per directory)
  taskId?: string
  lastAt: string
  queued?: number                   // messages waiting for the current turn to finish
  todoIds?: string[]                // todos this session works on (a todo has many sessions over time; a session ≥ 0 todos)
}

export interface ChatMsg {
  id: string
  role: 'user' | 'agent'
  sessionId?: string
  from?: 'you' | 'chief'            // who sent a 'user'-role message into this session (Chief can message other agents' sessions)
  agentId?: string
  text: string
  at: string
  todoId?: string                   // the todo whose launch produced this message (first prompt)
  result?: boolean                  // marked as the session's "result" — written back to the todo
  executedOn?: { deviceId: string; summary: string }
  card?: { type: 'proposal'; inboxId: string } | { type: 'steps'; steps: { label: string; state: 'done' | 'running' | 'pending' }[] } | { type: 'write'; docTitle: string; docPath: string; summary: string }
}

export type Lang = 'zh' | 'en'
export type ThemePref = 'system' | 'light' | 'dark'
