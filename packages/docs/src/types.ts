// Document-domain types shared by web, server/core and the device node. Moved verbatim from web/src/data/types.ts (which re-exports them).

export interface SourceRef {
  source: string             // e.g. "Chat · Alex"
  at: string
  quote: string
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
  /** Derived by mdIndex.ts: nearest owning project doc path (e.g. `projects/a/sub`), never serialized. */
  projectPath?: string
  /** Derived by mdIndex.ts: ancestor project doc paths above `projectPath` (nearest first), never serialized. */
  projectAncestors?: string[]
  done: boolean
  by: 'human' | 'agent'
  // --- todo ⇄ session binding (docs/todo-sessions.md). All optional: a plain todo has none of these. ---
  state?: TodoState                  // lifecycle; absent = derived from `done` ('open' | 'done')
  detailDoc?: string                 // companion Markdown detail doc path (without .md), linked via [[path|详情]]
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

export type Lang = 'zh' | 'en'
