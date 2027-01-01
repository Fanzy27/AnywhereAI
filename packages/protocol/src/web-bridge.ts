/**
 * Protocol events ⇄ web `AgentEvent` (platform/web/src/lib/agentEvents.ts; see agent-event.ts for the v2 superset).
 * Own work; behaviour of the OAR→AgentEvent part replaces and extends web/src/lib/oarBridge.ts (Apache-2.0 reference: OAR session
 * view `observe/session-view-tools.ts` for tool-input merging rules: delta accumulates and sets inputPartial, complete input
 * replaces and clears it, progress becomes the output preview).
 *
 *  - `createAgentEventProjector()` is a small state machine (turn numbers, open text/thought ids, tool-input merging, pending
 *    requests). `toAgentEvents(list)` folds a whole list through one projector.
 *  - Sub-agents are NOT dropped: events with a non-empty agentPath are projected with `agentPath` set, and their tool/text ids
 *    are namespaced by lane (`<path>#<id>`) so (agentPath, callId) stays unique. They never start/end the root turn.
 *  - `fromAgentEvent()` turns web events back into protocol drafts (mock runs, demo history, hub-originated messages). It is lossless
 *    for events whose `tool.start.input` is a string (non-string inputs are JSON-stringified).
 */
import type { SessionEvent, SessionEventDraft, ApprovalOption } from './events.ts'
import type { AgentEvent, ToolKind } from './agent-event.ts'
import type { TurnTrigger, WorkingMode } from './background-tasks.ts'
export type { SlashCommandDecl, AgentModeDecl, CommandSource, CommandScope } from './commands.ts'
export type { AgentEvent } from './agent-event.ts'
import { failureInfoOf } from './failure.ts'
import { nativeQuestionReply } from './native-question.ts'
import { canonicalizeToolStart, classifyTool } from './tool-semantics.ts'
import { boundText } from './bounded.ts'

type Src = SessionEvent | SessionEventDraft

export function toolKindOf(tool: string, input?: unknown, server?: string): ToolKind {
  const sem = classifyTool(tool, input, { server })
  if (sem.category !== 'other') return sem.kind
  // Unrecognised name: keep the legacy substring guess so runtimes with exotic tool names do not regress to a bare "other".
  const s = tool.toLowerCase()
  if (/read|view|cat/.test(s)) return 'read'
  if (/edit|write|patch|apply|multiedit/.test(s)) return 'edit'
  if (/bash|shell|exec|command|terminal/.test(s)) return 'run'
  if (/grep|glob|search|find/.test(s)) return 'search'
  if (/web|fetch|browse/.test(s)) return 'web'
  return 'other'
}

const laneKey = (path: readonly string[]): string => path.join('/')
export const laneId = (path: readonly string[], id: string): string => (path.length ? `${laneKey(path)}#${id}` : id)
const SYNTH_ALLOW_DENY: ApprovalOption[] = [{ id: 'allow_once', kind: 'allow_once', name: 'Allow once' }, { id: 'deny', kind: 'deny', name: 'Deny' }]

/**
 * Tool arguments reach the hub as a JSON string (every adapter stringifies) and the transcript renders them as objects.
 * Parse once here so the UI never prints a raw JSON blob or an empty `{}` tree:
 *  - `'{}'` / `''` / `null` → undefined (a call with no arguments shows no argument tree);
 *  - valid JSON object/array → the parsed value;
 *  - anything unparsable → the original string (streaming partial arguments stay readable).
 */
export function parseToolInput(input: unknown): unknown {
  if (input === undefined || input === null) return undefined
  if (typeof input === 'object') return Object.keys(input as object).length > 0 ? input : undefined
  if (typeof input !== 'string') return input
  const s = input.trim()
  if (!s || s === '{}' || s === 'null') return undefined
  try {
    const v: unknown = JSON.parse(s)
    if (Array.isArray(v)) return v.length > 0 ? v : undefined
    if (v && typeof v === 'object') return Object.keys(v as object).length > 0 ? v : undefined
    return input                     // a primitive is not an argument object: keep the raw text
  } catch { return input }
}

/** One-line summary used when a runtime sends no `title`: prefer the argument field a human recognises. */
export function toolTitleOf(input: unknown, fallback?: string): string | undefined {
  const args = parseToolInput(input)
  if (!args || typeof args !== 'object') return typeof args === 'string' && args.trim() ? args.trim().slice(0, 120) : fallback
  const o = args as Record<string, unknown>
  for (const key of ['command', 'cmd', 'file_path', 'path', 'query', 'pattern', 'url', 'description', 'name']) {
    const v = o[key]
    if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 120)
  }
  return fallback
}

