import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { fromAgentEvent, toAgentEvents, createAgentEventProjector, toolKindOf, failureI18nKey, parseToolInput } from '../src/web-bridge.ts'
import { SessionEventDraftSchema, sealEvent } from '../src/events.ts'
import { AgentEventSchema, type AgentEvent } from '../src/agent-event.ts'

const A = (e: object): AgentEvent => AgentEventSchema.parse({ at: 1000, ...e })
const SID = 'sess-w'

test('persistent native question survives turn end with real options, then resolves', () => {
  const p = createAgentEventProjector()
  const question = A({ t: 'question.request', requestId: 'native-q', persistent: true, questions: [{ id: 'q', text: 'Choose', multi: true, allowOther: false, secret: true, options: [{ id: 'one', label: 'First', hint: 'hint' }] }] })
  const draft = fromAgentEvent(question, { sessionId: SID })[0]!
  assert.equal(draft.kind, 'app_request')
  const start = fromAgentEvent(A({t:'turn.start',turn:1}), {sessionId:SID})[0]!
  p.push(sealEvent(start,1))
  const req=p.push(sealEvent(draft,2)).find(e=>e.t==='question.request')
  assert.ok(req?.t==='question.request' && req.persistent)
  assert.deepEqual(req.questions,question.t==='question.request'?question.questions:[])
  const end=p.push(sealEvent(fromAgentEvent(A({t:'turn.end',turn:1,reason:'done'}),{sessionId:SID})[0]!,3))
  assert.ok(end.some(e=>e.t==='state' && e.state==='waiting_user'))
  const answer=p.push(sealEvent(fromAgentEvent(A({t:'question.resolve',requestId:'native-q',answers:{q:'["one"]'}}),{sessionId:SID})[0]!,4))
  assert.ok(answer.some(e=>e.t==='question.resolve' && e.answers.q==='["one"]'))
  assert.ok(answer.some(e=>e.t==='state' && e.state==='idle'))
})

test('declined question (app_resolved decision=deny) projects as question.resolve with declined=true', () => {
  const p = createAgentEventProjector()
  const qReq = fromAgentEvent(A({ t: 'question.request', requestId: 'q-dec', questions: [{ id: 'q1', text: 'Continue?', allowOther: true, options: [{ id: 'y', label: 'Yes' }] }] }), { sessionId: SID })[0]!
  p.push(sealEvent(qReq, 1))
  const declineDraft = fromAgentEvent(A({ t: 'question.resolve', requestId: 'q-dec', answers: {}, declined: true }), { sessionId: SID })[0]!
  assert.equal(declineDraft.kind, 'app_resolved')
  assert.equal('decision' in declineDraft ? declineDraft.decision : undefined, 'deny')
  const projected = p.push(sealEvent(declineDraft, 2))
  const resolved = projected.find((e) => e.t === 'question.resolve')
  assert.ok(resolved?.t === 'question.resolve' && resolved.declined === true)
  assert.ok(projected.some((e) => e.t === 'state' && e.state === 'idle'))
})

/** A representative web transcript (v1 shapes, as lib/mockAgentRun.ts would emit). */
const v1: AgentEvent[] = [
  A({ t: 'user', id: 'u1', text: 'hello', from: 'chief', attachments: [{ id: 'a1', name: 'x.png', kind: 'image', size: 5 }] }),
  A({ t: 'message', id: 'm1', role: 'agent', text: 'card', agentId: 'ag', result: true, card: { kind: 'x' } }),
  A({ t: 'turn.start', turn: 1 }),
  A({ t: 'thought.delta', id: 'th1', text: 'hmm' }),
  A({ t: 'text.delta', id: 'tx1', text: 'ok' }), A({ t: 'text.end', id: 'tx1' }),
  A({ t: 'tool.start', callId: 'c1', name: 'Bash', kind: 'run', title: 'ls', input: 'ls', locations: [{ path: 'a.ts', line: 3 }] }),
  A({ t: 'tool.update', callId: 'c1', status: 'done', output: 'a b', exitCode: 0, diff: [{ path: 'a.ts', oldText: null, newText: 'x' }] }),
  A({ t: 'plan', entries: [{ text: 'step', status: 'running' }] }),
  A({ t: 'approval.request', requestId: 'ap1', callId: 'c1', action: 'Edit', detail: 'a.ts', options: [{ id: 'allow_once', kind: 'allow_once', name: 'Allow once' }, { id: 'deny', kind: 'deny', name: 'Deny' }] }),
  A({ t: 'approval.resolve', requestId: 'ap1', decision: 'allow_once' }),
  A({ t: 'question.request', requestId: 'q1', questions: [{ id: 'k', text: 'Which?', options: [{ id: 'a', label: 'A' }], multi: false }] }),
  A({ t: 'question.resolve', requestId: 'q1', answers: { k: 'a' } }),
  A({ t: 'usage', used: 10, window: 100 }), A({ t: 'compaction', status: 'started' }), A({ t: 'compaction', status: 'done' }),
  A({ t: 'state', state: 'waiting_user' }), A({ t: 'result', messageId: 'm1', on: true }),
  A({ t: 'turn.end', turn: 1, reason: 'error', error: 'boom' }),
]

