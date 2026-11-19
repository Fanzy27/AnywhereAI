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
  assert.throws(() => store.acquire('/workspace/a', 's2'), (e: unknown) => e instanceof ProtocolError && e.code === 'E_WRITE_LEASE_TAKEN')
  // persist
  const store2 = new LeaseStore('dev-1', f)
  assert.ok(store2.get('/workspace/a') !== undefined)
  assert.equal(store2.get('/workspace/a')!.sessionId, 's1')
  // release
  assert.equal(store.release({ sessionId: 's1', reason: 'manual' }), true)
  assert.equal(store.get('/workspace/a'), undefined)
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
