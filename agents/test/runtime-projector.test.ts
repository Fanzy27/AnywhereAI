import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error runtime script is intentionally plain ESM for the server launcher
import { DshProjector, isSilentNoReplyText, outcomeOf } from '../runtime/projector.mjs'
import { EVENT_BODY_SCHEMAS, TurnOutcomeSchema } from '@anywhereai/protocol'
import { toAgentEvents } from '@anywhereai/protocol/web'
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

  // Verbose first-prompt fallback with Pre-Turn Context & long path is distilled cleanly
  const noisy: Array<Record<string, unknown>> = []
  const p3 = new DshProjector((e: Record<string, unknown>) => noisy.push(e))
  p3.event({
    type: 'session/title',
    data: {
      title: '[Anywhere Pre-Turn Context]\nctx\n[/Anywhere Pre-Turn Context]\n\n帮我修改 /Users/alice/repo/server/core/src/hub/hub.ts 里的默认会话标题生成逻辑，并且补齐测试。',
      source: { kind: 'fallback' },
    },
  })
  assert.deepEqual(noisy, [{ kind: 'session_title', title: '帮我修改 hub.ts 里的默认会话标题生成逻辑', source: 'dsh' }])

  // Explicit user rename in DSH UI is preserved verbatim with source='user'
  const userEvs: Array<Record<string, unknown>> = []
  const p4 = new DshProjector((e: Record<string, unknown>) => userEvs.push(e))
  const custom = '用户手动重命名的超长完整标题（保持原样）'
  p4.event({ type: 'session/title', data: { title: custom, source: { kind: 'user' } } })
  assert.deepEqual(userEvs, [{ kind: 'session_title', title: custom, source: 'user' }])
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

test('command/run, command/done, and plan/mode project to command_result and mode_changed without unknown notices', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))

  // /plan between turns emits command/run -> plan/mode -> command/done
  p.event({ type: 'command/run', seq: 1, data: { commandId: 'cmd-1', name: 'plan', args: '  focus on tests  ', source: { kind: 'user' } } })
  assert.equal(events.length, 0, 'command/run buffers pending command without premature emit')
  p.event({ type: 'plan/mode', seq: 2, data: { active: true } })
  p.event({ type: 'command/done', seq: 3, data: { commandId: 'cmd-1', kind: 'success', text: 'Plan mode on.' } })

  // /feedback with recordInput: false (no args) and error > 2000 chars
  p.event({ type: 'command/run', seq: 4, data: { commandId: 'cmd-2', name: 'feedback', source: { kind: 'user' } } })
  p.event({ type: 'command/done', seq: 5, data: { commandId: 'cmd-2', kind: 'error', text: 'E'.repeat(2500) } })

  // Standalone plan/mode off (e.g. exit_plan_mode boundary or plan.set) + orphan command/done
  p.event({ type: 'plan/mode', seq: 6, data: { active: false } })
  p.event({ type: 'command/done', seq: 7, data: { commandId: 'cmd-orphan', name: 'compact', kind: 'success', text: 'Compacted.' } })

  assert.equal(events.some((e) => e.code === 'E_DSH_UNKNOWN_EVENT'), false)

  const modes = events.filter((e) => e.kind === 'mode_changed')
  assert.deepEqual(modes, [
    { kind: 'mode_changed', planMode: true, modeId: 'plan' },
    { kind: 'mode_changed', planMode: false, modeId: 'default' },
  ])

  const results = events.filter((e) => e.kind === 'command_result')
  assert.equal(results.length, 3)
  assert.deepEqual(results[0], {
    kind: 'command_result',
    command: 'plan',
    args: 'focus on tests',
    ok: true,
    output: 'Plan mode on.',
    planMode: true,
    modeId: 'plan',
  })
  assert.equal(results[1]!.command, 'feedback')
  assert.equal('args' in results[1]!, false)
  assert.equal(results[1]!.ok, false)
  assert.equal((results[1]!.error as string).length, 2000)
  assert.deepEqual(results[2], {
    kind: 'command_result',
    command: 'compact',
    ok: true,
    output: 'Compacted.',
  })

  assert.equal(p.hasCommandResult('cmd-1'), true)
  assert.equal(p.hasCommandResult('cmd-missing'), false)

  for (const e of events) {
    assert.ok(EVENT_BODY_SCHEMAS.some((schema) => schema.safeParse(e).success), JSON.stringify(e))
  }
})

