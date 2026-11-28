import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProtocolError } from '@anywhereai/protocol'
import { LeaseStore } from '../src/leases.ts'
import { SessionQueue } from '../src/queue.ts'
import type { AdapterSession } from '../src/adapters/index.ts'

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-lq-')))

test('leases: acquire, hold, release, persist, expire', async () => {
  const dir = tmp()
  const f = join(dir, 'leases.json')
  const store = new LeaseStore('dev-1', f)
  const l = store.acquire('/workspace/a', 's1')
  assert.equal(l.sessionId, 's1'); assert.equal(l.cwd, '/workspace/a')
  assert.ok(typeof l.leaseId === 'string')
  // same session may re-acquire (idempotent)
  const l2 = store.acquire('/workspace/a', 's1')
  assert.equal(l2.leaseId, l.leaseId)
  // different session is rejected
  const shared = store.acquire('/workspace/a', 's2');assert.notEqual(shared.leaseId,l.leaseId);assert.equal(store.all().length,2)
  // persist
  const store2 = new LeaseStore('dev-1', f)
  assert.ok(store2.get('/workspace/a') !== undefined)
  assert.equal(store2.get('/workspace/a')!.sessionId, 's1')
  // release
  assert.equal(store.release({ sessionId: 's1', reason: 'manual' }), true)
  assert.equal(store.get('/workspace/a','s1'), undefined);assert.equal(store.get('/workspace/a','s2')?.sessionId,'s2')
  assert.equal(store.release({ sessionId: 's1', reason: 'manual' }), false)
  // expiry
  const ls = new LeaseStore('dev-1')
  ls.acquire('/workspace/b', 'sx', 1) // 1 ms TTL
  assert.ok(ls.get('/workspace/b') !== undefined, 'immediately present')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(ls.acquire('/workspace/b', 'sy').sessionId, 'sy', 'different session can acquire after expiry')
})

test('leases: releaseBySession clears all by session', () => {
  const store = new LeaseStore('dev-1')
  store.acquire('/a', 's1'); store.acquire('/b', 's1'); store.acquire('/c', 's2')
  assert.equal(store.releaseBySession('s1'), 2)
  assert.equal(store.get('/a'), undefined); assert.equal(store.get('/b'), undefined)
  assert.ok(store.get('/c') !== undefined)
})

function makeSession(options: { state?: 'idle' | 'running'; canSteer?: boolean } = {}): AdapterSession & { prompts: string[]; steers: string[] } {
  const prompts: string[] = [], steers: string[] = []
  let sessionState: 'idle' | 'running' | 'closed' = options.state ?? 'idle'
  const s: AdapterSession & { prompts: string[]; steers: string[] } = {
    sessionId: 'test-s', prompts, steers,
    engineRef: () => 'e1', whenEngineRef: () => Promise.resolve('e1'),
    state: () => sessionState, canSteer: () => options.canSteer ?? false,
    activeTasks: () => 0, pendingRequests: () => 0,
    onEvent: () => () => {},
    prompt: async (_id, text) => { prompts.push(text); sessionState = 'idle' },
    steer: options.canSteer
      ? async (_id, text) => { steers.push(text); return true }
      : undefined,
    cancel: async () => {},
    answer: async () => false,
    close: async () => {},
  }
  return s
}

