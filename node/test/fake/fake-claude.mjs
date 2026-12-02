#!/usr/bin/env node
// FAKE Claude Code CLI for tests: speaks the stream-json dialect (stdin user/control_response, stdout system/assistant/
// user/control_request/result lines). No network, no real session. Scenario comes from argv --scenario / env FAKE_SCENARIO.
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
const resumeIdx = args.indexOf('--resume')
const resume = resumeIdx >= 0 ? args[resumeIdx + 1] : undefined
const sessionId = resume ? `${resume}-r` : 'fake-claude-session-1'
process.stderr.write(`args:${args.join(' ')}\n`)
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
const rl = createInterface({ input: process.stdin })
let awaiting = null
let turn = 0
const finish = () => out({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'done', usage: { input_tokens: 3, output_tokens: 2 } })
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.type === 'control_request' && m.request?.subtype === 'initialize') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [] } } })
    return
  }
  if (m.type === 'control_request' && m.request?.subtype === 'side_question') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { response: `side-claude:${String(m.request?.question ?? '')}`, synthetic: false } } })
    return
  }
  if (m.type === 'control_request' && m.request?.subtype === 'list_models') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { models: [
      { value: 'default', resolvedModel: 'claude-opus-5.5', displayName: 'Default (recommended)', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'opus', resolvedModel: 'claude-opus-5.5', displayName: 'Opus 5.5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'sonnet', resolvedModel: 'claude-sonnet-5.5', displayName: 'Sonnet 5.5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
      { value: 'haiku', resolvedModel: 'claude-sonnet-5.5', displayName: 'Sonnet 5.5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
      { value: 'deepseek-v4.1-flash', resolvedModel: 'deepseek-v4.1-flash', displayName: 'DS 4.1 Flash', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
    ] } } })
    return
  }
  if (m.type === 'user') {
    const text = m.message.content.map((b) => b.text ?? '').join('')
    turn++
    out({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fake-model' })
    out({ type: 'assistant', message: { content: [{ type: 'text', text: `echo:${text}` }], usage: { input_tokens: 5, output_tokens: 7 } } })
    if (text.includes('NEEDQUESTION')) {
      const input={questions:[{question:'Pick a native choice',header:'Choice',options:[{label:'Alpha',description:'First'},{label:'Beta'}],multiSelect:true}]};
      awaiting='question-tool';
      out({type:'assistant',message:{content:[{type:'tool_use',id:awaiting,name:'AskUserQuestion',input}]}});
      out({type:'control_request',request_id:'question-request',request:{subtype:'can_use_tool',tool_name:'AskUserQuestion',tool_use_id:awaiting,input}});return;
    }
    if (text.includes('NEEDTOOL')) {
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'rm -rf /tmp/x' } }] } })
      awaiting = 'toolu_1'
      out({ type: 'control_request', request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf /tmp/x' }, tool_use_id: 'toolu_1' } })
      return
    }
    if (text.includes('SUBAGENT')) {
      out({ type: 'assistant', parent_tool_use_id: 'toolu_task', message: { content: [{ type: 'text', text: 'from subagent' }] } })
    }
    if (text.includes('SLOW')) { setTimeout(finish, 300); return }
    finish()
  } else if (m.type === 'control_response') {
    const r = m.response?.response
    if(awaiting==='question-tool'&&r?.behavior==='allow')out({type:'assistant',message:{content:[{type:'text',text:'Selected: '+r.updatedInput.answers['Pick a native choice']}]}});
    if (r?.behavior === 'allow') {
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: awaiting, content: 'ran ok' }] } })
    } else {
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: awaiting, content: 'denied', is_error: true }] } })
    }
    finish()
  } else if (m.type === 'control_request' && m.request?.subtype === 'interrupt') {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'interrupted' })
  }
})
rl.on('close', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