interface Lane { text?: { id: string; native?: string }; thought?: { id: string; native?: string } }
type Pending = 'approval' | 'question' | 'unknown'

export interface AgentEventProjector {
  push(e: Src): AgentEvent[]
  /** Current root turn number. */
  readonly turn: number
}

export function createAgentEventProjector(): AgentEventProjector {
  let turn = 0, running = false, counter = 0
  let workingMode: WorkingMode | undefined
  const lanes = new Map<string, Lane>()
  const streamed = new Map<string, string>()      // tool input fragments (delta accumulation)
  const outputs = new Map<string, string>()       // tool output preview (outputDelta accumulation)
  const pending = new Map<string, Pending>()      // requestId → kind
  const persistent = new Set<string>()
  const questionCalls = new Map<string,string>()

  const lane = (path: readonly string[]): Lane => { const k = laneKey(path); let l = lanes.get(k); if (!l) { l = {}; lanes.set(k, l) } return l }

  function push(e: Src): AgentEvent[] {
    const path = e.agentPath
    const root = path.length === 0
    const base = { at: e.receivedAt, ...('seq' in e && typeof e.seq === 'number' ? { seq: e.seq } : {}), ...(root ? {} : { agentPath: [...path] }) }
    const out: AgentEvent[] = []
    const L = lane(path)
    const endText = (): void => { if (L.text) { out.push({ t: 'text.end', id: L.text.id, ...base }); L.text = undefined } }
    const settle = (): void => {
      const state = pending.size ? 'waiting_user' : running ? 'running' : 'idle'
      out.push({ t: 'state', state, ...(state === 'running' && workingMode ? { workingMode } : {}), ...base })
    }
    const startTurn = (n?: number, explicit = false, trigger?: TurnTrigger): void => {
      if (running) {
        // `turn_active` is a mid-turn heartbeat or background wakeup resume: never double-start,
        // but if we were yielded in `monitoring`, transition back to active foreground running so
        // the UI resumes the foreground clock and clears the passive monitoring indicator.
        if (!explicit) {
          if (workingMode !== undefined) {
            workingMode = undefined
            settle()
          }
          return
        }
        for (const l of lanes.values()) { if (l.text) { out.push({ t: 'text.end', id: l.text.id, ...base }); l.text = undefined } }
        out.push({ t: 'turn.end', turn, reason: 'done', ...base })
        running = false
        workingMode = undefined
        lanes.clear()
      }
      turn = n !== undefined && n > turn ? n : turn + 1
      running = true; workingMode = undefined; lanes.clear()
      out.push({ t: 'turn.start', turn, ...(trigger ? { trigger } : {}), ...base }, { t: 'state', state: 'running', ...base })
    }

    switch (e.kind) {
      case 'user_message': {
        const reply=nativeQuestionReply(e.input)
        if(reply){
          const requestId=questionCalls.get(reply.requestId)??reply.requestId
          if(!questionCalls.has(reply.requestId)){out.push({t:'question.request',requestId,questions:reply.questions,...base});questionCalls.set(reply.requestId,requestId)}
          out.push({t:'question.resolve',requestId,answers:reply.answers,by:'user',...base});pending.delete(requestId);persistent.delete(requestId);settle();break
        }
        const from = e.origin?.source === 'chief' ? ('chief' as const) : ('you' as const)
        out.push({
          t: 'user',
          id: e.inputId ?? e.nativeMessageId ?? `u${String(('seq' in e && e.seq) || e.receivedAt)}`,
          text: e.input,
          from,
          ...(e.origin ? { origin: e.origin } : {}),
          ...(e.attachments ? { attachments: e.attachments.map((x) => ({ id: x.id, name: x.name, kind: x.kind, ...(x.mediaType !== undefined ? { mediaType: x.mediaType } : {}), ...(x.size !== undefined ? { size: x.size } : {}), ...(x.ref !== undefined ? { ref: x.ref } : {}) })) } : {}),
          ...(e.reviewComments?.length ? { reviewComments: e.reviewComments } : {}),
          ...(e.quoteRefs?.length ? { quoteRefs: e.quoteRefs } : {}),
          ...base,
        })
        break
      }
      case 'turn_started': if (root) startTurn(e.turn, true, e.trigger); break
      case 'turn_active': if (root) startTurn(undefined, false); break
      case 'turn_yielded': {
        if (!root) break
        for (const l of lanes.values()) { if (l.text) { out.push({ t: 'text.end', id: l.text.id, ...base }); l.text = undefined }; l.thought = undefined }
        if (!running) {
          turn = turn + 1
          running = true
          out.push({ t: 'turn.start', turn, ...base })
        }
        workingMode = e.mode === 'monitoring' ? 'monitoring' : undefined
        out.push({ t: 'turn.yield', turn, mode: e.mode, ...(e.activeTasks !== undefined ? { activeTasks: e.activeTasks } : {}), ...base })
        settle()
        break
      }
      case 'turn_ended': {
        if (!root) break
        for (const l of lanes.values()) { if (l.text) { out.push({ t: 'text.end', id: l.text.id, ...base }); l.text = undefined } }
        const o = e.outcome
        const reason = o.kind === 'completed' ? 'done' : o.kind === 'aborted' ? 'cancelled' : o.failure === 'input_too_large' ? 'overflow' : 'error'
        // When `turn_ended` closes an active turn, keep the active turn number so `turn.end.turn === turn.start.turn`
        // (even if the runtime omitted `turn` on `turn_started` and stamped a higher digest counter on `turn_ended`).
        // When `turn_ended` arrives orphaned (`!running`), allocate a fresh turn number so it never overwrites a prior
        // completed turn's timestamp or duration.
        const endTurn = running
          ? turn
          : (e.turn !== undefined && e.turn > turn ? e.turn : turn + 1)
        if (endTurn > turn) turn = endTurn
        out.push({
          t: 'turn.end', turn: endTurn, reason,
          ...(o.kind === 'failed' ? { error: o.reason, failure: { class: o.failure, ...(o.status !== undefined ? { status: o.status } : {}), ...(o.resetsAt ? { resetsAt: o.resetsAt } : {}), ...(o.credential ? { credential: o.credential } : {}) } } : {}),
          ...base,
        })
        for (const id of pending.keys()) if (!persistent.has(id)) pending.delete(id)
        workingMode = undefined
        out.push({ t: 'state', state: pending.size ? 'waiting_user' : 'idle', ...base })
        running = false; lanes.clear()
        break
      }
      case 'text_delta': {
        if (L.text && e.messageId !== undefined && L.text.native !== undefined && L.text.native !== e.messageId) endText()
        if (!L.text) L.text = { id: e.messageId !== undefined ? laneId(path, e.messageId) : laneId(path, `m${String(('seq' in e && typeof e.seq === 'number') ? e.seq : `${String(turn)}_${String(++counter)}`)}`), ...(e.messageId !== undefined ? { native: e.messageId } : {}) }
        out.push({ t: 'text.delta', id: L.text.id, text: e.text, ...base })
        break
      }
      case 'text_end': out.push({ t: 'text.end', id: e.id, ...base }); break
      case 'reasoning': {
        if (L.thought && e.messageId !== undefined && L.thought.native !== undefined && L.thought.native !== e.messageId) L.thought = undefined
        if (!L.thought) L.thought = { id: laneId(path, e.messageId ?? `th${String(('seq' in e && typeof e.seq === 'number') ? e.seq : `${String(turn)}_${String(++counter)}`)}`), ...(e.messageId !== undefined ? { native: e.messageId } : {}) }
        out.push({ t: 'thought.delta', id: L.thought.id, text: e.content.kind === 'text' ? e.content.text : '', ...(e.content.kind === 'text' ? {} : { redacted: true }), ...base })
        break
      }
      case 'tool_call_started': {
        endText(); L.thought = undefined
        const id = laneId(path, e.callId)
        const input = parseToolInput(e.input)
        const displayName = e.toolName ?? e.tool
        const canon = canonicalizeToolStart(displayName, input ?? e.input, { server: e.server, hintKind: e.toolKind }, e.locations)
        const server = e.server ?? canon.server
        const rawTool = server && e.tool && e.tool !== displayName ? e.tool : undefined
        const resolvedLocations = e.locations ?? canon.locations
        out.push({
          t: 'tool.start', callId: id, name: displayName, kind: e.toolKind ?? toolKindOf(displayName, e.input, server),
          ...(server ? { server } : {}),
          ...(rawTool ? { rawTool } : {}),
          ...(e.title !== undefined ? { title: e.title } : canon.title !== undefined ? { title: canon.title } : toolTitleOf(e.input) ? { title: toolTitleOf(e.input) } : {}),
          ...(input !== undefined ? { input } : {}), ...(resolvedLocations ? { locations: resolvedLocations } : {}), ...base,
        })
        break
      }
      case 'tool_call_input_delta': {
        const id = laneId(path, e.callId); const acc = (streamed.get(id) ?? '') + e.delta; streamed.set(id, acc)
        out.push({ t: 'tool.update', callId: id, input: acc, inputPartial: true, ...base }); break
      }
      case 'tool_call_input': {
        const id = laneId(path, e.callId); streamed.delete(id)
        const input = parseToolInput(e.input)
        out.push({ t: 'tool.update', callId: id, ...(input !== undefined ? { input } : {}), inputPartial: false, ...base }); break
      }
      case 'tool_call_progress': {
        const id = laneId(path, e.callId)
        let output = e.output
        if (output === undefined && e.outputDelta !== undefined) { output = (outputs.get(id) ?? '') + e.outputDelta }
        if (output !== undefined) { outputs.set(id, output); out.push({ t: 'tool.update', callId: id, output, status: 'running', ...base }) }
        break
      }
      case 'tool_call_ended': {
        const id = laneId(path, e.callId)
        const rawText = e.content?.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n')
        const bounded = rawText !== undefined && rawText.length > 131_072 ? boundText(rawText, 131_072, { mode: 'head-tail' }) : undefined
        const text = bounded ? bounded.text : rawText
        const failed = e.result === 'failed' || (e.exitCode !== undefined && e.exitCode !== null && e.exitCode !== 0)
        const pendingRaw = streamed.get(id)
        streamed.delete(id); outputs.delete(id)
        const parsedPending = pendingRaw !== undefined ? parseToolInput(pendingRaw) : undefined
        out.push({
          t: 'tool.update', callId: id, status: failed ? 'failed' : 'done',
          ...(pendingRaw !== undefined ? { inputPartial: false, ...(parsedPending !== undefined ? { input: parsedPending } : {}) } : {}),
          ...(text !== undefined ? { output: text } : {}),
          ...(bounded?.truncated ? { outputTruncated: true, outputBytes: bounded.originalBytes } : {}),
          ...(e.diff ? { diff: e.diff } : {}), ...(typeof e.exitCode === 'number' ? { exitCode: e.exitCode } : {}), ...base,
        })
        break
      }
      case 'session_linked': out.push({ t: 'agent.link', parent: e.parent, child: e.child, via: e.via, ...base }); break
      case 'task_started': out.push({ t: 'task.start', taskId: e.taskId, taskType: e.taskType, ...(e.nativeType ? { nativeType: e.nativeType } : {}), ...(e.model ? { model: e.model } : {}), ...(e.effort ? { effort: e.effort } : {}), ...(e.cwd ? { cwd: e.cwd } : {}), ...(e.description ? { description: e.description } : {}), ...(e.toolCallId ? { toolCallId: laneId(path, e.toolCallId) } : {}), ...(e.childSessionId ? { childSessionId: e.childSessionId } : {}), ...(e.background !== undefined ? { background: e.background } : {}), ...(e.persistent !== undefined ? { persistent: e.persistent } : {}), ...(e.stoppable !== undefined ? { stoppable: e.stoppable } : {}), ...base }); break
      case 'task_updated': out.push({ t: 'task.update', taskId: e.taskId, ...(e.nativeType ? { nativeType: e.nativeType } : {}), ...(e.background !== undefined ? { background: e.background } : {}), ...(e.persistent !== undefined ? { persistent: e.persistent } : {}), ...(e.stoppable !== undefined ? { stoppable: e.stoppable } : {}), ...(e.model ? { model: e.model } : {}), ...(e.effort ? { effort: e.effort } : {}), ...(e.cwd ? { cwd: e.cwd } : {}), ...(e.status ? { status: e.status } : {}), ...(e.description ? { description: e.description } : {}), ...(e.error ? { error: e.error } : {}), ...base }); break
      case 'task_ended': out.push({ t: 'task.end', taskId: e.taskId, status: e.status, ...(e.summary ? { summary: e.summary } : {}), ...base }); break
      case 'compaction_started': out.push({ t: 'compaction', status: 'started', ...base }); break
      case 'compaction_ended': out.push({ t: 'compaction', status: e.outcome === 'completed' ? 'done' : e.outcome, ...base }); break
      case 'retry': out.push({ t: 'retry', attempt: e.attempt, ...(e.maxAttempts !== undefined ? { maxAttempts: e.maxAttempts } : {}), ...(e.delayMs !== undefined ? { delayMs: e.delayMs } : {}), ...(e.reason ? { reason: e.reason } : {}), ...base }); break
      case 'usage': {
        const c = e.usage.context, t = e.usage.tokens
        out.push({ t: 'usage', ...(c?.tokens != null ? { used: c.tokens } : {}), ...(c?.contextWindow != null ? { window: c.contextWindow } : {}), ...(t ? { tokens: { input: t.input, output: t.output } } : {}), ...base }); break
      }
      case 'model': out.push({ t: 'info', model: e.model, ...base }); break
      case 'effort': out.push({ t: 'info', effort: e.effort, ...base }); break
      case 'service_tier': out.push({ t: 'info', serviceTier: e.serviceTier, ...base }); break
      case 'goal_changed': out.push({ t: 'info', goal: e.goal, ...base }); break
      case 'app_request': {
        if (e.requestKind === 'service') break
        endText(); L.thought = undefined
        if (e.requestKind === 'question') {
          if(e.callId)questionCalls.set(e.callId,e.requestId)
          if (e.persistent) persistent.add(e.requestId)
          pending.set(e.requestId, 'question')
          out.push({ t: 'question.request', requestId: e.requestId, questions: e.questions ?? [{ id: 'q1', text: e.action ?? e.detail ?? e.type, options: [] }], ...(e.persistent ? { persistent: true } : {}), ...base })
        } else {
          pending.set(e.requestId, e.requestKind === 'approval' ? 'approval' : 'unknown')
          const options = e.options ?? (e.requestKind === 'approval' ? SYNTH_ALLOW_DENY : [])
          out.push({
            t: 'approval.request', requestId: e.requestId, ...(e.callId ? { callId: laneId(path, e.callId) } : {}), action: e.action ?? e.type, ...(e.detail ? { detail: e.detail } : {}),
            options, requestKind: e.requestKind, ...(e.optionsSource ?? (e.requestKind === 'approval' ? 'synthesized' : undefined) ? { optionsSource: e.optionsSource ?? 'synthesized' } : {}), ...base,
          })
        }
        if (e.requestKind !== 'unknown') out.push({ t: 'state', state: 'waiting_user', ...base })
        break
      }
      case 'app_answered': {
        persistent.delete(e.requestId)
        const kind = pending.get(e.requestId); pending.delete(e.requestId)
        const declined = e.decision === 'deny' || e.decision === 'cancelled'
        out.push(kind === 'question'
          ? { t: 'question.resolve', requestId: e.requestId, answers: {}, ...(declined ? { declined: true } : {}), by: 'auto', ...base }
          : { t: 'approval.resolve', requestId: e.requestId, decision: e.decision ?? 'unknown', by: 'auto', ...(e.optionId ? { optionId: e.optionId } : {}), ...base })
        settle(); break
      }
      case 'app_resolved': {
        persistent.delete(e.requestId)
        const kind = pending.get(e.requestId); pending.delete(e.requestId)
        const declined = e.decision === 'deny'
        out.push(e.answers !== undefined || kind === 'question'
          ? { t: 'question.resolve', requestId: e.requestId, answers: e.answers ?? {}, ...(declined && e.answers === undefined ? { declined: true } : {}), by: e.by, ...base }
          : { t: 'approval.resolve', requestId: e.requestId, decision: e.decision ?? 'unknown', by: e.by, ...(e.optionId ? { optionId: e.optionId } : {}), ...(e.message ? { message: e.message } : {}), ...base })
        settle(); break
      }
      case 'app_request_cancelled': pending.delete(e.requestId); persistent.delete(e.requestId); out.push({ t: 'request.cancel', requestId: e.requestId, ...base }); settle(); break
      case 'input_queued': out.push({ t: 'input.state', inputId: e.inputId, state: 'queued', ...base }); break
      case 'input_handled': out.push({ t: 'input.state', requestId: e.requestId, ...(e.inputId ? { inputId: e.inputId } : {}), state: 'handled', ...base }); break
      case 'input_dropped': out.push({ t: 'input.state', ...(e.inputId ? { inputId: e.inputId } : {}), ...(e.requestId ? { requestId: e.requestId } : {}), state: 'dropped', reason: e.reason, ...(e.failure ? { failure: e.failure } : {}), ...base }); break
      case 'input_withdrawn': out.push({ t: 'input.state', inputId: e.inputId, requestId: e.requestId, state: 'withdrawn', ...base }); break
      case 'control_rejected': out.push({ t: 'notice', tone: 'error', code: e.code, text: e.reason, ...base }); break
      case 'released': out.push({ t: 'notice', tone: 'info', code: 'released', text: e.reason, ...base }); break
      case 'exited': {
        workingMode = undefined
        if (root && running) { out.push({ t: 'turn.end', turn, reason: e.code === 0 ? 'done' : 'error', ...(e.code === 0 ? {} : { error: e.reason ?? `exit ${String(e.code)}`, failure: { class: 'runtime_exited' as const } }), ...base }); running = false; pending.clear() }
        out.push({ t: 'state', state: 'idle', ...base }); break
      }
      case 'state_changed': {
        if (root) workingMode = e.workingMode
        out.push(e.state === 'queued' || e.state === 'archived'
          ? { t: 'session.state', state: e.state, ...(e.workingMode ? { workingMode: e.workingMode } : {}), ...base }
          : { t: 'state', state: e.state, ...(e.workingMode ? { workingMode: e.workingMode } : {}), ...base })
        break
      }
      case 'plan': out.push({ t: 'plan', entries: e.entries, ...base }); break
      case 'message': out.push({ t: 'message', id: e.id, role: e.role, text: e.text, ...(e.agentId ? { agentId: e.agentId } : {}), ...(e.from ? { from: e.from } : {}), ...(e.result !== undefined ? { result: e.result } : {}), ...(e.card !== undefined ? { card: e.card } : {}), ...(e.executedOn !== undefined ? { executedOn: e.executedOn } : {}), ...base }); break
      case 'result_marked': out.push({ t: 'result', messageId: e.messageId, on: e.on, ...base }); break
      case 'notice': out.push({ t: 'notice', tone: e.tone, ...(e.code ? { code: e.code } : {}), ...(e.text ? { text: e.text } : {}), ...(e.details !== undefined ? { details: e.details } : {}), ...base }); break
      case 'doc_written': out.push({ t: 'doc.write', path: e.path, revision: e.revision, changesetId: e.changesetId, change: e.change, ...(e.session ? { session: e.session } : {}), ...base }); break
      case 'commands_updated': out.push({ t: 'commands.updated', commands: e.commands, ...(e.modes ? { modes: e.modes } : {}), ...base }); break
      case 'mode_changed': out.push({ t: 'mode.changed', ...(e.planMode !== undefined ? { planMode: e.planMode } : {}), ...(e.modeId !== undefined ? { modeId: e.modeId } : {}), ...(e.permissionMode !== undefined ? { permissionMode: e.permissionMode } : {}), ...(e.reason !== undefined ? { reason: e.reason } : {}), ...base }); break
      case 'command_result': out.push({ t: 'command.result', command: e.command, ...(e.args !== undefined ? { args: e.args } : {}), ok: e.ok, ...(e.output !== undefined ? { output: e.output } : {}), ...(e.error !== undefined ? { error: e.error } : {}), ...(e.planMode !== undefined ? { planMode: e.planMode } : {}), ...(e.modeId !== undefined ? { modeId: e.modeId } : {}), ...base }); break
      case 'unknown_runtime_event': break
    }
    return out
  }
  return { push, get turn() { return turn } }
}

