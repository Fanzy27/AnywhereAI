/**
 * Inspector model — pure derivation for the right-hand panel (contract §2).
 *
 * Two data sources feed the same panel:
 *  - the runtime subagent list (`GET /sessions/:id/subagents`), authoritative when the engine supports it;
 *  - the session event stream, which always exists: subagent lanes (`agentPath`), `session_linked` / `task_started`
 *    protocol events and tool rows are enough to show a read-only fallback for codex/claude-style engines.
 *
 * Everything here is a pure function of its inputs (no React, no fetch) so scripts/live-api.mjs can bundle and check
 * it, and so the browser QA can reason about the same rules the UI uses.
 *
 * Adapted from deepseek-harness (MIT) ui-subagent catalog / ui-sidebar-documentpreview CodeBody interaction patterns:
 * see NOTICE ("Portions adapted from deepseek-harness (MIT) ..."). The data shapes are this platform's own contract.
 */
import { languageForPath } from '@deepseek-ai/dsh-util-code-language'
import { foldEvents, toolArgsView, toolDiffs, type AgentEvent, type Transcript } from '../../lib/agentEvents'
import { subagentCallOf, formatAgentName, composeFileDiffs, countDiffLines } from '../../../../packages/protocol/src/tool-semantics'

type ToolDiff = ReturnType<typeof toolDiffs>[number]

/** `SubagentMode` from packages/protocol/src/subagent.ts (backend contract §1). */
export type SubagentMode = 'one-shot' | 'continuable' | 'external' | 'unknown'

/** Display status of a row: live activity, or `failed` when the event stream says the child failed. */
export type SubagentStatus = 'running' | 'inactive' | 'failed'

/** One row of `GET /api/v1/sessions/:id/subagents` (SubagentEntrySchema, optional fields stay optional). */
export interface SubagentEntry {
  id: string
  name?: string
  label?: string
  mode: SubagentMode
  activity?: 'running' | 'inactive'
  parentId?: string
  depth?: number
  hasChildren?: boolean
  /** Derived display status (never sent by the hub; merged so the UI has one field to render). */
  status?: SubagentStatus
}

/** Result body of `GET /api/v1/sessions/:id/subagents`. */
export interface SubagentListResult {
  supported: boolean
  subagents: SubagentEntry[]
}

/** What a tool row, chat link, or acceptance deliverable hands the panel when a file is clicked (panel fetches live bytes). */
export interface FileOpenRequest {
  path: string
  text?: string
  eof?: boolean
  line?: number
  /** Optional explicit device ID for direct device-level read-only file preview (e.g. acceptance cards). */
  deviceId?: string
  deviceName?: string
  /** Optional Hub-hosted attachment ID (`att_*`) so downloads work even if the source device goes offline. */
  attachmentId?: string
  byteSize?: number
  mtimeMs?: number
  knownKind?: 'file' | 'dir' | 'symlink' | 'other'
  mimeType?: string
  sha256?: string
  title?: string
  description?: string
}

/** A file the agent read/opened: `{path,text,eof}` is the component API a future live device read can fill too. */
export interface FileTarget {
  /** Tool call id that produced this target; auto-open runs at most once per tool id. */
  toolId: string
  path: string
  text: string
  eof: boolean
  at: number
  /** Tool name, for diagnostics/titles. */
  name: string
}

/** File-open tools: the contract's `/read|view|open|cat|head|tail/i` plus the read tool kind. */
const READ_LIKE = /read|view|open|cat|head|tail/i
const URL_LIKE = /^(?:[a-z][a-z0-9+.-]*:\/\/|data:|mailto:)/i
const KNOWN_FILE_NAMES = /^(?:readme|license|licence|makefile|dockerfile|procfile|gemfile|rakefile|justfile|changelog|notice|authors)$/i
const FILE_NAME = /^(?:[^/\\]+\.[A-Za-z0-9_+-]{1,12}|\.[A-Za-z0-9_+-]{1,20})$/
const COMMAND_FILE = /^(?:cat|head|tail|less|more|bat|sed|awk)\b[^;&|]*?\s([^\s;&|]+)\s*$/i

