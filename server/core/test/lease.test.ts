import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, sleep, type Env } from './helpers.ts'

let env: Env, dev: TestDevice, devId: string
const calls: string[] = []
before(async () => {
  env = await makeEnv({ AA_RPC_TIMEOUT_MS: '300' })
  const p = await env.pairDevice('ls'); devId = p.deviceId; dev = new TestDevice(env, p.token, 'ls'); await dev.connect()
  dev.handlers.set('node.session.open', (p) => { calls.push('open'); return { session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? 'x', state: 'idle', startedBy: 'you', writes: p.writes, cwd: p.cwd } } })
  dev.handlers.set('node.lease.release', (p) => { calls.push('release:' + p.reason); return { released: true } })
  dev.handlers.set('node.session.stop', () => ({ stopped: true, droppedInputs: 0 }))
  dev.handlers.set('node.session.archive', () => ({ archived: true }))
})
after(async () => { dev.close(); await env.close() })
const open = (body: Record<string, unknown>) => env.http('POST', '/api/v1/sessions', { body: { deviceId: devId, agentId: 'agent-1', mode: 'new', ...body } })
const leaseRows = async (cwd: string) => (await env.db.query(`SELECT session_id, release_reason FROM leases WHERE device_id=$1 AND cwd=$2 AND released_at IS NULL`, [devId, cwd])).rows

test('device accepts: lease acquired BEFORE the session is opened, mirror row + writes=true', async () => {
  calls.length = 0
  dev.handlers.set('node.lease.acquire', (p) => { calls.push('acquire'); return { lease: { leaseId: 'l1', deviceId: devId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: 1 } } })
  const r = await open({ cwd: '/w/a', writes: true })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  assert.deepEqual(calls, ['acquire', 'open'])
  assert.equal(r.body.session.writes, true)
  assert.equal((await leaseRows('/w/a'))[0]?.session_id, r.body.session.id)
})

test('device refuses: E_WRITE_LEASE_TAKEN with holder info, no session created, no session.open call', async () => {
  calls.length = 0
  dev.handlers.set('node.lease.acquire', () => { calls.push('acquire'); throw Object.assign(new Error('taken'), { code: 'E_WRITE_LEASE_TAKEN', details: { holder: { sessionId: 'other-s', title: 'Other work', leaseId: 'lx' } } }) })
  const before = (await env.db.query(`SELECT count(*)::int AS n FROM sessions`)).rows[0]!.n
  const r = await open({ cwd: '/w/b', writes: true })
  assert.equal(r.status, 409); assert.equal(r.body.error.code, 'E_WRITE_LEASE_TAKEN')
  assert.deepEqual(r.body.error.details.holder, { sessionId: 'other-s', title: 'Other work', leaseId: 'lx' })
  assert.deepEqual(calls, ['acquire'])
  assert.equal((await env.db.query(`SELECT count(*)::int AS n FROM sessions`)).rows[0]!.n, before)
  assert.equal((await leaseRows('/w/b')).length, 0)
})

test('device refuses without holder details: still E_WRITE_LEASE_TAKEN', async () => {
  dev.handlers.set('node.lease.acquire', () => { throw Object.assign(new Error('taken'), { code: 'E_WRITE_LEASE_TAKEN' }) })
  const r = await open({ cwd: '/w/b2', writes: true })
  assert.equal(r.status, 409); assert.equal(r.body.error.code, 'E_WRITE_LEASE_TAKEN'); assert.equal(r.body.error.details, undefined)
})

test('device grants: concurrent writers keep independent hub rows', async () => {
  dev.handlers.set('node.lease.acquire', (p) => ({ lease: { leaseId: 'l2', deviceId: devId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: 1 } }))
  const first = await open({ cwd: '/w/c', writes: true }); assert.equal(first.status, 201)
  const second = await open({ cwd: '/w/c', writes: true })
  assert.equal(second.status, 201, 'device granted it, so the stale mirror is reconciled')
  const rows = await leaseRows('/w/c')
  assert.equal(rows.length, 2); assert.deepEqual(new Set(rows.map(r=>r.session_id)),new Set([first.body.session.id,second.body.session.id]))
  const old = (await env.db.query(`SELECT release_reason FROM leases WHERE session_id=$1`, [first.body.session.id])).rows[0]
  assert.equal(old!.release_reason, null)
})

