import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { EVENT_KINDS, EVENT_BODY_SCHEMAS, SessionEventSchema, SessionEventDraftSchema, decodeSessionEvent, sealEvent, EventEnvelopeSchema } from '../src/events.ts'
import { SessionMetaSchema } from '../src/session.ts'

const env = { sessionId: 'sess-1', agentPath: [] as string[], seq: 5, receivedAt: 1_700_000_000_000 }
/** One minimal valid body per kind: adding a kind without a fixture fails the coverage test below. */
const BODIES: Record<string, object> = {
  user_message: { input: 'hi', evidence: 'conversation' }, turn_started: {}, turn_active: {}, turn_yielded: { mode: 'monitoring', activeTasks: 1 }, turn_ended: { outcome: { kind: 'completed' } },
  input_queued: { inputId: 'i1' }, input_handled: { requestId: 'r1' }, input_dropped: { reason: 'turn_interrupted' }, input_withdrawn: { requestId: 'r', inputId: 'i' },
  control_rejected: { requestId: 'r', action: 'prompt', code: 'busy', reason: 'x' },
  text_delta: { text: 'a' }, reasoning: { content: { kind: 'redacted' } }, tool_call_started: { callId: 'c', tool: 'Bash' }, tool_call_input: { callId: 'c', input: '{}' },
  tool_call_input_delta: { callId: 'c', delta: '{' }, tool_call_progress: { callId: 'c', outputDelta: 'x' }, tool_call_ended: { callId: 'c', exitCode: null },
  session_linked: { parent: 'a', child: 'b', via: 'tool_call' }, task_started: { taskId: 't', taskType: 'agent' }, task_updated: { taskId: 't', status: 'running' },
  task_ended: { taskId: 't', status: 'completed' }, compaction_started: {}, compaction_ended: { outcome: 'completed' }, retry: { attempt: 1 },
  usage: { usage: { context: { tokens: 1, contextWindow: 2, percent: 50 } } }, model: { model: 'm' }, effort: { effort: 'high' }, service_tier: { serviceTier: 'default' },
  goal_changed: { goal: null }, session_title: { title: 'Engine named me' }, app_request: { requestId: 'r', type: 'session/request_permission', requestKind: 'approval' }, app_answered: { requestId: 'r' },
  app_request_cancelled: { requestId: 'r' }, released: { reason: 'dispose', nativeTurnMayContinue: true, workStartedAfterCleanupMayContinue: true }, exited: { code: 0 },
  app_resolved: { requestId: 'r', by: 'user', decision: 'deny' }, doc_written: { path: 'notes/a', revision: 1, changesetId: 'cs_1', change: 'create' }, state_changed: { state: 'idle' }, plan: { entries: [{ text: 'a', status: 'done' }] },
  message: { id: 'm', role: 'agent', text: 't' }, text_end: { id: 'm' }, result_marked: { messageId: 'm', on: true }, notice: { tone: 'info' },
  commands_updated: { commands: [{ name: 'plan', description: 'Toggle plan mode', source: 'native', modeAction: 'plan' }] },
  mode_changed: { planMode: true, modeId: 'plan' },
  command_result: { command: 'plan', ok: true, planMode: true },
  unknown_runtime_event: { originalKind: 'x', raw: { a: [1] } },
}

describe('event kinds', () => {
  test('every kind has a fixture and round-trips unchanged', () => {
    assert.deepEqual(Object.keys(BODIES).sort(), [...EVENT_KINDS].sort(), 'fixture set == kind set')
    assert.equal(EVENT_BODY_SCHEMAS.length, EVENT_KINDS.length)
    for (const kind of EVENT_KINDS) {
      const ev = { kind, ...BODIES[kind], ...env }
      const r = SessionEventSchema.safeParse(ev); assert.ok(r.success, `${kind}: ${r.success ? '' : JSON.stringify(r.error.issues)}`)
      assert.deepStrictEqual(JSON.parse(JSON.stringify(r.data)), ev, kind)
    }
  })
  test('covers every OAR kind of the record-stream spec', () => {
    const oarKinds = ['goal_changed', 'user_message', 'session_linked', 'turn_active', 'input_queued', 'input_dropped', 'input_handled', 'text_delta', 'reasoning', 'tool_call_started',
      'tool_call_input', 'tool_call_input_delta', 'tool_call_progress', 'tool_call_ended', 'turn_ended', 'compaction_started', 'compaction_ended', 'retry', 'usage', 'model', 'task_started',
      'task_updated', 'task_ended', 'effort', 'service_tier', 'app_request_cancelled', 'released', 'turn_started', 'input_withdrawn', 'control_rejected', 'app_request', 'app_answered', 'exited']
    for (const k of oarKinds) assert.ok((EVENT_KINDS as readonly string[]).includes(k), k)
  })
  test('draft vs durable: seq is required only on the durable event; sealEvent assigns it', () => {
    const { seq: _s, ...draftEnv } = env
    const draft = { kind: 'text_delta', text: 'x', ...draftEnv }
    assert.ok(SessionEventDraftSchema.safeParse(draft).success); assert.equal(SessionEventSchema.safeParse(draft).success, false)
    const sealed = sealEvent(SessionEventDraftSchema.parse(draft), 9); assert.equal(sealed.seq, 9); assert.ok(SessionEventSchema.safeParse(sealed).success)
  })
})