test('queue: deliver now when idle -> prompt; dedup; cap 20', async () => {
  const q = new SessionQueue()
  const s = makeSession()
  const r = await q.deliver({ text: 'hello', when: 'now', inputId: '11111111-1111-4111-8111-111111111111' }, s)
  assert.equal(r.landed, 'prompt')
  assert.deepEqual(s.prompts, ['hello'])
  // duplicate inputId on an idle session delivers again (dedup is for queued items only)
  const r2 = await q.deliver({ text: 'dup', when: 'now', inputId: '11111111-1111-4111-8111-111111111111' }, makeSession())
  assert.equal(r2.landed, 'prompt')
  // dedup applies when items are queued (running session)
  const qd = new SessionQueue()
  await qd.deliver({ text: 'q', when: 'now', inputId: '11111111-1111-4111-8111-111111111111' }, makeSession({ state: 'running' }))
  assert.equal(qd.size(), 1)
  await qd.deliver({ text: 'dup', when: 'now', inputId: '11111111-1111-4111-8111-111111111111' }, makeSession({ state: 'running' }))
  assert.equal(qd.size(), 1, 'duplicate inputId deduped while queued')
  // fill to cap
  const q2 = new SessionQueue()
  const busy = makeSession({ state: 'running' })
  for (let i = 0; i < 20; i++) await q2.deliver({ text: `m${i}`, when: 'now', inputId: `22222222-2222-4222-8222-${String(i).padStart(12,'0')}` }, busy)
  const full = await q2.deliver({ text: 'x', when: 'now', inputId: '33333333-3333-4333-8333-000000000001' }, busy)
  assert.equal(full.landed, 'rejected')
  assert.equal(full.code, 'queue_full')
})

test('queue: steer when running+capable; queue when running without steer', async () => {
  const q = new SessionQueue()
  const s = makeSession({ state: 'running', canSteer: true })
  const r = await q.deliver({ text: 'steer me', when: 'now', inputId: '44444444-4444-4444-8444-000000000001' }, s)
  assert.equal(r.landed, 'steer'); assert.deepEqual(s.steers, ['steer me'])
  const q2 = new SessionQueue()
  const r2 = await q2.deliver({ text: 'q', when: 'now', inputId: '44444444-4444-4444-8444-000000000002' }, makeSession({ state: 'running', canSteer: false }))
  assert.equal(r2.landed, 'queue')
})

test('queue: flush drains all items to idle session', async () => {
  const q = new SessionQueue()
  const busy = makeSession({ state: 'running' })
  for (const id of ['a1','a2','a3']) await q.deliver({ text: id, when: 'now', inputId: `55555555-5555-4555-8555-00000000000${id[1]}` }, busy)
  assert.equal(q.size(), 3)
  const idle = makeSession()
  const n = await q.flush(idle)
  assert.equal(n, 3, 'mock prompt immediately returns session to idle so all 3 drain')
})

test('delivery origin reaches the adapter prompt (a Chief-sent message keeps who sent it)', async () => {
  const q = new SessionQueue()
  const s = makeSession()
  const seen: Array<{ text: string; origin?: { kind: string; source?: string } }> = []
  const prompt = s.prompt
  s.prompt = async (id, text, origin) => { seen.push({ text, ...(origin ? { origin } : {}) }); return prompt(id, text, origin) }
  await q.deliver({ text: '请测试一下', when: 'now', inputId: '22222222-2222-4222-8222-222222222222', origin: { kind: 'automation', source: 'chief' } }, s)
  assert.deepEqual(seen, [{ text: '请测试一下', origin: { kind: 'automation', source: 'chief' } }])
  // A human message keeps its own provenance too (the UI labels it "you").
  await q.deliver({ text: '我自己说的', when: 'now', inputId: '33333333-3333-4333-8333-333333333333', origin: { kind: 'user' } }, makeSession())
})

test('queue: get and update modify queued text and increment revision; missing id returns false', async () => {
  const q = new SessionQueue()
  const busy = makeSession({ state: 'running' })
  const id = '66666666-6666-4666-8666-000000000001'
  await q.deliver({ text: 'initial text', when: 'after_turn', inputId: id }, busy)
  const revBefore = q.rev()
  assert.equal(q.get(id)?.text, 'initial text')
  assert.equal(q.update(id, 'edited text'), true)
  assert.equal(q.get(id)?.text, 'edited text')
  assert.equal(q.rev(), revBefore + 1)
  assert.equal(q.update('77777777-7777-4777-8777-000000000001', 'nope'), false)
  assert.equal(q.get('77777777-7777-4777-8777-000000000001'), undefined)
})
