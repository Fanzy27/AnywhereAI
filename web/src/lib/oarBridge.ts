/**
 * OAR → AgentEvent bridge. OAR (botiverse/oar, Apache-2.0) is the provider-independent runtime interface the device
 * node will use to drive Claude Code / Codex / DSH / Pi / Cursor / OpenCode / ... (see platform/docs/chat-agent-adapter.md §OAR).
 * The node forwards `session.events()` over node.session.event; this pure mapper turns each OAR event into our AgentEvent.
 * Types are structural (only the fields we read), so the web bundle does not depend on @botiverse/oar.
 *
 * Not mapped on purpose: tool_call_input_delta (we take the whole `tool_call_input`), task_* events, goal_*, model/effort
 * echoes (the node reports them through node.session.event `state`/prefs), raw frames. app_request carries only a requestId +
 * native `type`; the node resolves it into an approval/question payload (it holds the native request) before forwarding.
 */
import type { AgentEvent, ToolKind } from './agentEvents'

export type OarEvent = { seq?: number; agentPath?: string[] } & (
  | { kind: 'turn_started'; requestId: string; input: string }
  | { kind: 'text_delta'; text: string; messageId?: string }
  | { kind: 'reasoning'; content: { kind: 'text'; text: string } | { kind: 'redacted' } | { kind: 'empty' }; messageId?: string }
  | { kind: 'tool_call_started'; callId: string; tool: string; toolName?: string; input?: string }
  | { kind: 'tool_call_input'; callId: string; input: string }
  | { kind: 'tool_call_ended'; callId: string; content?: ({ type: 'text'; text: string } | { type: 'image' } | { type: 'other' })[]; result?: 'ok' | 'failed'; exitCode?: number | null }
  | { kind: 'turn_ended'; outcome: { kind: 'completed' | 'aborted' | 'failed'; message?: string } }
  | { kind: 'compaction_started' } | { kind: 'compaction_ended'; outcome: 'completed' | 'aborted' | 'failed' }
  | { kind: 'usage'; usage: { contextUsed?: number; contextWindow?: number } }
  | { kind: 'app_request'; requestId: string; type: string; action?: string; detail?: string }
  | { kind: 'app_answered'; requestId: string }
  | { kind: 'exited'; code: number | null }
)

const toolKind = (tool: string): ToolKind => {
  const s = tool.toLowerCase()
  if (/read|view|cat/.test(s)) return 'read'
  if (/edit|write|patch|apply|multiedit/.test(s)) return 'edit'
  if (/bash|shell|exec|command|terminal/.test(s)) return 'run'
  if (/grep|glob|search|find/.test(s)) return 'search'
  if (/web|fetch|browse/.test(s)) return 'web'
  return 'other'
}

/** Per-session mapper (keeps the current assistant message id and the text/thought ids it opened). */
export function createOarMapper(now: () => number = Date.now) {
  let turn = 0, msg = 0, open: { text?: string; thought?: string } = {}
  const closeText = (at: number): AgentEvent[] => (open.text ? [{ t: 'text.end', id: open.text, at }] : [])
  return (e: OarEvent): AgentEvent[] => {
    if (e.agentPath && e.agentPath.length) return []       // sub-agent facts stay out of the root transcript (shown as tool rows by the node)
    const at = now()
    switch (e.kind) {
      case 'turn_started': { open = {}; return [{ t: 'turn.start', turn: ++turn, at }, { t: 'state', state: 'running', at }] }
      case 'text_delta': { const id = open.text ??= e.messageId ?? `m${turn}_${++msg}`; return [{ t: 'text.delta', id, text: e.text, at }] }
      case 'reasoning': {
        if (e.content.kind !== 'text') return []
        const id = open.thought ??= `th${turn}_${++msg}`; return [{ t: 'thought.delta', id, text: e.content.text, at }]
      }
      case 'tool_call_started': {
        const out = [...closeText(at)]; open.text = undefined
        out.push({ t: 'tool.start', callId: e.callId, name: e.toolName ?? e.tool, kind: toolKind(e.tool), title: e.input, at }); return out
      }
      case 'tool_call_input': return []   // the full input arrives after start; the node merges it into the start event it forwards
      case 'tool_call_ended': {
        const output = e.content?.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map((p) => p.text).join('\n')
        return [{ t: 'tool.update', callId: e.callId, status: e.result === 'failed' || (e.exitCode ?? 0) !== 0 ? 'failed' : 'done', output, exitCode: e.exitCode ?? undefined, at }]
      }
      case 'turn_ended': {
        const out = [...closeText(at)]; open = {}
        const reason = e.outcome.kind === 'completed' ? 'done' : e.outcome.kind === 'aborted' ? 'cancelled' : 'error'
        out.push({ t: 'turn.end', turn, reason, error: e.outcome.message, at }, { t: 'state', state: 'idle', at }); return out
      }
      case 'compaction_started': return [{ t: 'compaction', status: 'started', at }]
      case 'compaction_ended': return [{ t: 'compaction', status: 'done', at }]
      case 'usage': return [{ t: 'usage', used: e.usage.contextUsed, window: e.usage.contextWindow, at }]
      case 'app_request': return [{ t: 'approval.request', requestId: e.requestId, action: e.action ?? e.type, detail: e.detail, options: [{ id: 'allow_once', kind: 'allow_once', name: 'Allow once' }, { id: 'deny', kind: 'deny', name: 'Deny' }], at }, { t: 'state', state: 'waiting_user', at }]
      case 'app_answered': return [{ t: 'approval.resolve', requestId: e.requestId, decision: 'allow_once', at }]
      case 'exited': return [{ t: 'turn.end', turn, reason: e.code === 0 ? 'done' : 'error', at }, { t: 'state', state: 'idle', at }]
      default: return []
    }
  }
}
