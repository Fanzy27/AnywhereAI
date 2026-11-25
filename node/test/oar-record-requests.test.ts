/**
 * OAR adapter over the RECORD stream: real app-request bodies (options/questions), a factual pending count, the real
 * decision on answered records, and the runtime model directory (efforts/defaultEffort). Fake runtime, no engine process.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createOarAdapter } from '../src/adapters/oar.ts'

type Rec = Record<string, unknown>
const requestRecord = (id: string, native: unknown): Rec => ({
  kind: 'request', id, direction: 'toApp', sessionId: 'oar-native', agentPath: [], seq: 1, receivedAt: Date.now(),
  body: { kind: 'native', type: 'session/request_permission', native },
})
const answeredRecord = (id: string, native: unknown): Rec => ({
  kind: 'response', requestId: id, sessionId: 'oar-native', agentPath: [], seq: 2, receivedAt: Date.now(),
  body: { kind: 'answered', native },
})

function fakeRuntime() {
  const listeners: Array<(r: Rec) => void> = []
  const opened: unknown[] = []
  const session = {
    id: 'oar-native',
    rawEvents: (cb: (r: Rec) => void) => { listeners.push(cb); for (const r of queued) cb(r); return () => undefined },
    events: () => () => undefined,
    steer: async () => ({ kind: 'accepted' }),
    steerOrQueue: async () => ({ landed: 'steered', result: { kind: 'accepted' } }),
    deliver: async () => ({ landed: 'prompted' }),
    abort: async () => ({ kind: 'accepted' }),
    dispose: async () => undefined,
    records: () => queued,
  }
  const queued: Rec[] = []
  return {
    session, opened, queued,
    emit: (r: Rec) => { for (const cb of listeners) cb(r) },
    runtime: {
      id: 'fake-oar',
      installation: async () => ({ kind: 'available', via: 'bundled' }),
      session: async (_install: unknown, options: unknown) => { opened.push(options); return session },
      listModels: async () => ({ kind: 'ok', models: [{ id: 'm1', displayName: 'Model One', effortLevels: ['low', 'high'], defaultEffort: 'low', default: true }, { id: 'm2', displayName: 'Model Two' }] }),
      sessionCapabilities: () => ({ steer: true }),
    },
  }
}

test('oar adapter: model/effort/name open options, runtime catalogue, real request options and pending count', async () => {
  const f = fakeRuntime()
  const a = createOarAdapter({ runtime: f.runtime as never })
  const cat = await a.catalog!()
  assert.equal(cat.source, 'runtime')
  assert.deepEqual(cat.models.map((m) => [m.id, m.efforts, m.defaultEffort]), [['m1', ['low', 'high'], 'low'], ['m2', undefined, undefined]])
  assert.equal(cat.model, 'm1', 'the runtime default model is reported')
  const s = await a.open({ sessionId: 'S1', cwd: '/tmp', model: 'm2', effort: 'high', title: 'Named session', engineRef: 'native-0' })
  assert.deepEqual(f.opened[0], { cwd: '/tmp', resume: 'native-0', model: 'm2', effort: 'high', name: 'Named session' })
  const evs: SessionEventDraft[] = []; s.onEvent((e) => evs.push(e))
  assert.equal(s.pendingRequests(), 0)
  // a real toApp record: the mapper gets the native body, so the approval carries the runtime's own options
  f.emit(requestRecord('req-1', { toolCall: { toolCallId: 'tc-1', title: 'Run ls' }, options: [{ optionId: 'opt-allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'opt-deny', name: 'Deny', kind: 'reject_once' }] }))
  assert.equal(s.pendingRequests(), 1)
  const req = evs.find((e) => e.kind === 'app_request')!
  assert.equal(req.kind === 'app_request' && req.requestId, 'req-1')
  assert.deepEqual((req as any).options.map((o: any) => [o.id, o.kind]), [['opt-allow', 'allow_once'], ['opt-deny', 'deny']])
  assert.equal((req as any).callId, 'tc-1')
  for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)
  // OAR 0.120's Session surface has no answer channel: honest false, request stays pending
  assert.equal(await s.pendingRequests(), 1)
  assert.equal(await s.answer('req-1', { decision: 'allow_once' }), false)
  // ... unless the session implementation exposes one (no pretending otherwise)
  ;(f.session as unknown as { answerAppRequest?: (id: string, input: unknown) => unknown }).answerAppRequest = async () => ({ ok: true })
  assert.equal(await s.answer('req-1', { decision: 'allow_once' }), true)
  // an `answered` response record: pending drops and the mapper reads the REAL decision
  f.emit(requestRecord('req-2', { toolCall: { toolCallId: 'tc-2', title: 'Write' }, options: [{ optionId: 'opt-allow', name: 'Allow', kind: 'allow_once' }] }))
  f.emit(answeredRecord('req-2', { outcome: { outcome: 'selected', optionId: 'opt-allow' } }))
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(s.pendingRequests(), 0)
  const answered = evs.filter((e) => e.kind === 'app_answered').at(-1)!
  assert.equal((answered as any).decision, 'allow_once')
  await s.close()
  await a.dispose()
})
