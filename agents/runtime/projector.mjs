// Own protocol projection from DSH 0.2.2 AssistantStreamFrame/session/event contracts.
// Live deltas are append-only; durable snapshots reconcile only a matching suffix.
import { nativeQuestionReply, canonicalizeToolStart, deriveDiffs, boundText } from '@anywhereai/protocol'
/** session/event types this projector maps; everything else becomes a visible `notice`, never a silent drop. */
const KNOWN_EVENT_TYPES = new Set([
  'user/message', 'turn/start', 'assistant/message', 'assistant/attempt', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch',
  'compaction/start', 'compaction/end', 'tool/call', 'tool/result', 'turn/end',
])
/**
 * DSH core + plugin events that are runtime bookkeeping, not conversation:
 * step/request lifecycle, prompt/context assembly, approval policies, sandbox and
 * preset selection, inbox splicing, titles, retries, team/job/feedback records.
 * Their user-visible effects reach us as the mapped events above or as native
 * requests; rendering each one as a row (the old fallback) spammed the transcript.
 */
const QUIET_EVENT_TYPES = new Set([
  'step/start', 'step/end', 'request/header', 'request/context', 'system/message', 'developer/message',
  'session/end-seed', 'agent/inbox/spliced', 'model/selection', 'sandbox/mode', 'agent-preset/selected',
  'job/registered', 'job/settled', 'command/run', 'command/done', 'image/offload',
  'session/title', 'session/title-llm-request', 'todo/write', 'working-directory/change',
  'approval/asked', 'approval/decided', 'approval/policy', 'permission/preset',
  'subagent/descriptor', 'subagent/catalog', 'subagent/model-selection-policy',
  'compaction/summary', 'compaction/prune', 'feedback/record', 'feedback/message-put', 'feedback/message-delete',
  'llm/retry', 'llm/retry-started', 'team/member', 'team/task', 'team/message/queued', 'team/message/delivered',
  'goal/change', 'plan/mode', 'schedule/change', 'session-log-deepseek/delivery-accepted', 'workspace/changes',
  'usage', 'model/settings', 'turn/step', 'stream/start', 'stream/end',
])
const commonPrefix=(a,b)=>{let i=0;while(i<a.length&&i<b.length&&a[i]===b[i])i++;return i}
export class DshProjector {
  constructor(emit) {
    this.emit = emit; this.attempt = undefined; this.text = ''; this.reasoning = ''
    this.messageId = ''; this.running = false; this.lastSeq = -1; this.lastChunk = -1
    this.tools = new Set()
    /** Track started DSH tool calls so tool/result can attach derived diffs & exitCode consistently with Claude/Codex/ACP. */
    this.toolMeta = new Map()
    /** Current DSH turn (from `turn/start`); used to keep native attempt ids unique across turns. */
    this.turn = 0
    /** Unknown event types already reported for this session: one row per kind, never one per occurrence. */
    this.unknown = new Set()
  }
  expectInput(inputId,text,origin) { this.expectedInput = {inputId,text,...(origin?{origin}:{})} }
  notice(code, details) { this.emit({ kind: 'notice', tone: 'error', code, ...(details ? { details } : {}) }) }
  stream(frame) {
    if (frame?.type === 'start') {
      if (frame.attemptId === this.attempt) return
      this.attempt = frame.attemptId; this.text = ''; this.reasoning = ''
      // DSH attempt ids (`session-…:N`) restart their counter per turn, so the raw id repeats across turns. Prefix the turn:
      // the UI keys text/thought nodes by this id, and a repeat would append a later answer to an older message.
      this.messageId = String(this.turn) + ':' + String(frame.attemptId); this.lastChunk = -1
      return
    }
    if (frame?.attemptId !== this.attempt) return
    if (frame.type === 'end') {
      if (frame.outcome?.kind === 'abandoned') { this.notice('E_DSH_ATTEMPT_ABANDONED'); this.attempt = undefined }
      return
    }
    if (frame.type !== 'chunk') return
    if (Number.isSafeInteger(frame.index)) {
      if (frame.index <= this.lastChunk) return
      if (frame.index !== this.lastChunk + 1) this.notice('E_DSH_STREAM_GAP')
      this.lastChunk = frame.index
    }
    const c = frame.chunk
    if (c?.type === 'text-delta' && typeof c.text === 'string') { this.text += c.text; this.emit({ kind: 'text_delta', messageId: this.messageId, text: c.text }) }
    if (c?.type === 'reasoning-delta' && typeof c.text === 'string') { this.reasoning += c.text; this.emit({ kind: 'reasoning', messageId: this.messageId, content: { kind: 'text', text: c.text } }) }
  }
  reconcile(full, previous, kind, messageId) {
    if (!full.startsWith(previous)) {
      // Reasoning is folded process text, and providers (OpenAI Responses reasoning summaries) persist it with different
      // separators than they stream: never a user-facing error. Answer text only fails when something is really missing;
      // a stream that carries extra trailing whitespace over the persisted message loses nothing.
      if (kind === 'reasoning') return
      if (previous.startsWith(full) && previous.slice(full.length).trim() === '') return
      this.notice('E_DSH_STREAM_MISMATCH', { part: kind, streamed: previous.length, persisted: full.length, common: commonPrefix(full, previous) }); return
    }
    const suffix = full.slice(previous.length)
    if (!suffix) return
    this.emit(kind === 'text_delta' ? { kind, messageId, text: suffix } : { kind, messageId, content: { kind: 'text', text: suffix } })
  }
  event(event) {
    if (!event || typeof event !== 'object') return
    // session/event is a durable sequence. A replayed closer or tool result
    // must not become another digest turn after a transport recovery.
    if (Number.isSafeInteger(event.seq)) { if (event.seq <= this.lastSeq) return; this.lastSeq = event.seq }
    const d = event.data ?? {}
    if (event.type === 'user/message') {
      // DSH's user data IS the UserMessage; assistant/tool data wraps message.
      const message = d.message ?? d
      const source = message.source?.kind
      // Board/time/guide injections are context, never another human prompt.
      if (source !== undefined && source !== 'user' && source !== 'anywhere-event' && source !== 'user-question-reply' && source !== 'bot' && source !== 'agent-message' && source !== 'subagent-settled') return
      const input = textOf(message.content)
      const reply=nativeQuestionReply(input)
      if(reply){this.emit({kind:'user_message',input,evidence:'conversation',...(message.id?{nativeMessageId:String(message.id)}:{})});return}
      if (input) {
        const expected = source === undefined || source === 'user' ? this.expectedInput : undefined
        if (expected) this.expectedInput = undefined
        const matched = expected !== undefined && expected.text === input
        // Delivery provenance wins (a Chief-sent message carries {kind:'automation',source:'chief'}); otherwise derive it
        // from the engine's own source so hub wake batches and agent-to-agent messages keep their identity.
        const origin = matched && expected?.origin !== undefined ? expected.origin
          : source === 'anywhere-event' ? { kind: 'automation', source: 'chief-events' }
          : ['bot', 'agent-message', 'subagent-settled'].includes(source) ? { kind: 'automation', source: 'agent:' + String(message.source?.senderName ?? message.source?.senderSessionId ?? source).slice(0, 150) }
          : { kind: 'user' }
        this.emit({ kind: 'user_message', input, ...(matched ? { inputId: expected.inputId } : {}), ...(message.id ? { nativeMessageId: String(message.id) } : {}), evidence: matched ? 'acknowledged' : 'conversation', origin })
      }
    }
    if (event.type === 'turn/start') { this.running = true; this.turn = Number.isSafeInteger(d.turn) ? d.turn : this.turn + 1; this.emit({ kind: 'turn_started' }) }
    if (event.type === 'assistant/message') {
      const id = this.messageId || String(this.turn) + ':' + String(d.message?.id ?? `dsh-${event.seq ?? this.lastSeq}`)
      this.reconcile(textOf(d.message?.content), this.text, 'text_delta', id)
      this.reconcile(textOf(d.message?.content, 'reasoning'), this.reasoning, 'reasoning', id)
      this.text = ''; this.reasoning = ''; this.attempt = undefined; this.messageId = ''
      if (d.usage) {
        const u = d.usage
        this.emit({ kind: 'usage', usage: { tokens: { input: Number(u.inputTokens ?? 0), output: Number(u.outputTokens ?? 0), ...(u.cacheReadTokens ? { cacheRead: Number(u.cacheReadTokens) } : {}), ...(u.cacheWriteTokens ? { cacheWrite: Number(u.cacheWriteTokens) } : {}) } } })
      }
    }
    if (event.type === 'assistant/attempt' && this.attempt !== undefined) { this.notice('E_DSH_ATTEMPT_FAILED'); this.attempt = undefined; this.text = ''; this.reasoning = '' }
    const emitToolStart = (rawId, rawName, rawArgs) => {
      const callId = String(rawId)
      const tool = String(rawName ?? 'tool')
      const hasArgs = rawArgs !== undefined && rawArgs !== null
      const inputStr = !hasArgs ? undefined : typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs)
      const canon = canonicalizeToolStart(tool, hasArgs ? rawArgs : undefined)
      this.tools.add(callId)
      this.toolMeta.set(callId, { tool, args: hasArgs ? rawArgs : undefined })
      this.emit({
        kind: 'tool_call_started',
        callId,
        tool,
        toolKind: canon.toolKind,
        ...(canon.server ? { server: canon.server, toolName: canon.toolName } : {}),
        ...(canon.title ? { title: canon.title } : {}),
        ...(canon.locations ? { locations: canon.locations } : {}),
        ...(inputStr !== undefined ? { input: inputStr } : {}),
      })
    }
    const emitToolEnd = (rawId, isError, rawContent, rawExitCode) => {
      const callId = String(rawId)
      this.tools.delete(callId)
      const meta = this.toolMeta.get(callId)
      this.toolMeta.delete(callId)
      const rawText = textOf(rawContent)
      const bounded = boundText(rawText, 131_072, { mode: 'head-tail' })
      const diffs = meta ? deriveDiffs(meta.tool, meta.args) : []
      this.emit({
        kind: 'tool_call_ended',
        callId,
        result: isError ? 'failed' : 'ok',
        content: [{ type: 'text', text: bounded.text }],
        ...(diffs.length > 0 ? { diff: diffs } : {}),
        ...(typeof rawExitCode === 'number' ? { exitCode: rawExitCode } : {}),
      })
    }
    if (event.type === 'tool/ptc-dispatch-start' && d.subCallId) { emitToolStart(d.subCallId, d.name, d.arguments) }
    if (event.type === 'tool/ptc-dispatch' && d.subCallId) { emitToolEnd(d.subCallId, Boolean(d.isError), d.content, d.exitCode) }
    if (event.type === 'compaction/start') this.emit({ kind: 'compaction_started' })
    if (event.type === 'compaction/end') this.emit({ kind: 'compaction_ended', outcome: d.error ? 'failed' : 'completed' })
    if (event.type === 'tool/call' && d.callId !== undefined) { emitToolStart(d.callId, d.name, d.arguments) }
    if (event.type === 'tool/result') {
      const id = d.callId ?? d.message?.toolCallId
      if (id !== undefined) emitToolEnd(id, Boolean(d.error || d.message?.isError === true), d.message?.content, d.exitCode ?? d.message?.exitCode)
    }
    if (event.type === 'turn/end') { this.running = false; this.tools.clear(); this.toolMeta.clear(); this.attempt = undefined; this.emit({ kind: 'turn_ended', outcome: outcomeOf(d.reason) }); return }
    // Runtime bookkeeping stays out of the transcript entirely (its user-visible effects are mapped above).
    // DSH's session-title service names the conversation (auto LLM title or an explicit rename in its UI): forward it as a
    // title event so the node can adopt the ENGINE's name instead of the platform inventing one.
    if (event.type === 'session/title' && typeof d.title === 'string' && d.title.trim() !== '') {
      this.emit({ kind: 'session_title', title: d.title.trim().slice(0, 500), source: 'dsh' })
      return
    }
    if (typeof event.type === 'string' && QUIET_EVENT_TYPES.has(event.type)) return
    // A genuinely unknown type is reported once per session (not once per occurrence) so a future plugin event is debuggable
    // without flooding the conversation; the transcript hides this code (see QUIET_RUNTIME_NOTICE_CODES in the web fold).
    if (typeof event.type === 'string' && !KNOWN_EVENT_TYPES.has(event.type) && !this.unknown.has(event.type)) {
      this.unknown.add(event.type)
      this.emit({ kind: 'notice', tone: 'info', code: 'E_DSH_UNKNOWN_EVENT', text: event.type.slice(0, 200) })
    }
  }
}
export function textOf(content, type = 'text') { return typeof content === 'string' ? type === 'text' ? content : '' : Array.isArray(content) ? content.filter(b => b?.type === type).map(b => b.text ?? '').join('') : '' }
export function outcomeOf(reason) {
  if (reason?.kind === 'completed') return { kind: 'completed' }
  if (reason?.kind === 'aborted' || reason?.kind === 'interrupted' || reason?.kind === 'forked') return { kind: 'aborted' }
  // A blocked/max-tokens/unknown result must never be advertised as completed.
  const error = reason?.error ?? {}
  const code = String(error.code ?? '').toLowerCase()
  const failure = code.includes('auth') ? 'auth' : code.includes('quota') ? 'quota' : code.includes('model') ? 'model_unavailable' : reason?.kind === 'max-tokens' ? 'limit_reached' : 'provider'
  return { kind: 'failed', failure, reason: reason?.kind === 'error' ? 'E_CHIEF_MODEL_FAILED' : reason?.kind === 'blocked' ? 'E_CHIEF_BLOCKED' : reason?.kind === 'max-tokens' ? 'E_CHIEF_OUTPUT_LIMIT' : 'E_CHIEF_UNKNOWN_OUTCOME', ...(Number.isInteger(error.status) ? { status: error.status } : {}) }
}