describe('web AgentEvent → protocol → AgentEvent', () => {
  test('every web event maps to valid protocol drafts', () => {
    for (const a of v1) {
      const drafts = fromAgentEvent(a, { sessionId: SID })
      assert.ok(drafts.length >= 1, a.t)
      for (const d of drafts) { const r = SessionEventDraftSchema.safeParse(d); assert.ok(r.success, `${a.t} → ${d.kind}: ${r.success ? '' : JSON.stringify(r.error.issues)}`) }
    }
  })
  test('each web event survives the round trip (original fields reappear unchanged in a projected event, `at` preserved)', () => {
    for (const a of v1) {
      const back = toAgentEvents(fromAgentEvent(a, { sessionId: SID }).map((d, i) => sealEvent(d, i + 1)))
      const { seq: _q, ...want } = a as Record<string, unknown>
      const hit = back.some((b) => isSubset(want, b))
      assert.ok(hit, `${a.t} lost in round trip; got ${JSON.stringify(back)}`)
    }
  })
  test('a whole transcript projected through ONE projector keeps order and content (modulo synthesized state events)', () => {
    const drafts = v1.flatMap((a) => fromAgentEvent(a, { sessionId: SID })).map((d, i) => sealEvent(d, i + 1))
    const back = toAgentEvents(drafts).filter((e) => e.t !== 'state' || v1.some((v) => v.t === 'state'))
    const texts = back.filter((e) => e.t === 'text.delta').map((e) => (e as { text: string }).text); assert.deepEqual(texts, ['ok'])
    assert.deepEqual(back.filter((e) => e.t === 'tool.update').map((e) => (e as { status?: string }).status), ['done'])
    assert.equal(back.find((e) => e.t === 'turn.end') !== undefined, true)
  })
  test('non-string tool input is stringified (documented lossy case)', () => {
    const d = fromAgentEvent(A({ t: 'tool.start', callId: 'c', name: 'x', kind: 'other', input: { a: 1 } }), { sessionId: SID })[0]
    assert.ok(d && d.kind === 'tool_call_started' && d.input === '{"a":1}')
  })
  test('v2-only events round-trip too (agent.link, task.*, input.state, retry, notice, request.cancel)', () => {
    const v2: AgentEvent[] = [
      A({ t: 'agent.link', parent: 'p', child: 'c', via: 'tool_call' }), A({ t: 'task.start', taskId: 't', taskType: 'agent', toolCallId: 'c1', childSessionId: 'cs' }),
      A({ t: 'task.update', taskId: 't', status: 'running' }), A({ t: 'task.end', taskId: 't', status: 'completed', summary: 's' }),
      A({ t: 'input.state', inputId: 'i', state: 'queued' }), A({ t: 'retry', attempt: 2, maxAttempts: 3, delayMs: 100, reason: 'overloaded' }),
      A({ t: 'request.cancel', requestId: 'r' }), A({ t: 'notice', tone: 'warn', code: 'x', text: 'y' }), A({ t: 'session.state', state: 'queued' }),
      A({ t: 'turn.end', turn: 2, reason: 'error', error: 'quota', failure: { class: 'quota', resetsAt: '2026-12-01T00:00:00Z' } }),
      A({ t: 'approval.resolve', requestId: 'r', decision: 'cancelled', by: 'auto' }), A({ t: 'approval.resolve', requestId: 'r2', decision: 'deny', by: 'chief' }),
      A({ t: 'commands.updated', commands: [{ name: 'plan', description: 'Toggle plan mode', source: 'native', modeAction: 'plan' }], modes: [{ id: 'plan', label: 'Plan Mode' }] }),
      A({ t: 'mode.changed', planMode: true, modeId: 'plan', permissionMode: 'read', reason: 'user command' }),
      A({ t: 'command.result', command: 'plan', args: 'on', ok: true, output: 'Plan mode enabled', planMode: true, modeId: 'plan' }),
    ]
    for (const a of v2) {
      const back = toAgentEvents(fromAgentEvent(a, { sessionId: SID }).map((d, i) => sealEvent(d, i + 1)))
      const { seq: _q, ...want } = a as Record<string, unknown>
      assert.ok(back.some((b) => isSubset(want, b)), `${a.t} ${JSON.stringify(back)}`)
    }
  })
})

