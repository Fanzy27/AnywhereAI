#!/usr/bin/env node
// Fake ACP agent over stdio JSON-RPC: initialize, session/new (models + configOptions), session/set_config_option,
// session/prompt with a scripted update stream, session/request_permission. Scenario = prompt text. Test-only.
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const LOG = process.env.FAKE_ACP_LOG
const log = (m, p) => { if (LOG) appendFileSync(LOG, `${JSON.stringify({ method: m, params: p })}\n`) }
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
let currentModel = 'acp-large'
let currentEffort = 'low'
let sticky404 = false
let transient404Remaining = 0
let authFailOnce = false
const configOptions = () => [
  { id: 'model', category: 'model', name: 'Model', currentValue: currentModel, options: [{ value: 'acp-large', name: 'ACP Large' }, { value: 'acp-small', name: 'ACP Small' }] },
  { id: 'thought_level', category: 'thought_level', name: 'Thinking', currentValue: currentEffort, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
]
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (typeof m.method !== 'string') return
  log(m.method, m.params)
  const respond = (r) => out({ jsonrpc: '2.0', id: m.id, result: r })
  if (m.method === 'initialize') { respond({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: {} } }); return }
  if (m.method === 'session/new') {
    respond({ sessionId: 'acp-session-1', models: { availableModels: [{ modelId: 'acp-large', name: 'ACP Large' }, { modelId: 'acp-small', name: 'ACP Small' }], currentModelId: currentModel }, configOptions: configOptions() })
    return
  }
  if (m.method === 'session/set_config_option') {
    if (m.params?.configId === 'thought_level') currentEffort = String(m.params.value)
    else if (m.params?.configId === 'model' || m.params?.configId?.includes('model')) currentModel = String(m.params.value)
    respond({ configOptions: configOptions() }); return
  }
  if (m.method === 'session/set_model') { currentModel = String(m.params?.modelId); respond({}); return }
  if (m.method === 'session/prompt') {
    const sessionId = m.params?.sessionId
    const notify = (update) => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
    const promptText = Array.isArray(m.params?.prompt) ? m.params.prompt.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('') : ''
    if (promptText === 'agy-404') {
      sticky404 = true
      notify({ sessionUpdate: 'tool_call', toolCallId: 'tc-404', title: 'Edit file', kind: 'edit', rawInput: { Path: 'node.ts' } })
      notify({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-404', status: 'completed' })
      notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n' } })
      respond({ stopReason: 'end_turn' })
      return
    }
    if (promptText === 'agy-transient-404') {
      sticky404 = false
      transient404Remaining = 1
      notify({ sessionUpdate: 'tool_call', toolCallId: 'tc-t404', title: 'Read file', kind: 'read', rawInput: { Path: 'queue.ts' } })
      notify({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-t404', status: 'completed' })
      notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n' } })
      respond({ stopReason: 'end_turn' })
      return
    }
    if (promptText === 'agy-auth-401') {
      sticky404 = false
      authFailOnce = true
      notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ UNAUTHENTICATED (code 401): Token expired.\n' } })
      respond({ stopReason: 'end_turn' })
      return
    }
    if (promptText.startsWith('[System retry notice]')) {
      if (sticky404) {
        notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n' } })
        respond({ stopReason: 'end_turn' })
        return
      }
      if (transient404Remaining > 0) {
        transient404Remaining--
        notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered cleanly after transient 404.' } })
        respond({ stopReason: 'end_turn' })
        return
      }
      if (authFailOnce) {
        authFailOnce = false
        notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Should never be called on 401' } })
        respond({ stopReason: 'end_turn' })
        return
      }
    }
    if (promptText === 'agy-prose-404') {
      sticky404 = false
      notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Root cause:\n⚠ NOT_FOUND (code 404): Requested entity was not found.\nThis was an upstream 404.' } })
      respond({ stopReason: 'end_turn' })
      return
    }
    if (promptText === 'whole-file-diff') {
      const oldLines = Array.from({ length: 3000 }, (_, i) => `const entry_${i} = "${'x'.repeat(32)}";`)
      const newLines = oldLines.slice()
      newLines.splice(1500, 1, 'const entry_1500 = "updated_line_a";', 'const entry_1500b = "updated_line_b";')
      notify({ sessionUpdate: 'tool_call', toolCallId: 'tc-big-diff', title: 'edit_file', kind: 'edit', rawInput: { path: '/repo/large.ts' } })
      notify({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-big-diff',
        status: 'completed',
        content: [{ type: 'diff', path: '/repo/large.ts', oldText: oldLines.join('\n'), newText: newLines.join('\n') }],
      })
      respond({ stopReason: 'end_turn' })
      return
    }
    respond({ stopReason: 'end_turn' })
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello from acp' } })
    notify({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Run command', kind: 'execute', rawInput: { command: 'ls' } })
    notify({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'in_progress', rawInput: { command: 'ls -la' }, content: [{ type: 'content', content: { type: 'text', text: 'file list' } }] })
    notify({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' })
    notify({ sessionUpdate: 'usage_update', used: 25, size: 100 })
    // the agent reports its own read-back; it may differ from what the host asked for
    currentEffort = 'low'
    notify({ sessionUpdate: 'config_option_update', configOptions: configOptions() })
    notify({ sessionUpdate: 'compaction_update', status: 'completed' })
    notify({ sessionUpdate: 'mystery_update', detail: 'kept visible' })
    return
  }
  if (m.method === 'session/cancel') return
  out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } })
})
setTimeout(() => {}, 60_000).unref()
process.on('SIGTERM', () => process.exit(0))
rl.on('close', () => process.exit(0))