test('user_message preserves WireAttachments, supports attachment-only prompts, and satisfies Web echo dedupe', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))

  const wireImg = { id: 'att-img-1', name: 'shot.png', kind: 'image', mediaType: 'image/png', size: 1234, ref: '/api/v1/attachments/att-img-1' }
  const wireFile = { id: 'att-file-1', name: 'spec.pdf', kind: 'file', mediaType: 'application/pdf', size: 9000, ref: '/api/v1/attachments/att-file-1' }

  // 1. Text + image with extra localPath/base64Image fields that must be stripped
  p.expectInput('in-1', 'check this screenshot', { kind: 'user' }, [{ ...wireImg, localPath: '/tmp/shot.png', base64Image: 'AAAA' }])
  p.event({
    type: 'user/message',
    seq: 1,
    data: { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'check this screenshot' }, { type: 'image', attachment: { attachmentId: 'native-1', mediaType: 'image/png', bytes: 1234 } }] },
  })

  // 2. Attachment-only send (empty text) must NOT be dropped
  p.expectInput('in-2', '', { kind: 'user' }, [wireImg, wireFile])
  p.event({
    type: 'user/message',
    seq: 2,
    data: { id: 'm2', source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: 'native-2', mediaType: 'image/png', bytes: 1234 } }, { type: 'file', attachment: { attachmentId: 'native-3', name: 'spec.pdf', bytes: 9000 } }] },
  })

  // 3. Unmatched/replayed native user/message extracts native image + file blocks
  p.event({
    type: 'user/message',
    seq: 3,
    data: { id: 'm3', source: { kind: 'user' }, content: [{ type: 'file', attachment: { attachmentId: 'native-4', name: 'notes.ts', bytes: 420 } }] },
  })

  assert.equal(events.length, 3)
  assert.deepEqual(events[0], {
    kind: 'user_message',
    input: 'check this screenshot',
    inputId: 'in-1',
    nativeMessageId: 'm1',
    attachments: [wireImg],
    evidence: 'acknowledged',
    origin: { kind: 'user' },
  })
  assert.equal(events[1]!.input, '')
  assert.equal(events[1]!.inputId, 'in-2')
  assert.equal(events[1]!.evidence, 'acknowledged')
  assert.deepEqual(events[1]!.attachments, [wireImg, wireFile])
  assert.deepEqual(events[2]!.attachments, [{ id: 'native-4', name: 'notes.ts', kind: 'file', size: 420 }])
  assert.equal(events[2]!.evidence, 'conversation')

  for (const e of events) {
    assert.ok(EVENT_BODY_SCHEMAS.some((schema) => schema.safeParse(e).success), JSON.stringify(e))
  }

  // Verify Web echo matching invariant: n.text.trim() === needle && n.attachments.length > 0
  const drafts = events.map((e, i) => ({
    ...e,
    sessionId: 's1',
    agentPath: [],
    receivedAt: 1000 + i,
    source: { streamId: 'st1', seq: i, index: 0 },
  }))
  const webEvents = toAgentEvents(drafts as never)
  assert.equal(webEvents.length, 3)
  assert.equal((webEvents[1] as { t: string; text: string; attachments?: unknown[] }).t, 'user')
  assert.equal((webEvents[1] as { text: string }).text.trim(), '')
  assert.equal((webEvents[1] as { attachments?: unknown[] }).attachments?.length, 2)
})

test('user_message preserves echo matching (inputId, acknowledged, attachments, clean input) when localPath is missing/unreadable', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))

  const missingFile = { id: 'att-miss', name: 'gone.pdf', kind: 'file', mediaType: 'application/pdf', size: 120, ref: '/api/v1/attachments/att-miss' }
  const wireImg = { id: 'att-img', name: 'shot.png', kind: 'image', mediaType: 'image/png', size: 400, ref: '/api/v1/attachments/att-img' }

  // 1. Attachment-only prompt with missing localPath
  p.expectInput('in-miss-only', '', { kind: 'user' }, [missingFile])
  p.event({
    type: 'user/message',
    seq: 1,
    data: { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: '[Attached file: gone.pdf (unavailable on host)]' }] },
  })

  // 2. Text + mixed (readable image + missing file) prompt
  p.expectInput('in-miss-text', 'summarize this', { kind: 'user' }, [wireImg, missingFile])
  p.event({
    type: 'user/message',
    seq: 2,
    data: {
      id: 'm2',
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'summarize this' },
        { type: 'image', attachment: { attachmentId: 'n-img', mediaType: 'image/png', bytes: 400 } },
        { type: 'text', text: '[Attached file: gone.pdf (unavailable on host)]' },
      ],
    },
  })

  assert.equal(events.length, 2)
  assert.equal(events[0]!.input, '')
  assert.equal(events[0]!.inputId, 'in-miss-only')
  assert.equal(events[0]!.evidence, 'acknowledged')
  assert.deepEqual(events[0]!.attachments, [missingFile])

  assert.equal(events[1]!.input, 'summarize this')
  assert.equal(events[1]!.inputId, 'in-miss-text')
  assert.equal(events[1]!.evidence, 'acknowledged')
  assert.deepEqual(events[1]!.attachments, [wireImg, missingFile])

  const drafts = events.map((e, i) => ({
    ...e,
    sessionId: 's1',
    agentPath: [],
    receivedAt: 1000 + i,
    source: { streamId: 'st1', seq: i, index: 0 },
  }))
  const webEvents = toAgentEvents(drafts as never)
  assert.equal((webEvents[0] as { text: string; attachments?: unknown[] }).text.trim(), '')
  assert.equal((webEvents[0] as { attachments?: unknown[] }).attachments?.length, 1)
  assert.equal((webEvents[1] as { text: string; attachments?: unknown[] }).text.trim(), 'summarize this')
  assert.equal((webEvents[1] as { attachments?: unknown[] }).attachments?.length, 2)

  for (const e of events) {
    assert.ok(EVENT_BODY_SCHEMAS.some((schema) => schema.safeParse(e).success), JSON.stringify(e))
  }
})