describe('projector behaviour', () => {
  const mk = (kind: string, extra: object = {}, seq = 1, agentPath: string[] = []) => ({ sessionId: SID, agentPath, receivedAt: 10 + seq, seq, kind, ...extra }) as never
  test('turn numbers increase; turn_active after turn_started does not double-start', () => {
    const p = createAgentEventProjector()
    const a = [...p.push(mk('turn_started', { requestId: 'r' })), ...p.push(mk('turn_active', {}, 2)), ...p.push(mk('turn_ended', { outcome: { kind: 'completed' } }, 3)), ...p.push(mk('turn_active', {}, 4))]
    assert.deepEqual(a.filter((e) => e.t === 'turn.start').map((e) => (e as { turn: number }).turn), [1, 2])
    assert.equal(p.turn, 2)
  })
  test('messageId change inside one turn splits assistant text (fluidity-a gap 6)', () => {
    const p = createAgentEventProjector()
    const a = [...p.push(mk('turn_started')), ...p.push(mk('text_delta', { text: 'a', messageId: 'm1' }, 2)), ...p.push(mk('text_delta', { text: 'b', messageId: 'm2' }, 3))]
    assert.deepEqual(a.filter((e) => e.t === 'text.delta').map((e) => (e as { id: string }).id), ['m1', 'm2']); assert.ok(a.some((e) => e.t === 'text.end' && e.id === 'm1'))
  })
  test('exit during a turn ends it as error with runtime_exited class; clean exit as done', () => {
    const p = createAgentEventProjector(); p.push(mk('turn_started'))
    const a = p.push(mk('exited', { code: 137 }, 2)); const end = a.find((e) => e.t === 'turn.end')
    assert.ok(end && end.t === 'turn.end' && end.reason === 'error' && end.failure?.class === 'runtime_exited')
  })
  test('draft (no seq) events project without seq', () => {
    const p = createAgentEventProjector(); const out = p.push({ sessionId: SID, agentPath: [], receivedAt: 1, kind: 'text_delta', text: 'x' }); assert.ok(out.every((e) => e.seq === undefined))
  })
  test('toolKindOf classification and failure i18n key', () => {
    assert.deepEqual(['Read', 'Edit', 'Bash', 'Grep', 'WebFetch', 'Mystery'].map((n) => toolKindOf(n)), ['read', 'edit', 'run', 'search', 'web', 'other'])
    assert.equal(failureI18nKey('quota'), 'failure.quota'); assert.equal(failureI18nKey('nope'), 'failure.unknown')
  })
})

/** Every field of `want` appears unchanged in `got` (got may add v2 fields: the projection is a superset). */
function isSubset(want: unknown, got: unknown): boolean {
  if (Array.isArray(want)) return Array.isArray(got) && want.length === got.length && want.every((w, i) => isSubset(w, got[i]))
  if (want && typeof want === 'object') return !!got && typeof got === 'object' && Object.entries(want).every(([k, w]) => w === undefined || isSubset(w, (got as Record<string, unknown>)[k]))
  return want === got
}
function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sortKeys(x)]))
  return v
}

// ── 2026-11-22 bugfix: tool arguments are JSON strings on the wire and objects in the UI ────────────────────────────
const S = (body: object, seq: number) => sealEvent({ sessionId: SID, agentPath: [], receivedAt: 1_000 + seq, ...body } as never, seq)

test('parseToolInput: parses JSON strings, drops empty args, keeps unparsable text', () => {
  assert.deepEqual(parseToolInput('{"command":"ls -la"}'), { command: 'ls -la' })
  assert.deepEqual(parseToolInput('  [1,2] '), [1, 2])
  assert.equal(parseToolInput('{}'), undefined)
  assert.equal(parseToolInput(''), undefined)
  assert.equal(parseToolInput(undefined), undefined)
  assert.equal(parseToolInput(null), undefined)
  assert.equal(parseToolInput('{"command":'), '{"command":')   // streaming partial stays readable
  assert.deepEqual(parseToolInput({ path: '/tmp/a' }), { path: '/tmp/a' })
  assert.equal(parseToolInput({}), undefined)
})

test('tool_call_started projects parsed input and a human title', () => {
  const p = createAgentEventProjector()
  const start = p.push(S({ kind: 'tool_call_started', callId: 'c1', tool: 'Bash', input: '{"command":"npm test"}' }, 1)).find((e) => e.t === 'tool.start') as any
  assert.deepEqual(start.input, { command: 'npm test' })
  assert.equal(start.title, 'npm test')
})

test('tool_call_input replaces the streamed partial with the parsed object', () => {
  const p = createAgentEventProjector()
  p.push(S({ kind: 'tool_call_input_delta', callId: 'c1', delta: '{"file_path":"/a' }, 1))
  const upd = p.push(S({ kind: 'tool_call_input', callId: 'c1', input: '{"file_path":"/a/b.md"}' }, 2)).find((e) => e.t === 'tool.update') as any
  assert.deepEqual(upd.input, { file_path: '/a/b.md' })
  assert.equal(upd.inputPartial, false)
})