/** True when a string looks like a concrete file path rather than a phrase, URL, glob or search term. */
export function isFileLikePath(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const path = value.trim()
  if (!path || path.length > 400) return false
  if (/[\r\n\t]/.test(path)) return false
  if (URL_LIKE.test(path)) return false
  if (/[?*<>"|]/.test(path)) return false
  if (/\s/.test(path)) return false
  const base = path.split(/[\\/]/).pop() ?? path
  if (!base || base === '.' || base === '..') return false
  if (KNOWN_FILE_NAMES.test(base)) return true
  return FILE_NAME.test(base) || /[\\/]/.test(path)
}

/** Last path segment (the rest of the path is shown in the title/aria label). */
export function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

/** Distinct file-like paths carried by one tool call: explicit arguments first, then tool `locations`. */
export function toolFilePaths(input: unknown, locations?: readonly { path?: string }[] | undefined): string[] {
  const args = toolArgsView(input).args
  const out: string[] = []
  const add = (value: unknown) => { if (isFileLikePath(value) && !out.includes(value.trim())) out.push(value.trim()) }
  if (args) {
    for (const key of ['path', 'file_path', 'filePath', 'file', 'filename', 'target']) add(args[key])
  }
  for (const loc of locations ?? []) add(loc?.path)
  return out
}

/** A path parsed from a `cat/head/tail <file>` style command (codex reports reads as shell calls). */
export function commandFilePath(input: unknown): string | undefined {
  const args = toolArgsView(input).args
  const command = args?.command ?? args?.cmd
  if (typeof command !== 'string') return undefined
  const match = command.trim().match(COMMAND_FILE)
  return match && isFileLikePath(match[1]) ? match[1] : undefined
}

interface ToolState {
  toolId: string
  name: string
  kind: string
  input: unknown
  locations?: { path: string; line?: number }[]
  output?: string
  status: 'running' | 'done' | 'failed' | 'stopped'
  at: number
}

/** Fold tool lifecycle events into one record per call (input and output may arrive in separate events). */
function toolStates(events: AgentEvent[]): ToolState[] {
  const calls = new Map<string, ToolState>()
  for (const ev of events) {
    if (ev.t === 'tool.start') {
      calls.set(ev.callId, { toolId: ev.callId, name: ev.name, kind: ev.kind, input: ev.input, locations: ev.locations, status: 'running', at: ev.at })
    } else if (ev.t === 'tool.update') {
      const call = calls.get(ev.callId)
      if (!call) continue
      if (ev.status) call.status = ev.status
      if (ev.output !== undefined) call.output = ev.output
      if (ev.input !== undefined) call.input = ev.input
      // the merged wire event may carry locations on the update as well
      const raw = ev as unknown as { locations?: { path: string; line?: number }[] }
      if (raw.locations) call.locations = raw.locations
    }
  }
  return [...calls.values()]
}

/**
 * Real engines wrap a file read in a transport envelope (`<path>…</path>\n<type>file</type>\n<content>…</content>`) and
 * often prefix every line with its 1-based number. The reader shows the file itself (and adds its own line numbers), so
 * strip the envelope and the source numbering. Pure + unit-checked in live-api.mjs.
 */
export function cleanReadOutput(text: string): string {
  let body = text
  const open = body.indexOf('<content>')
  if (open >= 0) {
    const close = body.lastIndexOf('</content>')
    body = close > open ? body.slice(open + '<content>'.length, close) : body.slice(open + '<content>'.length)
  } else {
    body = body.replace(/^<path>[^<]*<\/path>\s*/i, '').replace(/^<type>[^<]*<\/type>\s*/i, '')
  }
  body = body.replace(/^\s*\d+: ?/gm, '')
  return body.replace(/^\n+/, '').replace(/\s+$/, '')
}

const targetOf = (call: ToolState, path: string): FileTarget => ({
  toolId: call.toolId,
  path,
  text: cleanReadOutput(call.output ?? ''),
  eof: call.status !== 'running',
  at: call.at,
  name: call.name,
})

/**
 * Every clickable file path inside tool rows (`input.path` / `input.file_path` / `locations[].path`), one target per
 * path. Clicking any of these opens it in the Files tab — no read-tool filter, because an edit tool's path is useful too.
 */
export function fileTargets(events: AgentEvent[]): FileTarget[] {
  const out: FileTarget[] = []
  const seen = new Set<string>()
  for (const call of toolStates(events)) {
    for (const path of toolFilePaths(call.input, call.locations)) {
      const key = `${call.toolId}\u0000${path}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(targetOf(call, path))
    }
  }
  return out
}

/** Tool names that mean "the agent is handing this file to the user" (DSH `present`, platform aliases). */
const PRESENT_LIKE = /^(?:present|present_files?|present_file|presentFile|deliverable|deliver_files?)$/i

/** One file the AGENT chose to show the owner (not every file it happened to read while working). */
export interface PresentedFile {
  path: string
  description?: string
  /** Optional human-friendly title and device/hub attribution (used by acceptance card deliverables). */
  title?: string
  deviceId?: string
  deviceName?: string
  attachmentId?: string
  byteSize?: number
  mtimeMs?: number
  knownKind?: 'file' | 'dir' | 'symlink' | 'other'
  mimeType?: string
  sha256?: string
  /** The presenting tool call (or synthetic card source); one panel entry per call+path. */
  toolId: string
  at: number
}

/**
 * Files the agent explicitly presents to the owner (`present({files:[{path,description}]})`, DSH deliverables). Reading a
 * file while working is NOT a presentation: the Files tab only shows explicit deliveries plus files the owner opens.
 * Pure + unit-checked in live-api.mjs.
 */
export function presentedFiles(events: AgentEvent[]): PresentedFile[] {
  const out: PresentedFile[] = []
  const seen = new Set<string>()
  for (const call of toolStates(events)) {
    if (!PRESENT_LIKE.test(call.name)) continue
    const args = toolArgsView(call.input).args
    const raw = args?.files ?? args?.paths ?? args?.file ?? args?.path
    const list: unknown[] = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]
    for (const item of list) {
      const record = item !== null && typeof item === 'object' ? item as Record<string, unknown> : undefined
      const path = typeof item === 'string' ? item : record?.path ?? record?.file ?? record?.file_path
      if (typeof path !== 'string' || !isFileLikePath(path)) continue
      const key = `${call.toolId}\u0000${path}`
      if (seen.has(key)) continue
      seen.add(key)
      const description = record?.description ?? record?.label ?? record?.title
      out.push({ path, toolId: call.toolId, at: call.at, ...(typeof description === 'string' && description !== '' ? { description } : {}) })
    }
  }
  return out
}

/**
 * The events a child subagent lane owns: `agentPath` exactly `[childId]` (contract §2 detail rule). Nested lanes
 * (`[parent, child]`) belong to the parent's lane, not to the child's own detail view.
 */
export function laneEvents(events: AgentEvent[], childId: string | undefined): AgentEvent[] {
  if (!childId) return []
  return events.filter((ev) => Array.isArray(ev.agentPath) && ev.agentPath.length === 1 && ev.agentPath[0] === childId)
}

/**
 * The child's transcript: its lane events stripped of `agentPath` and folded as a root transcript, so the quiet
 * Transcript primitives (turn chrome, tool rows, notices) render exactly like the parent conversation.
 */
export function laneTranscript(events: AgentEvent[], childId: string | undefined): Transcript {
  const lane = laneEvents(events, childId).map((ev) => {
    const { agentPath: _ignored, ...rest } = ev
    void _ignored
    return rest as AgentEvent
  })
  return foldEvents(lane)
}

const statusFromActivity = (activity: SubagentEntry['activity']): SubagentStatus | undefined =>
  activity === 'running' ? 'running' : activity === 'inactive' ? 'inactive' : undefined

/**
 * Read-only fallback for engines without a subagent API: the fold already builds one `AgentGroupNode` per lane with
 * its name/status/depth (from `agentPath`, `task_started`, `session_linked`), so walk that tree. Lanes that only have
 * a `session_linked` event and no activity yet are added from the raw protocol events.
 */
export function deriveSubagents(events: AgentEvent[]): SubagentEntry[] {
  if (!events.length) return []
  const out: SubagentEntry[] = []
  const seen = new Set<string>()
  const push = (entry: SubagentEntry) => {
    if (!entry.id || seen.has(entry.id)) return
    seen.add(entry.id)
    out.push(entry)
  }
  const tree = foldEvents(events)
  const walk = (nodes: typeof tree.nodes, parentId?: string) => {
    for (const node of nodes) {
      if (node.k !== 'agent') continue
      const path = node.path
      const id = path[path.length - 1]
      if (!id) continue
      const status: SubagentStatus = node.status === 'running' ? 'running' : node.status === 'failed' ? 'failed' : 'inactive'
      const fallbackName = node.name && node.name !== id && node.name !== path.join('/') ? node.name : undefined
      push({
        id,
        ...(fallbackName ? { name: fallbackName } : {}),
        mode: 'unknown',
        activity: status === 'running' ? 'running' : 'inactive',
        status,
        ...(parentId ? { parentId } : {}),
        depth: path.length,
        hasChildren: node.nodes.some((child) => child.k === 'agent'),
      })
      walk(node.nodes, id)
    }
  }
  walk(tree.nodes)
  // Track completed/failed tasks and non-agent tasks (shell/workflow/tool/other) so background shells never appear as subagents.
  const endedTasks = new Map<string, 'completed' | 'failed' | 'stopped'>()
  const nonAgentIds = new Set<string>()
  for (const ev of events) {
    if (ev.t === 'task.end') endedTasks.set(ev.taskId, ev.status)
    else if (ev.t === 'task.start' && ev.taskType !== undefined && ev.taskType !== 'agent') {
      nonAgentIds.add(ev.taskId)
      if (ev.childSessionId) nonAgentIds.add(ev.childSessionId)
      if (ev.toolCallId) nonAgentIds.add(ev.toolCallId)
    }
  }
  // `session_linked` without any lane activity (or `task_started` before its first token): still a row.
  for (const ev of events) {
    if (ev.t === 'agent.link') {
      if (nonAgentIds.has(ev.child)) continue
      push({ id: ev.child, mode: 'unknown', status: 'inactive', ...(ev.parent ? { parentId: ev.parent } : {}) })
    } else if (ev.t === 'task.start') {
      if (ev.taskType !== undefined && ev.taskType !== 'agent') continue
      const id = ev.childSessionId ?? ev.taskId
      if (!id) continue
      const ended = endedTasks.get(ev.taskId)
      const status: SubagentStatus = ended !== undefined
        ? (ended === 'failed' ? 'failed' : 'inactive')
        : (ev.background ? 'running' : 'inactive')
      push({
        id,
        ...(ev.description ? { name: formatAgentName(ev.description) ?? ev.description } : {}),
        mode: 'unknown',
        activity: status === 'running' ? 'running' : 'inactive',
        status,
        depth: 1,
      })
    }
  }
  // `collab.*` tool calls name their children even when no lane/task event arrived (and before any token): keep them visible.
  const toolStatus = new Map<string, string>()
  for (const ev of events) if (ev.t === 'tool.update' && ev.status !== undefined) toolStatus.set(ev.callId, ev.status)
  for (const ev of events) {
    if (ev.t !== 'tool.start' || !/^(collab\.|subagent\.)/.test(ev.name)) continue
    const call = subagentCallOf(ev.name, ev.input)
    if (call === undefined || call.action === 'list') continue
    const running = (toolStatus.get(ev.callId) ?? 'running') === 'running'
    for (const id of call.receivers) {
      push({ id, mode: 'unknown', activity: running ? 'running' : 'inactive', status: running ? 'running' : 'inactive', depth: 1, ...(call.prompt ? { name: formatAgentName(call.prompt) ?? call.prompt } : {}) })
    }
  }
  return out
}

/**
 * Merge the hub list (authoritative: order, name/label, mode, activity, parent/depth) with the event-derived fallback.
 * Dedupe by `id`; API fields win; derived-only rows are kept after the API rows so codex/claude stay visible even when
 * `supported:false`. `status` is the single display field: API activity wins, otherwise the derived status.
 */
export function mergeSubagents(api: readonly SubagentEntry[] | null | undefined, derived: readonly SubagentEntry[]): SubagentEntry[] {
  const byId = new Map<string, SubagentEntry>()
  for (const entry of derived) if (entry?.id && !byId.has(entry.id)) byId.set(entry.id, entry)
  const out: SubagentEntry[] = []
  const used = new Set<string>()
  for (const entry of Array.isArray(api) ? api : []) {
    if (!entry || typeof entry.id !== 'string' || !entry.id || used.has(entry.id)) continue
    used.add(entry.id)
    const fallback = byId.get(entry.id)
    const mode: SubagentMode = entry.mode ?? fallback?.mode ?? 'unknown'
    const name = entry.name ?? entry.label ?? fallback?.name
    const label = entry.label ?? fallback?.label
    const status = statusFromActivity(entry.activity) ?? fallback?.status ?? (fallback?.activity === 'running' ? 'running' : 'inactive')
    out.push({
      id: entry.id,
      ...(name !== undefined ? { name } : {}),
      ...(label !== undefined ? { label } : {}),
      mode,
      ...(entry.activity !== undefined ? { activity: entry.activity } : fallback?.activity !== undefined ? { activity: fallback.activity } : {}),
      ...(entry.parentId ?? fallback?.parentId ? { parentId: entry.parentId ?? fallback?.parentId } : {}),
      ...(entry.depth ?? fallback?.depth ? { depth: entry.depth ?? fallback?.depth } : {}),
      ...(entry.hasChildren ?? fallback?.hasChildren ? { hasChildren: entry.hasChildren ?? fallback?.hasChildren } : {}),
      status,
    })
  }
  for (const entry of derived) {
    if (!entry?.id || used.has(entry.id)) continue
    used.add(entry.id)
    out.push({
      ...entry,
      mode: entry.mode ?? 'unknown',
      status: entry.status ?? statusFromActivity(entry.activity) ?? 'inactive',
    })
  }
  return out
}

/** Display status of a merged row (failed is informational; activity is the hub's truth when present). */
export function entryStatus(entry: Pick<SubagentEntry, 'activity' | 'status'>): SubagentStatus {
  return statusFromActivity(entry.activity) ?? entry.status ?? 'inactive'
}

/**
 * Stable signature over ONLY the events that can change the live subagent catalog.
 * Ignores root text/thought deltas, usage, state/idle transitions (including process crash exits),
 * and error notices so passive `/subagents` refreshes never form a feedback loop with crashed processes.
 */
export function subagentRefreshSignature(events: readonly AgentEvent[]): string {
  let count = 0
  let lastAt = 0
  let lastType = ''
  const agentToolIds = new Set<string>()
  for (const ev of events) {
    let relevant = false
    if (ev.agentPath && ev.agentPath.length > 0) {
      relevant = true
    } else if (ev.t === 'agent.link' || ev.t === 'task.start' || ev.t === 'task.update' || ev.t === 'task.end') {
      relevant = true
    } else if (ev.t === 'tool.start' && subagentCallOf(ev.name, ev.input) !== undefined) {
      agentToolIds.add(ev.callId)
      relevant = true
    } else if (ev.t === 'tool.update' && ev.status !== undefined && agentToolIds.has(ev.callId)) {
      relevant = true
    } else if (ev.t === 'turn.end' && ev.reason === 'done') {
      relevant = true
    }
    if (relevant) {
      count++
      lastAt = ev.at ?? 0
      lastType = ev.t
    }
  }
  return `${count}:${lastAt}:${lastType}`
}

/** Markdown files render as Markdown; files with a known grammar render as highlighted code; everything else is text. */
export type PreviewKind = 'markdown' | 'code' | 'text'

const MARKDOWN_FILE = /\.(?:md|markdown|mdx|mdown|mkd)$/i

/** Preview kind from a path alone: known grammar → highlighted code, markdown → document, everything else → text. */
export function previewKind(path: string): PreviewKind {
  if (MARKDOWN_FILE.test(path)) return 'markdown'
  return languageForPath(path) !== undefined ? 'code' : 'text'
}

/** Cheap text/binary sniff for tool output that is not really text (binary or mostly control bytes). */
export function isBinaryText(text: string): boolean {
  if (!text) return false
  if (text.includes('\u0000')) return true
  let control = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 9 || code === 10 || code === 13) continue
    if (code < 32 || code === 0xfffd) control++
  }
  return control / text.length > 0.05
}

/** One-line display name fallback: the contract example is 「子智能体 3f2a」 (last 4 chars of the durable id). */
export function shortId(id: string): string {
  const compact = id.replace(/[^A-Za-z0-9]/g, '')
  return compact.length > 4 ? compact.slice(-4) : compact || id
}

export interface SessionFileChange {
  path: string
  isNew: boolean
  added: number
  removed: number
  diffs: ToolDiff[]
  at: number
}

/**
 * Aggregate every applied Edit / Write / Patch diff emitted in the current session (including subagent lanes)
 * into a deduplicated, most-recently-edited-first list for the Changes tab.
 * Excludes failed/stopped edits and composes chained per-file snapshots so counts match `TurnDiffRollup`.
 */
export function deriveSessionChanges(events: readonly AgentEvent[]): SessionFileChange[] {
  const tr = foldEvents(events)
  const rawByPath = new Map<string, { diffs: ToolDiff[]; at: number }>()
  const visit = (nodes: Transcript['nodes']) => {
    for (const n of nodes) {
      if (n.k === 'agent') {
        visit(n.nodes)
        continue
      }
      if (n.k !== 'tool') continue
      if (n.status === 'failed' || n.status === 'stopped') continue
      const diffs = toolDiffs(n)
      for (const d of diffs) {
        const p = d.path?.trim()
        if (!p) continue
        const existing = rawByPath.get(p)
        if (existing) {
          existing.diffs.push(d)
          existing.at = Math.max(existing.at, n.at)
        } else {
          rawByPath.set(p, { diffs: [d], at: n.at })
        }
      }
    }
  }
  visit(tr.nodes)
  const out: SessionFileChange[] = []
  for (const [path, entry] of rawByPath) {
    const diffs = composeFileDiffs(entry.diffs)
    let added = 0
    let removed = 0
    for (const d of diffs) {
      const stats = countDiffLines(d)
      added += stats.added
      removed += stats.removed
    }
    const first = diffs[0]
    if (added === 0 && removed === 0 && first?.oldText !== null) continue
    const isNew = first !== undefined && (first.oldText === null || (first.oldText === '' && first.newText.length > 0))
    out.push({
      path,
      isNew,
      added,
      removed,
      diffs,
      at: entry.at,
    })
  }
  return out.sort((a, b) => b.at - a.at)
}
