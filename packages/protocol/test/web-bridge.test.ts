import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { fromAgentEvent, toAgentEvents, createAgentEventProjector, toolKindOf, failureI18nKey } from '../src/web-bridge.ts'
import { SessionEventDraftSchema, sealEvent } from '../src/events.ts'
import { AgentEventSchema, type AgentEvent } from '../src/agent-event.ts'

const A = (e: object): AgentEvent => AgentEventSchema.parse({ at: 1000, ...e })
const SID = 'sess-w'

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
    assert.deepEqual(['Read', 'Edit', 'Bash', 'Grep', 'WebFetch', 'Mystery'].map(toolKindOf), ['read', 'edit', 'run', 'search', 'web', 'other'])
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
