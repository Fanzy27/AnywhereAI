import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error runtime script is intentionally plain ESM for the server launcher
import { DshProjector, outcomeOf } from '../runtime/projector.mjs'
import { EVENT_BODY_SCHEMAS, TurnOutcomeSchema } from '@anywhereai/protocol'
test('DSH live text survives settlement once, tools separate final message, turn end remains last', () => {
  const events: Array<{kind: string; text?: string}> = []
  const p = new DshProjector((e: {kind: string; text?: string}) => events.push(e))
  p.event({ type: 'turn/start', data: { turn: 1 } })
  p.stream({ type: 'start', attemptId: 'a' })
  p.stream({ type: 'chunk', attemptId: 'a', chunk: { type: 'text-delta', text: '你' } })
  p.stream({ type: 'chunk', attemptId: 'a', chunk: { type: 'text-delta', text: '好' } })
  p.event({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '你好' }] } } })
  p.event({ type: 'tool/call', data: { callId: 'tool1', name: 'mcp__anywhere__agent_list', arguments: '{}' } })
  p.event({ type: 'tool/result', data: { callId: 'tool1', message: { content: [{type:'text', text:'devices'}] } } })
  p.stream({ type: 'start', attemptId: 'b' })
  p.stream({ type: 'chunk', attemptId: 'b', chunk: { type: 'text-delta', text: '完成' } })
  p.event({ type: 'assistant/message', data: { message: { content: [{ type:'text', text:'完成。' }] } } })
  p.event({ type:'turn/end', data:{reason:{kind:'completed'}} })
  assert.equal(events.filter(e => e.kind === 'text_delta').map(e => e.text).join(''), '你好完成。')
  assert.equal(events.at(-1)?.kind, 'turn_ended')
  assert.equal(p.running, false)
  assert.equal(events.filter(e => e.kind === 'tool_call_started').length, 1)
})
test('native user message data and automation origin survive; board/time context is not a prompt', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))
  const message = (seq: number, kind: string, text: string) => ({ type: 'user/message', seq, data: { id: `m${seq}`, source: { kind }, content: [{ type: 'text', text }] } })
  p.event(message(1, 'user', 'read my project'))
  p.event(message(2, 'anywhere-digest', 'board context'))
  p.event(message(3, 'anywhere-vault', 'vault overview context'))
  p.event(message(4, 'ds-bot-time-context', 'time context'))
  p.event(message(5, 'anywhere-event', 'worker finished'))
  assert.equal(events.length, 2)
  assert.equal(events[0]?.input, 'read my project')
  assert.deepEqual(events[1]?.origin, { kind: 'automation', source: 'chief-events' })
})
test('dense live frame and durable event replay is deduplicated; native tool errors remain failed', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))
  p.event({ type: 'turn/start', seq: 1 })
  p.stream({ type: 'start', attemptId: 'a', revision: 1 })
  const chunk = { type: 'chunk', attemptId: 'a', revision: 2, index: 0, chunk: { type: 'text-delta', index: 0, text: 'once' } }
  p.stream(chunk); p.stream(chunk)
  p.event({ type: 'assistant/message', seq: 2, data: { message: { id: 'reply', content: [{ type: 'text', text: 'once.' }] } } })
  p.event({ type: 'assistant/message', seq: 2, data: { message: { id: 'reply', content: [{ type: 'text', text: 'once.' }] } } })
  p.event({ type: 'tool/call', seq: 3, data: { callId: 'call', name: 'read', arguments: '{}' } })
  p.event({ type: 'tool/result', seq: 4, data: { message: { toolCallId: 'call', isError: true, content: [{ type: 'text', text: 'not found' }] } } })
  const end = { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } }
  p.event(end); p.event(end)
  assert.equal(events.filter(e => e.kind === 'text_delta').map(e => e.text).join(''), 'once.')
  assert.equal(events.filter(e => e.kind === 'turn_ended').length, 1)
  assert.equal(events.find(e => e.kind === 'tool_call_ended')?.result, 'failed')
  assert.equal(p.tools.size, 0)
  for (const e of events) assert.ok(EVENT_BODY_SCHEMAS.some(schema => schema.safeParse(e).success), JSON.stringify(e))
})
test('divergent final, live gaps and abandoned attempts expose failures instead of replacing or hiding text', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))
  p.stream({ type: 'start', attemptId: 'a' })
  p.stream({ type: 'chunk', attemptId: 'a', index: 2, chunk: { type: 'text-delta', text: 'original' } })
  p.event({ type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'different' }] } } })
  assert.equal(events.filter(e => e.kind === 'text_delta').map(e => e.text).join(''), 'original')
  assert.ok(events.some(e => e.code === 'E_DSH_STREAM_GAP'))
  assert.ok(events.some(e => e.code === 'E_DSH_STREAM_MISMATCH'))
  p.stream({ type: 'start', attemptId: 'b' })
  p.stream({ type: 'end', attemptId: 'b', outcome: { kind: 'abandoned' } })
  assert.ok(events.some(e => e.code === 'E_DSH_ATTEMPT_ABANDONED'))
})
test('error, blocked, max tokens and unknown ends are valid failed outcomes; raw provider text is never relayed', () => {
  for (const reason of [{ kind: 'error', error: { code: 'AUTHENTICATION_FAILED', status: 401, message: 'secret-key' } }, { kind: 'blocked' }, { kind: 'max-tokens' }, { kind: 'new-unknown' }]) {
    const outcome = outcomeOf(reason)
    assert.equal(outcome.kind, 'failed')
    assert.ok(TurnOutcomeSchema.safeParse(outcome).success)
    assert.doesNotMatch(JSON.stringify(outcome), /secret-key/)
  }
  assert.deepEqual(outcomeOf({ kind: 'interrupted' }), { kind: 'aborted' })
})
test('native acknowledged input correlation and nested PTC/compaction events survive',()=>{
 const events:Array<Record<string,unknown>>=[]
 const p=new DshProjector((e:Record<string,unknown>)=>events.push(e))
 p.expectInput('input1','run')
 p.event({type:'user/message',seq:1,data:{source:{kind:'user'},content:[{type:'text',text:'run'}]}})
 p.event({type:'tool/ptc-dispatch-start',seq:2,data:{subCallId:'nested',name:'read_file',arguments:{path:'x'}}})
 p.event({type:'tool/ptc-dispatch',seq:3,data:{subCallId:'nested',name:'read_file',isError:false,content:[{type:'text',text:'read'}]}})
 p.event({type:'compaction/start',seq:4,data:{}})
 p.event({type:'compaction/end',seq:5,data:{}})
 assert.equal(events[0]?.inputId,'input1')
 assert.equal(events[0]?.evidence,'acknowledged')
 assert.equal(events.filter(e=>e.kind==='tool_call_started').length,1)
 assert.equal(events.filter(e=>e.kind==='compaction_ended').length,1)
 for(const e of events)assert.ok(EVENT_BODY_SCHEMAS.some(s=>s.safeParse(e).success),JSON.stringify(e))
})
test('native attempt ids repeat per turn: the projector scopes text/thought ids by turn', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))
  p.event({ type: 'turn/start', data: { turn: 1 } })
  p.stream({ type: 'start', attemptId: 'session-x:1' })
  p.stream({ type: 'chunk', attemptId: 'session-x:1', chunk: { type: 'text-delta', text: 'first turn' } })
  p.event({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  p.event({ type: 'turn/start', data: { turn: 2 } })
  p.stream({ type: 'start', attemptId: 'session-x:1' })
  p.stream({ type: 'chunk', attemptId: 'session-x:1', chunk: { type: 'text-delta', text: 'second turn' } })
  const deltas = events.filter((e) => e.kind === 'text_delta')
  assert.equal(deltas.length, 2)
  assert.notEqual(deltas[0]!.messageId, deltas[1]!.messageId, 'the same native attempt id must not overwrite the earlier turn')
  assert.equal(String(deltas[0]!.messageId).startsWith('1:'), true)
  assert.equal(String(deltas[1]!.messageId).startsWith('2:'), true)
})
test('runtime bookkeeping events stay out of the conversation; an unknown type is reported once per session', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))
  p.event({ type: 'turn/start', data: { turn: 1 } })
  for (const type of ['approval/policy', 'sandbox/mode', 'agent/inbox/spliced', 'step/start', 'system/message', 'request/header', 'request/context', 'session/title', 'developer/message', 'step/end']) {
    for (let i = 0; i < 3; i++) p.event({ type, data: {} })
  }
  assert.equal(events.filter((e) => e.kind === 'notice').length, 0, 'bookkeeping must not render rows: ' + JSON.stringify(events))
  // A genuinely unknown plugin event is reported exactly once, not once per occurrence.
  for (let i = 0; i < 5; i++) p.event({ type: 'future/event', data: {} })
  const notices = events.filter((e) => e.kind === 'notice')
  assert.equal(notices.length, 1); assert.equal(notices[0]!.text, 'future/event')
})
test('tool arguments: omitted when the native event has none (no literal {}), unknown kinds stay visible as notices', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))
  p.event({ type: 'tool/call', data: { callId: 'c1', name: 'read' } })
  const started = events.find((e) => e.kind === 'tool_call_started')!
  assert.equal('input' in started, false, 'a missing arguments object never becomes the literal "{}"')
  assert.equal(events.some((e) => e.input === '{}'), false)
  p.event({ type: 'tool/call', data: { callId: 'c2', name: 'bash', arguments: { command: 'ls -la' } } })
  assert.equal(events.filter((e) => e.kind === 'tool_call_started').at(-1)!.input, '{"command":"ls -la"}')
  p.event({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  p.event({ type: 'mystery/event', data: { x: 1 } })
  const notice = events.find((e) => e.code === 'E_DSH_UNKNOWN_EVENT')!
  assert.equal(notice.kind, 'notice'); assert.equal(notice.tone, 'info'); assert.equal(notice.text, 'mystery/event')
  for (const e of events) assert.ok(EVENT_BODY_SCHEMAS.some((schema) => schema.safeParse(e).success), JSON.stringify(e))
})