test('DshProjector bounds >1M user_message input, deduplicates repeated plan/mode, and suppresses suppressed commandIds', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))

  p.event({ type: 'user/message', seq: 1, data: { id: 'u'.repeat(250), source: { kind: 'user' }, content: [{ type: 'text', text: 'x'.repeat(1_050_000) }] } })
  assert.ok((events[0]!.input as string).length <= 1_000_000)
  assert.equal((events[0]!.nativeMessageId as string).length, 200)

  p.event({ type: 'plan/mode', seq: 2, data: { active: true } })
  p.event({ type: 'plan/mode', seq: 3, data: { active: true } })
  p.event({ type: 'plan/mode', seq: 4, data: { active: false } })
  assert.deepEqual(events.filter((e) => e.kind === 'mode_changed'), [
    { kind: 'mode_changed', planMode: true, modeId: 'plan' },
    { kind: 'mode_changed', planMode: false, modeId: 'default' },
  ])

  p.suppressCommandResult('sup-1')
  p.event({ type: 'command/run', seq: 5, data: { commandId: 'sup-1', name: '///' } })
  p.event({ type: 'command/done', seq: 6, data: { commandId: 'sup-1', kind: 'success', text: 'ok' } })
  assert.equal(p.hasCommandResult('sup-1'), true)
  assert.equal(events.filter((e) => e.kind === 'command_result').length, 0)

  for (const e of events) {
    assert.ok(EVENT_BODY_SCHEMAS.some((schema) => schema.safeParse(e).success), JSON.stringify(e))
  }
})

test('DshProjector projects request/context window and growing context usage across turns (disjoint DSH tokens + stream fallback)', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))

  // Seed contextWindow before any request/context (e.g., resumed session after host restart)
  p.syncContextWindow(1_000_000)

  // Turn 1: prompt tokens split across uncached input + cacheWrite
  p.event({ type: 'turn/start', seq: 1, data: { turn: 1 } })
  p.event({
    type: 'assistant/message',
    seq: 2,
    data: {
      message: { id: 'm1', content: [{ type: 'text', text: 'Turn 1 reply' }] },
      usage: { inputTokens: 1200, outputTokens: 300, cacheWriteTokens: 8800 },
    },
  })
  p.event({ type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } })

  // request/context updates window dynamically (and does not emit unknown-event noise)
  p.event({ type: 'request/context', seq: 4, data: { provider: 'deepseek-official', model: 'deepseek-flash', contextWindow: 128_000 } })

  // Turn 2: prompt cache hit dominates (inputTokens small, cacheReadTokens large) -> context usage grows
  p.event({ type: 'turn/start', seq: 5, data: { turn: 2 } })
  p.event({
    type: 'assistant/message',
    seq: 6,
    data: {
      message: { id: 'm2', content: [{ type: 'text', text: 'Turn 2 reply' }] },
      usage: { inputTokens: 500, outputTokens: 400, cacheReadTokens: 15_000, cacheWriteTokens: 500 },
    },
  })
  p.event({ type: 'turn/end', seq: 7, data: { reason: { kind: 'completed' } } })

  // Turn 3: fallback to d.stream last usage chunk when d.usage is omitted
  p.event({ type: 'turn/start', seq: 8, data: { turn: 3 } })
  p.event({
    type: 'assistant/message',
    seq: 9,
    data: {
      message: { id: 'm3', content: [{ type: 'text', text: 'Turn 3 reply' }] },
      stream: [
        { type: 'text-delta', text: 'Turn 3 reply' },
        { type: 'usage', usage: { inputTokens: 600, outputTokens: 250, cacheReadTokens: 24_400 } },
      ],
    },
  })
  p.event({ type: 'turn/end', seq: 10, data: { reason: { kind: 'completed' } } })

  const usages = events.filter((e) => e.kind === 'usage').map((e) => e.usage as Record<string, unknown>)
  assert.equal(usages.length, 3)
  assert.deepEqual(usages[0], {
    context: { tokens: 10_000, contextWindow: 1_000_000, percent: 1 },
    tokens: { input: 1200, output: 300, cacheWrite: 8800 },
  })
  assert.deepEqual(usages[1], {
    context: { tokens: 16_000, contextWindow: 128_000, percent: 12.5 },
    tokens: { input: 500, output: 400, cacheRead: 15_000, cacheWrite: 500 },
  })
  assert.deepEqual(usages[2], {
    context: { tokens: 25_000, contextWindow: 128_000, percent: 19.5 },
    tokens: { input: 600, output: 250, cacheRead: 24_400 },
  })
  assert.equal(events.filter((e) => e.code === 'E_DSH_UNKNOWN_EVENT').length, 0)
  for (const e of events) {
    assert.ok(EVENT_BODY_SCHEMAS.some((schema) => schema.safeParse(e).success), JSON.stringify(e))
  }
})