describe('malformed events', () => {
  const ok = { kind: 'text_delta', text: 'x', ...env }
  const bad: [string, unknown][] = [
    ['no sessionId', { ...ok, sessionId: undefined }], ['no agentPath', { ...ok, agentPath: undefined }], ['agentPath not strings', { ...ok, agentPath: [1] }],
    ['negative seq', { ...ok, seq: -1 }], ['fractional seq', { ...ok, seq: 1.5 }], ['seq as string', { ...ok, seq: '5' }], ['seq beyond 2^53', { ...ok, seq: 2 ** 53 }],
    ['text not string', { ...ok, text: 5 }], ['bad outcome', { ...env, kind: 'turn_ended', outcome: { kind: 'exploded' } }],
    ['failed without failure class', { ...env, kind: 'turn_ended', outcome: { kind: 'failed', reason: 'x' } }],
    ['bad session state', { ...env, kind: 'state_changed', state: 'sleeping' }], ['bad app_request kind', { ...env, kind: 'app_request', requestId: 'r', type: 't', requestKind: 'maybe' }],
    ['tool_call_started without callId', { ...env, kind: 'tool_call_started', tool: 'x' }],
  ]
  for (const [name, ev] of bad) test(name, () => {
    const d = decodeSessionEvent(ev); assert.equal(d.ok, false, name)
  })
})

describe('compatibility: unknown kinds and fields', () => {
  test('unknown kind with valid envelope is accepted as known:false (store/forward, skip for display)', () => {
    const d = decodeSessionEvent({ ...env, kind: 'hologram_started', depth: 3 })
    assert.ok(d.ok && !d.known && d.kind === 'hologram_started' && d.envelope.seq === 5 && d.raw.depth === 3)
  })
  test('unknown kind without valid envelope is still rejected', () => { assert.equal(decodeSessionEvent({ kind: 'hologram_started' }).ok, false) })
  test('non-string kind rejected', () => { assert.equal(decodeSessionEvent({ ...env, kind: 7 }).ok, false); assert.equal(decodeSessionEvent({ ...env }).ok, false) })
  test('known kind with extra fields keeps them, nested too', () => {
    const d = decodeSessionEvent({ ...env, kind: 'tool_call_ended', callId: 'c', newField: { a: 1 }, content: [{ type: 'text', text: 'x', extra: 1 }, { type: 'future_part', foo: 1 }] })
    assert.equal(d.ok, false, 'unknown content part type is a validation error (closed within tool output)')
    const e = decodeSessionEvent({ ...env, kind: 'tool_call_ended', callId: 'c', newField: { a: 1 }, content: [{ type: 'text', text: 'x', extra: 1 }] })
    assert.ok(e.ok && e.known); assert.deepEqual((e.event as Record<string, unknown>).newField, { a: 1 })
  })
  test('unknown failure class from a newer peer degrades to `unknown`', () => {
    const d = decodeSessionEvent({ ...env, kind: 'turn_ended', outcome: { kind: 'failed', failure: 'solar_flare', reason: 'x' } })
    assert.ok(d.ok && d.known && d.event.kind === 'turn_ended' && d.event.outcome.kind === 'failed' && d.event.outcome.failure === 'unknown')
  })
  test('envelope fields spanId/source/elided are optional and strictly typed', () => {
    assert.ok(EventEnvelopeSchema.safeParse({ ...env, spanId: 's', source: { streamId: 'x', seq: 3, index: 0 }, elided: true }).success)
    assert.equal(EventEnvelopeSchema.safeParse({ ...env, elided: false }).success, false)
  })
})

describe('session meta', () => {
  const meta = { id: 's1', agentId: 'a1', title: 'T', state: 'running', startedBy: 'chief', writes: true, cwd: '/tmp/x', engineRef: 'native-1', taskId: 'tk', queued: 2 }
  test('valid, unknown fields kept, closed enums enforced', () => {
    assert.ok(SessionMetaSchema.safeParse({ ...meta, future: 1 }).success)
    for (const bad of [{ state: 'zzz' }, { startedBy: 'bob' }, { writes: 'yes' }, { queued: -1 }, { id: '' }]) assert.equal(SessionMetaSchema.safeParse({ ...meta, ...bad }).success, false, JSON.stringify(bad))
  })
})

describe('doc_written (document write on the session timeline)', () => {
  const body = { kind: 'doc_written', path: 'journal/2026/11/2026-11-18', revision: 3, changesetId: 'cs_9', change: 'update', session: 'ui', ...env }
  test('durable event round-trips; the draft (no seq) is valid before the hub seals it', () => {
    const r = decodeSessionEvent(body); assert.ok(r.ok && r.known)
    const { seq: _s, ...draft } = body
    const d = SessionEventDraftSchema.parse(draft); assert.equal(sealEvent(d, 11).seq, 11)
  })
  test('rejects a bad change type, revision 0, empty path, missing changeset', () => {
    for (const bad of [{ change: 'rename' }, { revision: 0 }, { path: '' }, { changesetId: undefined }]) assert.equal(decodeSessionEvent({ ...body, ...bad }).ok, false, JSON.stringify(bad))
  })
  test('is a hub kind: unknown fields survive, `session` is optional', () => {
    const { session: _x, ...noSession } = body
    const r = decodeSessionEvent({ ...noSession, extra: 1 }); assert.ok(r.ok && r.known); assert.equal((r.event as Record<string, unknown>).extra, 1)
  })
})