test('empty tool arguments never materialise an input field', () => {
  const p = createAgentEventProjector()
  const start = p.push(S({ kind: 'tool_call_started', callId: 'c2', tool: 'Read', input: '{}' }, 1)).find((e) => e.t === 'tool.start') as any
  assert.equal(start.input, undefined)
  assert.equal(start.title, undefined)
})

test('tool_call_started preserves MCP server & rawTool and doc_written projects to doc.write', () => {
  const p = createAgentEventProjector()
  const start = p.push(S({ kind: 'tool_call_started', callId: 'c3', tool: 'mcp__github__list_prs', toolName: 'list_prs', server: 'github', input: '{"repo":"orca"}' }, 1)).find((e) => e.t === 'tool.start') as any
  assert.equal(start.name, 'list_prs')
  assert.equal(start.server, 'github')
  assert.equal(start.rawTool, 'mcp__github__list_prs')
  const roundTripped = fromAgentEvent(start, { sessionId: SID })[0] as any
  assert.equal(roundTripped.server, 'github')
  assert.equal(roundTripped.tool, 'mcp__github__list_prs')
  assert.equal(roundTripped.toolName, 'list_prs')

  const docEv = p.push(S({ kind: 'doc_written', path: 'notes/a.md', revision: 2, changesetId: 'cs_1', change: 'update', session: 'ui' }, 2))[0] as any
  assert.equal(docEv.t, 'doc.write')
  assert.equal(docEv.path, 'notes/a.md')
  assert.equal(docEv.revision, 2)
  assert.equal(docEv.session, 'ui')
})

test('tool_call_ended clears inputPartial even when tool_call_input never arrived', () => {
  const p = createAgentEventProjector()
  p.push(S({ kind: 'tool_call_started', callId: 'c_part', tool: 'Bash' }, 1))
  const mid = p.push(S({ kind: 'tool_call_input_delta', callId: 'c_part', delta: '{"command":"echo hi' }, 2)).find((e) => e.t === 'tool.update') as any
  assert.equal(mid.inputPartial, true)
  const ended = p.push(S({ kind: 'tool_call_ended', callId: 'c_part', result: 'failed', content: [{ type: 'text', text: 'aborted' }] }, 3)).find((e) => e.t === 'tool.update') as any
  assert.equal(ended.status, 'failed')
  assert.equal(ended.inputPartial, false)

  // Complete deltas whose tool_call_input was dropped still recover parsed input on tool_call_ended
  p.push(S({ kind: 'tool_call_started', callId: 'c_full', tool: 'Bash' }, 4))
  p.push(S({ kind: 'tool_call_input_delta', callId: 'c_full', delta: '{"command":"echo full"}' }, 5))
  const endedFull = p.push(S({ kind: 'tool_call_ended', callId: 'c_full', result: 'failed', content: [{ type: 'text', text: 'aborted' }] }, 6)).find((e) => e.t === 'tool.update') as any
  assert.equal(endedFull.inputPartial, false)
  assert.deepEqual(endedFull.input, { command: 'echo full' })
})

test('explicit turn_started while running auto-closes stale turn; orphaned turn_ended allocates a fresh turn number', () => {
  const p = createAgentEventProjector()
  // Turn 1 starts at t=1000, never receives turn_ended (gap/crash), then Turn 2 explicitly starts hours later!
  const s1 = p.push(S({ kind: 'turn_started' }, 1))
  assert.equal((s1.find((e) => e.t === 'turn.start') as any)?.turn, 1)
  const s2 = p.push(S({ kind: 'turn_started' }, 2))
  assert.equal((s2.find((e) => e.t === 'turn.end') as any)?.turn, 1, 'stale open turn 1 must close cleanly before turn 2 starts')
  assert.equal((s2.find((e) => e.t === 'turn.start') as any)?.turn, 2, 'explicit turn_started must NOT be dropped')
  const e2 = p.push(S({ kind: 'turn_ended', turn: 99, outcome: { kind: 'completed' } }, 3))
  assert.equal((e2.find((e) => e.t === 'turn.end') as any)?.turn, 2, 'active turn_ended keeps the matching turn.start number')

  // Orphaned turn_ended after turn 2 already ended must NOT reuse turn 2!
  const orphan = p.push(S({ kind: 'turn_ended', outcome: { kind: 'completed' } }, 4))
  assert.equal((orphan.find((e) => e.t === 'turn.end') as any)?.turn, 3, 'orphaned turn_ended must allocate a fresh turn slot')
})