test('DshProjector preserves pure-image user messages with direct image content blocks and pending attachment metadata', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))

  const wireImg = { id: 'att_img_1', name: 'shot.png', kind: 'image', mediaType: 'image/png', size: 128, ref: '/api/v1/attachments/att_img_1' }
  p.expectInput('inp-img-1', '', { kind: 'user' }, [wireImg])
  p.event({
    type: 'user/message',
    seq: 1,
    data: {
      id: 'u-img-1',
      source: { kind: 'user' },
      content: [{ type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=', name: 'shot.png' }],
    },
  })

  // Unprompted pure-image user/message with direct image block (no pending expectInput)
  p.event({
    type: 'user/message',
    seq: 2,
    data: {
      id: 'u-img-2',
      source: { kind: 'user' },
      content: [{ type: 'image', mediaType: 'image/webp', data: 'UklGRg==' }],
    },
  })

  const userMsgs = events.filter((e) => e.kind === 'user_message')
  assert.equal(userMsgs.length, 2)
  assert.equal(userMsgs[0]!.input, '')
  assert.equal(userMsgs[0]!.inputId, 'inp-img-1')
  assert.deepEqual(userMsgs[0]!.attachments, [wireImg])
  assert.equal(userMsgs[1]!.input, '')
  assert.equal((userMsgs[1]!.attachments as Array<Record<string, unknown>>).length, 1)
  assert.equal((userMsgs[1]!.attachments as Array<Record<string, unknown>>)[0]!.kind, 'image')
  assert.equal((userMsgs[1]!.attachments as Array<Record<string, unknown>>)[0]!.mediaType, 'image/webp')
  for (const e of events) {
    assert.ok(EVENT_BODY_SCHEMAS.some((schema) => schema.safeParse(e).success), JSON.stringify(e))
  }
})

test('DshProjector strips host-injected attachment path/id notes on both live turns and reconnect replays', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))

  const wireImg = { id: 'att_abc123', name: 'shot.png', kind: 'image', mediaType: 'image/png', size: 512, ref: '/api/v1/attachments/att_abc123' }

  // Live text-only fallback turn: DSH user/message carries user text + trailing host-injected reference block
  p.expectInput('inp-live', '转发给 Mac Claude', { kind: 'user' }, [wireImg])
  p.event({
    type: 'user/message',
    seq: 1,
    data: {
      id: 'u-live',
      source: { kind: 'user' },
      content: [
        { type: 'text', text: '转发给 Mac Claude' },
        { type: 'text', text: '[Attached image: shot.png (image/png, attachment_id=att_abc123) at /var/lib/anywhereai-chief/home/attachments/ses_1/att_abc123_shot.png]' },
      ],
    },
  })

  // Live pure-image turn (empty user text) with native image + trailing host-injected reference block
  p.expectInput('inp-img-only', '', { kind: 'user' }, [wireImg])
  p.event({
    type: 'user/message',
    seq: 2,
    data: {
      id: 'u-img-only',
      source: { kind: 'user' },
      content: [
        { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=', name: 'shot.png' },
        { type: 'text', text: '[Attached image: shot.png (image/png, attachment_id=att_abc123) at /var/lib/anywhereai-chief/home/attachments/ses_1/att_abc123_shot.png]' },
      ],
    },
  })

  // Reconnect replay (no expectedInput) of text-only fallback message: strips raw path line AND recovers Hub attachment ref
  p.event({
    type: 'user/message',
    seq: 3,
    data: {
      id: 'u-replay',
      source: { kind: 'user' },
      content: [
        { type: 'text', text: '看看这张图' },
        { type: 'text', text: '[Attached image: shot.png (image/png, attachment_id=att_abc123) at /var/lib/anywhereai-chief/home/attachments/ses_1/att_abc123_shot.png]' },
      ],
    },
  })

  const userMsgs = events.filter((e) => e.kind === 'user_message')
  assert.equal(userMsgs.length, 3)

  assert.equal(userMsgs[0]!.input, '转发给 Mac Claude')
  assert.equal(userMsgs[0]!.inputId, 'inp-live')
  assert.equal(userMsgs[0]!.evidence, 'acknowledged')
  assert.deepEqual(userMsgs[0]!.attachments, [wireImg])

  assert.equal(userMsgs[1]!.input, '')
  assert.equal(userMsgs[1]!.inputId, 'inp-img-only')
  assert.equal(userMsgs[1]!.evidence, 'acknowledged')
  assert.deepEqual(userMsgs[1]!.attachments, [wireImg])

  assert.equal(userMsgs[2]!.input, '看看这张图')
  assert.deepEqual(userMsgs[2]!.attachments, [
    { id: 'att_abc123', name: 'shot.png', kind: 'image', mediaType: 'image/png', ref: '/api/v1/attachments/att_abc123' },
  ])

  for (const e of events) {
    assert.ok(EVENT_BODY_SCHEMAS.some((schema) => schema.safeParse(e).success), JSON.stringify(e))
  }
})