test('device offline: E_DEVICE_OFFLINE, nothing created', async () => {
  const p = await env.pairDevice('off')
  const r = await env.http('POST', '/api/v1/sessions', { body: { deviceId: p.deviceId, agentId: 'agent-1', mode: 'new', cwd: '/w/d', writes: true } })
  assert.equal(r.status, 503); assert.equal(r.body.error.code, 'E_DEVICE_OFFLINE')
  assert.equal((await env.db.query(`SELECT count(*)::int AS n FROM leases WHERE cwd='/w/d'`)).rows[0]!.n, 0)
})

test('acquire times out: E_OUTCOME_UNKNOWN, no session, best-effort release attempted', async () => {
  calls.length = 0
  dev.handlers.set('node.lease.acquire', () => { calls.push('acquire'); return 'NO_REPLY' })
  const r = await open({ cwd: '/w/e', writes: true })
  assert.equal(r.body.error.code, 'E_OUTCOME_UNKNOWN'); assert.equal(r.status, 502)
  await sleep(50)
  assert.deepEqual(calls, ['acquire', 'release:manual'])
  assert.equal((await leaseRows('/w/e')).length, 0)
})

test('session.open fails after the lease was granted: lease is released on the device', async () => {
  calls.length = 0
  dev.handlers.set('node.lease.acquire', (p) => ({ lease: { leaseId: 'l3', deviceId: devId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: 1 } }))
  const orig = dev.handlers.get('node.session.open')!
  dev.handlers.set('node.session.open', () => { throw Object.assign(new Error('no'), { code: 'E_AGENT_UNAVAILABLE' }) })
  const r = await open({ cwd: '/w/f', writes: true })
  assert.ok(r.status >= 400)
  assert.deepEqual(calls, ['release:manual'])
  dev.handlers.set('node.session.open', orig)
})

test('read-only sessions do not touch leases; omitted cwd uses advertised workspace and permission', async () => {
  calls.length = 0
  dev.handlers.set('node.lease.acquire', p => { calls.push('acquire'); return { lease: { leaseId:'default-l',deviceId:devId,cwd:p.cwd,sessionId:p.sessionId,acquiredAt:1 } } })
  const r = await open({ cwd: '/w/g', writes: false })
  assert.equal(r.status, 201); assert.deepEqual(calls, ['open'])
  calls.length = 0
  const defaults = await open({})
  assert.equal(defaults.status, 201, JSON.stringify(defaults.body))
  assert.equal(defaults.body.session.cwd, '/tmp/w')
  assert.equal(defaults.body.session.permissionMode, 'write')
  assert.equal(defaults.body.session.writes, true)
  assert.deepEqual(calls,['acquire','open'])
})

test('stop and archive release the device lease, then the hub mirror', async () => {
  dev.handlers.set('node.lease.acquire', (p) => ({ lease: { leaseId: 'l4', deviceId: devId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: 1 } }))
  const a = (await open({ cwd: '/w/h', writes: true })).body.session.id
  calls.length = 0
  assert.equal((await env.http('POST', `/api/v1/sessions/${a}/stop`, { body: {} })).status, 200)
  assert.deepEqual(calls, ['release:session_ended'])
  assert.equal((await leaseRows('/w/h')).length, 0)
  assert.equal((await env.store.getMeta(a))?.writes, false)

  const b = (await open({ cwd: '/w/i', writes: true })).body.session.id
  calls.length = 0
  assert.equal((await env.http('POST', `/api/v1/sessions/${b}/archive`, { body: {} })).status, 200)
  assert.deepEqual(calls, ['release:archived'])
  assert.equal((await leaseRows('/w/i')).length, 0)
})
