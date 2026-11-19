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

export type ThemePref = 'system' | 'light' | 'dark'

// Document-domain types live in @anywhereai/docs (packages/docs); re-exported so every existing import keeps working.
export type { SourceRef, CalEvent, TodoItem, TodoState, TodoApproval, TodoLaunchMode, TodoLaunchConfig, DocNode, Lang } from '../../../packages/docs/src/types.ts'
import type { SourceRef, TodoItem, CalEvent } from '../../../packages/docs/src/types.ts'