test('internal Bot initialization kickoff prompts stay hidden while the Bot opening greeting projects cleanly', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))
  p.event({ type: 'turn/start', seq: 1, data: { turn: 1 } })
  // Rewritten platform kickoff
  p.event({
    type: 'user/message',
    seq: 2,
    data: {
      id: 'k-platform',
      source: { kind: 'bot', form: 'relay', role: 'kickoff', exchangeId: 'ex-1', senderName: 'You', anywhereKind: 'anywhere-bot-kickoff' },
      content: [{ type: 'text', text: '[AnywhereAI Bot 初始化]\n你刚刚初始化完成' }],
    },
  })
  // Raw legacy DS-Bot kickoff replay
  p.event({
    type: 'user/message',
    seq: 3,
    data: {
      id: 'k-legacy',
      source: { kind: 'bot', form: 'relay', role: 'kickoff', exchangeId: 'ex-2', senderName: 'You' },
      content: [{ type: 'text', text: '[Bot team setup]\nThe user just created you.' }],
    },
  })
  // Internal Bot profile update & handoff injections must also stay hidden from visible chat bubbles
  p.event({
    type: 'user/message',
    seq: 4,
    data: {
      id: 'u-platform',
      source: { kind: 'bot', form: 'relay', role: 'update', exchangeId: 'ex-3', senderName: 'You', anywhereKind: 'anywhere-bot-update' },
      content: [{ type: 'text', text: '[AnywhereAI 设定更新通知]\n用户刚刚更新了设定' }],
    },
  })
  p.event({
    type: 'user/message',
    seq: 5,
    data: {
      id: 'h-part2',
      source: { kind: 'bot', form: 'relay', role: 'handoff', handoff: true, exchangeId: 'ex-4', senderName: 'DS Bot' },
      content: [{ type: 'text', text: '[Handoff · part 2]\nAnywhereAI moved your own chat...' }],
    },
  })
  p.event({
    type: 'assistant/message',
    seq: 6,
    data: { message: { id: 'greet-1', content: [{ type: 'text', text: '「AnywhereAI」项目管家已就位，等待你的指示。' }] } },
  })
  p.event({ type: 'turn/end', seq: 7, data: { turn: 1, reason: { kind: 'completed' } } })

  assert.equal(events.filter((e) => e.kind === 'user_message').length, 0, 'kickoff prompts must not leak into visible chat transcript')
  assert.equal(events.filter((e) => e.kind === 'text_delta').map((e) => e.text).join(''), '「AnywhereAI」项目管家已就位，等待你的指示。')
  assert.equal(events.at(-1)?.kind, 'turn_ended')
  for (const e of events) {
    assert.ok(EVENT_BODY_SCHEMAS.some((schema) => schema.safeParse(e).success), JSON.stringify(e))
  }
})