test('DSH session-title service names the conversation: session/title becomes a session_title draft (not a transcript row)', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))
  p.event({ type: 'session/title', data: { title: 'Quarterly report plan', source: { kind: 'provider', provider: 'llm' } } })
  assert.deepEqual(events, [{ kind: 'session_title', title: 'Quarterly report plan', source: 'dsh' }])
  const quiet: Array<Record<string, unknown>> = []
  const p2 = new DshProjector((e: Record<string, unknown>) => quiet.push(e))
  p2.event({ type: 'session/title', data: {} })
  assert.deepEqual(quiet, [], 'a title event without a title stays quiet')
})

test('reasoning summaries persisted with other separators, or trailing whitespace, are not stream errors', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))
  p.event({ type: 'turn/start', data: { turn: 1 } })
  p.stream({ type: 'start', attemptId: 'a' })
  p.stream({ type: 'chunk', attemptId: 'a', chunk: { type: 'reasoning-delta', text: '**Plan**\n\nfirst part' } })
  p.stream({ type: 'chunk', attemptId: 'a', chunk: { type: 'reasoning-delta', text: '**Next**second' } })
  p.stream({ type: 'chunk', attemptId: 'a', chunk: { type: 'text-delta', text: '已记下。\n\n' } })
  p.event({ type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: '**Plan**\n\nfirst part\n\n**Next**second' }, { type: 'text', text: '已记下。' }] } } })
  assert.ok(!events.some(e => e.kind === 'notice'), 'no user-facing error for reasoning or trailing whitespace')
  assert.equal(events.filter(e => e.kind === 'text_delta').map(e => e.text).join(''), '已记下。\n\n')
  // A real answer-text divergence is still reported, with which part diverged.
  p.stream({ type: 'start', attemptId: 'b' })
  p.stream({ type: 'chunk', attemptId: 'b', chunk: { type: 'text-delta', text: 'draft' } })
  p.event({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'final' }] } } })
  const n = events.find(e => e.code === 'E_DSH_STREAM_MISMATCH') as { details?: { part?: string } } | undefined
  assert.equal(n?.details?.part, 'text_delta')
})