/** Fold a whole list (oldest first) through one projector. */
export function toAgentEvents(events: readonly Src[]): AgentEvent[] {
  const p = createAgentEventProjector()
  return events.flatMap((e) => p.push(e))
}

/** i18n key for a failed turn's class (UI shows `failure.<class>`; auth/quota/... are distinguishable now). */
export function failureI18nKey(cls: string): string { return failureInfoOf(cls).i18nKey }

// ── AgentEvent → protocol ──────────────────────────────────────────────────────────────────────────────────────────
export interface FromAgentEventContext { sessionId: string }

export function fromAgentEvent(a: AgentEvent, ctx: FromAgentEventContext): SessionEventDraft[] {
  const env = { sessionId: ctx.sessionId, agentPath: a.agentPath ? [...a.agentPath] : [], receivedAt: a.at }
  const one = (body: object): SessionEventDraft[] => [{ ...body, ...env } as SessionEventDraft]
  switch (a.t) {
    case 'doc.write': return one({ kind: 'doc_written', path: a.path, revision: a.revision, changesetId: a.changesetId, change: a.change, ...(a.session ? { session: a.session } : {}) })
    case 'user': return one({
      kind: 'user_message',
      input: a.text,
      inputId: a.id,
      evidence: 'conversation',
      ...(a.origin ? { origin: a.origin } : {}),
      ...(a.from === 'chief' ? { origin: { kind: 'automation', source: 'chief' } } : {}),
      ...(a.attachments ? { attachments: a.attachments.map((x) => ({ id: x.id, name: x.name, kind: x.kind, ...(x.mediaType !== undefined ? { mediaType: x.mediaType } : {}), ...(x.size !== undefined ? { size: x.size } : {}), ...(x.ref !== undefined ? { ref: x.ref } : {}) })) } : {}),
      ...(a.reviewComments?.length ? { reviewComments: a.reviewComments } : {}),
      ...(a.quoteRefs?.length ? { quoteRefs: a.quoteRefs } : {}),
    })
    case 'message': return one({ kind: 'message', id: a.id, role: a.role, text: a.text, ...(a.agentId ? { agentId: a.agentId } : {}), ...(a.from ? { from: a.from } : {}), ...(a.result !== undefined ? { result: a.result } : {}), ...(a.card !== undefined ? { card: a.card } : {}), ...(a.executedOn !== undefined ? { executedOn: a.executedOn } : {}) })
    case 'turn.start': return one({ kind: 'turn_started', turn: a.turn, ...(a.trigger ? { trigger: a.trigger } : {}) })
    case 'turn.yield': return one({ kind: 'turn_yielded', mode: a.mode, ...(a.activeTasks !== undefined ? { activeTasks: a.activeTasks } : {}) })
    case 'turn.end': {
      const outcome = a.reason === 'done' ? { kind: 'completed' } : a.reason === 'cancelled' ? { kind: 'aborted' }
        : { kind: 'failed', failure: a.failure?.class ?? (a.reason === 'overflow' ? 'input_too_large' : 'unknown'), reason: a.error ?? '', ...(a.failure?.status !== undefined ? { status: a.failure.status } : {}), ...(a.failure?.resetsAt ? { resetsAt: a.failure.resetsAt } : {}), ...(a.failure?.credential ? { credential: a.failure.credential } : {}) }
      return one({ kind: 'turn_ended', turn: a.turn, outcome })
    }
    case 'text.delta': return one({ kind: 'text_delta', text: a.text, messageId: a.id })
    case 'text.end': return one({ kind: 'text_end', id: a.id })
    case 'thought.delta': return one({ kind: 'reasoning', messageId: a.id, content: a.redacted ? { kind: 'redacted' } : { kind: 'text', text: a.text } })
    case 'tool.start': {
      const input = a.input === undefined ? undefined : typeof a.input === 'string' ? a.input : JSON.stringify(a.input)
      return one({ kind: 'tool_call_started', callId: a.callId, tool: a.rawTool ?? a.name, ...(a.rawTool ? { toolName: a.name } : {}), ...(a.server ? { server: a.server } : {}), toolKind: a.kind, ...(a.title !== undefined ? { title: a.title } : {}), ...(input !== undefined ? { input } : {}), ...(a.locations ? { locations: a.locations } : {}) })
    }
    case 'tool.update': {
      const out: SessionEventDraft[] = []
      if (a.input !== undefined) {
        const input = typeof a.input === 'string' ? a.input : JSON.stringify(a.input)
        out.push(...one(a.inputPartial ? { kind: 'tool_call_input_delta', callId: a.callId, delta: input } : { kind: 'tool_call_input', callId: a.callId, input }))
      }
      if (a.status === 'done' || a.status === 'failed') {
        out.push(...one({ kind: 'tool_call_ended', callId: a.callId, result: a.status === 'done' ? 'ok' : 'failed', ...(a.output !== undefined ? { content: [{ type: 'text', text: a.output }] } : {}), ...(a.exitCode !== undefined ? { exitCode: a.exitCode } : {}), ...(a.diff ? { diff: a.diff } : {}) }))
      } else if (a.output !== undefined) out.push(...one({ kind: 'tool_call_progress', callId: a.callId, output: a.output }))
      return out
    }
    case 'plan': return one({ kind: 'plan', entries: a.entries })
    case 'approval.request': return one({ kind: 'app_request', requestId: a.requestId, type: 'approval', requestKind: a.requestKind ?? 'approval', action: a.action, ...(a.detail ? { detail: a.detail } : {}), ...(a.callId ? { callId: a.callId } : {}), options: a.options, ...(a.optionsSource ? { optionsSource: a.optionsSource } : {}) })
    case 'approval.resolve': return a.by === 'auto' || a.decision === 'cancelled' || a.decision === 'unknown'
      ? one({ kind: 'app_answered', requestId: a.requestId, by: 'auto', decision: a.decision, ...(a.optionId ? { optionId: a.optionId } : {}) })
      : one({ kind: 'app_resolved', requestId: a.requestId, by: a.by === 'chief' || a.by === 'timeout' ? a.by : 'user', decision: a.decision, ...(a.optionId ? { optionId: a.optionId } : {}) })
    case 'question.request': return one({ kind: 'app_request', requestId: a.requestId, type: 'question', requestKind: 'question', questions: a.questions, ...(a.persistent ? { persistent: true } : {}) })
    case 'question.resolve': return one({ kind: 'app_resolved', requestId: a.requestId, by: a.by === 'chief' || a.by === 'timeout' ? a.by : 'user', ...(a.declined ? { decision: 'deny' as const } : { answers: a.answers }) })
    case 'request.cancel': return one({ kind: 'app_request_cancelled', requestId: a.requestId })
    case 'usage': return one({ kind: 'usage', usage: { context: { tokens: a.used ?? null, contextWindow: a.window ?? null, percent: null }, ...(a.tokens ? { tokens: a.tokens } : {}) } })
    case 'compaction': return a.status === 'started' ? one({ kind: 'compaction_started' }) : one({ kind: 'compaction_ended', outcome: a.status === 'done' ? 'completed' : a.status === 'cancelled' ? 'aborted' : a.status })
    case 'state': return one({ kind: 'state_changed', state: a.state, ...(a.workingMode ? { workingMode: a.workingMode } : {}) })
    case 'session.state': return one({ kind: 'state_changed', state: a.state, ...(a.workingMode ? { workingMode: a.workingMode } : {}) })
    case 'result': return one({ kind: 'result_marked', messageId: a.messageId, on: a.on })
    case 'agent.link': return one({ kind: 'session_linked', parent: a.parent, child: a.child, via: a.via })
    case 'task.start': return one({ kind: 'task_started', taskId: a.taskId, taskType: a.taskType, ...(a.nativeType ? { nativeType: a.nativeType } : {}), ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}), ...(a.cwd ? { cwd: a.cwd } : {}), ...(a.description ? { description: a.description } : {}), ...(a.toolCallId ? { toolCallId: a.toolCallId } : {}), ...(a.childSessionId ? { childSessionId: a.childSessionId } : {}), ...(a.background !== undefined ? { background: a.background } : {}), ...(a.persistent !== undefined ? { persistent: a.persistent } : {}), ...(a.stoppable !== undefined ? { stoppable: a.stoppable } : {}) })
    case 'task.update': return one({ kind: 'task_updated', taskId: a.taskId, ...(a.nativeType ? { nativeType: a.nativeType } : {}), ...(a.background !== undefined ? { background: a.background } : {}), ...(a.persistent !== undefined ? { persistent: a.persistent } : {}), ...(a.stoppable !== undefined ? { stoppable: a.stoppable } : {}), ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}), ...(a.cwd ? { cwd: a.cwd } : {}), ...(a.status ? { status: a.status } : {}), ...(a.description ? { description: a.description } : {}), ...(a.error ? { error: a.error } : {}) })
    case 'task.end': return one({ kind: 'task_ended', taskId: a.taskId, status: a.status, ...(a.summary ? { summary: a.summary } : {}) })
    case 'input.state': return a.state === 'queued' && a.inputId ? one({ kind: 'input_queued', inputId: a.inputId })
      : a.state === 'handled' && a.requestId ? one({ kind: 'input_handled', requestId: a.requestId, ...(a.inputId ? { inputId: a.inputId } : {}) })
      : a.state === 'withdrawn' && a.inputId && a.requestId ? one({ kind: 'input_withdrawn', requestId: a.requestId, inputId: a.inputId })
      : a.state === 'dropped' ? one({ kind: 'input_dropped', reason: a.reason === 'runtime_refused' ? 'runtime_refused' : 'turn_interrupted', ...(a.inputId ? { inputId: a.inputId } : {}), ...(a.requestId ? { requestId: a.requestId } : {}), ...(a.failure ? { failure: a.failure } : {}) })
      : []
    case 'retry': return one({ kind: 'retry', attempt: a.attempt, ...(a.maxAttempts !== undefined ? { maxAttempts: a.maxAttempts } : {}), ...(a.delayMs !== undefined ? { delayMs: a.delayMs } : {}), ...(a.reason ? { reason: a.reason } : {}) })
    case 'info': return [
      ...(a.model ? one({ kind: 'model', model: a.model }) : []), ...(a.effort ? one({ kind: 'effort', effort: a.effort }) : []),
      ...(a.serviceTier ? one({ kind: 'service_tier', serviceTier: a.serviceTier }) : []), ...(a.goal !== undefined ? one({ kind: 'goal_changed', goal: a.goal }) : []),
    ]
    case 'notice': return one({ kind: 'notice', tone: a.tone === 'stopped' ? 'info' : a.tone === 'overflow' ? 'warn' : a.tone, ...(a.code ? { code: a.code } : {}), ...(a.text ? { text: a.text } : {}), ...(a.details !== undefined ? { details: a.details } : {}) })
    case 'commands.updated': return one({ kind: 'commands_updated', commands: a.commands, ...(a.modes ? { modes: a.modes } : {}) })
    case 'mode.changed': return one({ kind: 'mode_changed', ...(a.planMode !== undefined ? { planMode: a.planMode } : {}), ...(a.modeId !== undefined ? { modeId: a.modeId } : {}), ...(a.permissionMode !== undefined ? { permissionMode: a.permissionMode } : {}), ...(a.reason !== undefined ? { reason: a.reason } : {}) })
    case 'command.result': return one({ kind: 'command_result', command: a.command, ...(a.args !== undefined ? { args: a.args } : {}), ok: a.ok, ...(a.output !== undefined ? { output: a.output } : {}), ...(a.error !== undefined ? { error: a.error } : {}), ...(a.planMode !== undefined ? { planMode: a.planMode } : {}), ...(a.modeId !== undefined ? { modeId: a.modeId } : {}) })
  }
}