test('P1-6: DshProjector buffers [NO_REPLY] streaming deltas without partial flicker, flushes normal [ text, and drops silent bot relays', () => {
  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))

  // 1) Silent bot relay user/message is dropped from visible timeline
  p.event({
    type: 'user/message',
    seq: 1,
    data: {
      id: 'relay-silent-1',
      source: { kind: 'bot', form: 'relay', senderName: '文献助理' },
      content: [{ type: 'text', text: '[Reply from 文献助理]\n[NO_REPLY]' }],
    },
  })
  assert.equal(events.filter((e) => e.kind === 'user_message').length, 0, 'silent bot relay must not emit user_message')

  // 2) Streaming [NO_REPLY] token is buffered during chunks so no partial `[NO_` flickers,
  //    then emitted cleanly once at assistant/message reconciliation
  p.event({ type: 'turn/start', seq: 2, data: { turn: 1 } })
  p.stream({ type: 'start', attemptId: 'silent-a', revision: 1 })
  p.stream({ type: 'chunk', attemptId: 'silent-a', revision: 2, index: 0, chunk: { type: 'text-delta', index: 0, text: '[' } })
  p.stream({ type: 'chunk', attemptId: 'silent-a', revision: 3, index: 1, chunk: { type: 'text-delta', index: 0, text: 'NO_' } })
  p.stream({ type: 'chunk', attemptId: 'silent-a', revision: 4, index: 2, chunk: { type: 'text-delta', index: 0, text: 'REPLY]' } })
  assert.equal(events.filter((e) => e.kind === 'text_delta').length, 0, 'streaming [NO_REPLY] chunks must be held back to avoid UI flicker')

  p.event({
    type: 'assistant/message',
    seq: 3,
    data: { message: { id: 'asst-silent', content: [{ type: 'text', text: '[NO_REPLY]' }] } },
  })
  p.event({ type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.deepEqual(
    events.filter((e) => e.kind === 'text_delta').map((e) => e.text),
    ['[NO_REPLY]'],
  )

  // 3) Normal text starting with `[` (e.g. `[[notes]]` or `[进度] 完成`) flushes immediately once it diverges from silent tokens
  events.length = 0
  p.event({ type: 'turn/start', seq: 5, data: { turn: 2 } })
  p.stream({ type: 'start', attemptId: 'normal-b', revision: 1 })
  p.stream({ type: 'chunk', attemptId: 'normal-b', revision: 2, index: 0, chunk: { type: 'text-delta', index: 0, text: '[' } })
  assert.equal(events.filter((e) => e.kind === 'text_delta').length, 0)
  p.stream({ type: 'chunk', attemptId: 'normal-b', revision: 3, index: 1, chunk: { type: 'text-delta', index: 0, text: '进度] 已完成' } })
  assert.equal(events.filter((e) => e.kind === 'text_delta').map((e) => e.text).join(''), '[进度] 已完成')
  p.event({
    type: 'assistant/message',
    seq: 6,
    data: { message: { id: 'asst-normal', content: [{ type: 'text', text: '[进度] 已完成' }] } },
  })
  p.event({ type: 'turn/end', seq: 7, data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal(events.filter((e) => e.kind === 'text_delta').map((e) => e.text).join(''), '[进度] 已完成')
})

test('DshProjector handles degenerate [NO_REPLY] + Inside thought replies cleanly (parity + streaming reconciliation + relay filter)', () => {
  const degenerateScreenshot = [
    '[NO_REPLY]advance [NO_REPLY]',
    '',
    '```',
    'Inside thought – emit strictly `[NO_REPLY]`.',
    '```',
    '',
    '[NO_REPLY]',
  ].join('\n')

  for (const s of [
    degenerateScreenshot,
    degenerateScreenshot.replace('`[NO_REPLY]`', '`[N0_REPLY]`'),
    '[NO_REPLY]advance [NO_REPLY]\n\n```markdown\nInside thought – emit strictly `[NO_REPLY]`.\n```\n\n[NO_REPLY]',
    '[NO_REPLY]\n[NO_REPLY]',
    '[PASS] [NO_REPLY]',
    '[NO_REPLY]advance [NO_REPLY]根',
    '[NO_REPLY]\nInternal thought: stay silent.\n[NO_REPLY]',
    '[NO_REPLY]\nThought: strictly return [PASS]\n[PASS]',
  ]) {
    assert.equal(isSilentNoReplyText(s), true, `projector must recognize degenerate silent text: ${JSON.stringify(s)}`)
  }
  for (const s of [
    '[NO_REPLY] 还有别的事',
    '[NO_REPLY] 还有别的事 [NO_REPLY]',
    '[NO_REPLY]\n\n任务完成了，改动如下……',
    '[NO_REPLY] Fixed the bug in auth.ts [NO_REPLY]',
    '[NO_REPLY]\n```\nconst x = 1\n```\n[NO_REPLY]',
    '[NO_REPLY]\n```\nreturn null;\n```\n[NO_REPLY]',
    '[NO_REPLY]\n```\ncontinue\n```\n[NO_REPLY]',
    '[NO_REPLY] ```FAILED [NO_REPLY]',
    '[NO_REPLY]\nInside thought – user must approve PR #42.\n[NO_REPLY]',
    '[NO_REPLY] advance [NO_REPLY]',
    '[NO_REPLY] continue [NO_REPLY]',
    '[NO_REPLY] done [NO_REPLY]',
    '[NO_REPLY] wait [NO_REPLY]',
    '[NO_REPLY] pass [NO_REPLY]',
    '`[NO_REPLY]` / `[PASS]`',
    '`[NO_REPLY]`, `[PASS]`',
    '`[NO_REPLY]`: strictly emit `[NO_REPLY]` / `[PASS]`',
    '[NO_REPLY]\nNote: strictly emit [NO_REPLY].\n[NO_REPLY]',
    '[NO_REPLY] [NO_REPLY]\n\n好',
    '[NO_REPLY] [NO_REPLY] Y',
    '请用 [NO_REPLY] 表示静默',
    '[NO_REPLY] 的用法说明：无需回复时输出 [NO_REPLY]',
    '[NO_REPLY]advance',
    '[NO_REPLY] ok [NO_REPLY]',
    `[NO_REPLY] ${'advance '.repeat(45)}[NO_REPLY]`,
  ]) {
    assert.equal(isSilentNoReplyText(s), false, `projector must NOT swallow real reply: ${JSON.stringify(s)}`)
  }
  assert.equal(isSilentNoReplyText(null as any), false)
  assert.equal(isSilentNoReplyText(undefined as any), false)
  const redosT0 = performance.now()
  assert.equal(isSilentNoReplyText('a' + '`'.repeat(100_000) + 'b'), false)
  assert.equal(isSilentNoReplyText('[NO_REPLY] '.repeat(10_000)), false)
  assert.ok(performance.now() - redosT0 < 100, 'projector isSilentNoReplyText must stay linear on 100KB adversarial inputs')

  const events: Array<Record<string, unknown>> = []
  const p = new DshProjector((e: Record<string, unknown>) => events.push(e))

  // 1) Degenerate silent relay is suppressed, while bookended business reply passes through
  p.event({
    type: 'user/message',
    seq: 1,
    data: {
      id: 'relay-deg-silent',
      source: { kind: 'bot', form: 'relay', senderName: 'fwm 管家' },
      content: [{ type: 'text', text: `[Reply from fwm 管家]\n${degenerateScreenshot}` }],
    },
  })
  assert.equal(events.filter((e) => e.kind === 'user_message').length, 0)

  p.event({
    type: 'user/message',
    seq: 2,
    data: {
      id: 'relay-biz-bookend',
      source: { kind: 'bot', form: 'relay', senderName: 'fwm 管家' },
      content: [{ type: 'text', text: '[Reply from fwm 管家]\n[NO_REPLY] 还有别的事 [NO_REPLY]' }],
    },
  })
  assert.equal(events.filter((e) => e.kind === 'user_message').length, 1)

  // 2) Streaming degenerate reply where mid-stream chunks already flushed past silentPrefixBuf
  //    MUST reconcile the closing `[NO_REPLY]` suffix at assistant/message so Core/Web receive full bookended text
  events.length = 0
  p.event({ type: 'turn/start', seq: 3, data: { turn: 1 } })
  p.stream({ type: 'start', attemptId: 'deg-a', revision: 1 })
  p.stream({ type: 'chunk', attemptId: 'deg-a', revision: 2, index: 0, chunk: { type: 'text-delta', index: 0, text: '[NO_REPLY]' } })
  p.stream({ type: 'chunk', attemptId: 'deg-a', revision: 3, index: 1, chunk: { type: 'text-delta', index: 0, text: 'advance [NO_REPLY]\n\n```\nInside thought – emit strictly `[NO_REPLY]`.\n```\n\n' } })
  // Closing `[NO_REPLY]` arrives only in settled assistant/message
  p.event({
    type: 'assistant/message',
    seq: 4,
    data: { message: { id: 'asst-deg', content: [{ type: 'text', text: degenerateScreenshot }] } },
  })
  p.event({ type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } })

  assert.equal(events.some((e) => e.code === 'E_DSH_STREAM_MISMATCH'), false)
  assert.equal(events.filter((e) => e.kind === 'text_delta').map((e) => e.text).join(''), degenerateScreenshot)

  // 3) When all degenerate chunks already streamed before assistant/message, reconcile must NOT duplicate text
  events.length = 0
  p.event({ type: 'turn/start', seq: 6, data: { turn: 2 } })
  p.stream({ type: 'start', attemptId: 'deg-b', revision: 1 })
  p.stream({ type: 'chunk', attemptId: 'deg-b', revision: 2, index: 0, chunk: { type: 'text-delta', index: 0, text: '[NO_REPLY]' } })
  p.stream({ type: 'chunk', attemptId: 'deg-b', revision: 3, index: 1, chunk: { type: 'text-delta', index: 0, text: 'advance [NO_REPLY]\n\n```\nInside thought – emit strictly `[NO_REPLY]`.\n```\n\n' } })
  p.stream({ type: 'chunk', attemptId: 'deg-b', revision: 4, index: 2, chunk: { type: 'text-delta', index: 0, text: '[NO_REPLY]' } })
  p.event({
    type: 'assistant/message',
    seq: 7,
    data: { message: { id: 'asst-deg-2', content: [{ type: 'text', text: degenerateScreenshot }] } },
  })
  p.event({ type: 'turn/end', seq: 8, data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal(events.some((e) => e.code === 'E_DSH_STREAM_MISMATCH'), false)
  assert.equal(events.filter((e) => e.kind === 'text_delta').map((e) => e.text).join(''), degenerateScreenshot)
})

test('DshProjector tracks running=true even when turn/start (and stream start) were missed before observer bind', () => {
  // 1) Missed turn/start + missed stream start: live stream chunk & assistant/message keep running=true until turn/end
  const events1: Array<Record<string, unknown>> = []
  const p1 = new DshProjector((e: Record<string, unknown>) => events1.push(e))
  assert.equal(p1.running, false)

  p1.stream({ type: 'chunk', attemptId: 'att-missed', revision: 1, index: 3, chunk: { type: 'text-delta', index: 0, text: 'partial' } })
  assert.equal(p1.running, true, 'live stream chunk without prior turn/start or stream start must mark projector running')
  assert.equal(events1.filter((e) => e.kind === 'text_delta').length, 0, 'unmatched chunk must not emit partial text before assistant/message')

  p1.event({
    type: 'assistant/message',
    seq: 4,
    data: {
      message: {
        id: 'msg-kickoff-1',
        content: [
          { type: 'reasoning', text: '检查项目配置并输出就绪说明。' },
          { type: 'text', text: '项目管家已就位，当前一切就绪，等你直接交代任务。' },
        ],
      },
    },
  })
  assert.equal(p1.running, true, 'assistant/message must keep projector running until turn/end settles the turn')
  assert.equal(events1.filter((e) => e.kind === 'text_delta').map((e) => e.text).join(''), '项目管家已就位，当前一切就绪，等你直接交代任务。')
  assert.equal(events1.filter((e) => e.kind === 'reasoning').length, 1)

  p1.event({ type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(p1.running, false, 'turn/end must clear projector running back to false')
  assert.equal(events1.at(-1)?.kind, 'turn_ended')
  assert.deepEqual(events1.at(-1)?.outcome, { kind: 'completed' })

  // 2) Missed turn/start followed by step/start or tool/call also keeps running=true until turn/end
  const events2: Array<Record<string, unknown>> = []
  const p2 = new DshProjector((e: Record<string, unknown>) => events2.push(e))
  p2.event({ type: 'step/start', seq: 2, data: { step: 1 } })
  assert.equal(p2.running, true)
  p2.event({ type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(p2.running, false)
})

test('DshProjector clears running after post-turn compaction/end while keeping running=true across mid-turn compaction', () => {
  // 1) Post-turn background compaction (turn/end -> compaction/start -> compaction/end) must return to idle!
  const ev1: Array<Record<string, unknown>> = []
  const p1 = new DshProjector((e: Record<string, unknown>) => ev1.push(e))
  p1.event({ type: 'turn/start', seq: 1, data: { turn: 1 } })
  assert.equal(p1.running, true)
  p1.event({ type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(p1.running, false)
  p1.event({ type: 'compaction/start', seq: 3, data: {} })
  assert.equal(p1.running, true, 'active compaction holds session busy while compacting')
  p1.event({ type: 'compaction/end', seq: 4, data: {} })
  assert.equal(p1.running, false, 'post-turn compaction/end MUST clear running back to false so queued messages drain')
  assert.deepEqual(ev1.map((e) => e.kind), ['turn_started', 'turn_ended', 'compaction_started', 'compaction_ended'])

  // 2) Mid-turn compaction (turn/start -> compaction/start -> compaction/end -> turn/end) must stay running until turn/end!
  const ev2: Array<Record<string, unknown>> = []
  const p2 = new DshProjector((e: Record<string, unknown>) => ev2.push(e))
  p2.event({ type: 'turn/start', seq: 1, data: { turn: 1 } })
  p2.event({ type: 'compaction/start', seq: 2, data: {} })
  assert.equal(p2.running, true)
  p2.event({ type: 'compaction/end', seq: 3, data: {} })
  assert.equal(p2.running, true, 'mid-turn compaction/end must NOT prematurely mark active turn idle')
  p2.event({ type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(p2.running, false)
})
