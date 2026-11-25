/**
 * Device runtime restart recovery (2026-11-23): a device that reconnects with a NEW `meta.bootId` cannot still be running
 * the turn its old host process was executing; the hub finalizes it as `aborted` so the UI stops instead of spinning
 * forever. A reconnect with the SAME bootId (network blip) leaves a running turn alone.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, nodeHello, sleep, type Env } from './helpers.ts'

let env: Env, token: string, deviceId: string

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('boot')
  token = p.token
  deviceId = p.deviceId
})
after(async () => { await env.close() })

const hello = (rev: number, bootId: string) => ({
  protocolVersions: ['1.0'], deviceToken: token, client: { kind: 'node', version: '0' },
  node: { ...nodeHello('boot-dev', rev), meta: { bootId } },
})

/** A session that is mid-turn on the hub (running), with one pending app request. */
async function runningSession(id: string): Promise<void> {
  await env.store.upsertSession(deviceId, { id, agentId: 'agent-1', title: 't-' + id, state: 'idle', startedBy: 'device', writes: false })
  const ev = (kind: string, extra: Record<string, unknown> = {}) => ({ sessionId: id, agentPath: [], receivedAt: Date.now(), kind, ...extra })
  await env.store.append(deviceId, id, [ev('turn_started'), ev('app_request', { requestId: 'rq-' + id, type: 'approval', requestKind: 'approval' })] as never)
  const row = (await env.http('GET', '/api/v1/sessions/' + id)).body.session
  assert.equal(row.state, 'waiting_user', 'the fixture starts waiting for the user')
}

const latestKinds = async (id: string): Promise<string[]> => {
  const r = await env.http('GET', `/api/v1/sessions/${id}/snapshot?limit=20`)
  return (r.body.events as { kind: string }[]).map((e) => e.kind)
}

test('a new device boot finalizes an in-flight turn: aborted turn_ended + cancelled request, session idle', async () => {
  const id = 'boot-s1'
  await runningSession(id)
  const a = new TestDevice(env, token, 'boot-a')
  await a.connect({ hello: false })
  await a.rpc('core.hello', hello(1, 'boot-A'))
  a.close()
  await sleep(150)
  const b = new TestDevice(env, token, 'boot-b')
  await b.connect({ hello: false })
  await b.rpc('core.hello', hello(2, 'boot-B'))
  const row = (await env.http('GET', '/api/v1/sessions/' + id)).body.session
  assert.equal(row.state, 'idle', 'the interrupted turn no longer holds the session running')
  const kinds = await latestKinds(id)
  assert.ok(kinds.includes('turn_ended'), 'a terminal turn event was appended: ' + kinds.join(','))
  assert.ok(kinds.includes('app_request_cancelled'), 'the pending request of the dead runtime was cancelled')
  assert.equal(row.pendingCount, 0)
  b.close()
})

test('a reconnect with the SAME bootId (network blip) does not touch a running turn', async () => {
  const p = await env.pairDevice('boot2')
  const other = { token: p.token, deviceId: p.deviceId }
  const helloFor = (rev: number, bootId: string) => ({ ...hello(rev, bootId), deviceToken: other.token })
  // First connection establishes this device's runtime boot id (no sessions yet, nothing to finalize).
  const a0 = new TestDevice(env, other.token, 'boot-c')
  await a0.connect({ hello: false })
  await a0.rpc('core.hello', helloFor(1, 'boot-C'))
  a0.close()
  await sleep(100)
  const id = 'boot-s2'
  await env.store.upsertSession(other.deviceId, { id, agentId: 'agent-1', title: 't-' + id, state: 'idle', startedBy: 'device', writes: false })
  const ev = (kind: string, extra: Record<string, unknown> = {}) => ({ sessionId: id, agentPath: [], receivedAt: Date.now(), kind, ...extra })
  await env.store.append(other.deviceId, id, [ev('turn_started'), ev('app_request', { requestId: 'rq-' + id, type: 'approval', requestKind: 'approval' })] as never)
  const a = new TestDevice(env, other.token, 'boot-c')
  await a.connect({ hello: false })
  await a.rpc('core.hello', helloFor(2, 'boot-C'))
  a.close()
  await sleep(150)
  const b = new TestDevice(env, other.token, 'boot-d')
  await b.connect({ hello: false })
  await b.rpc('core.hello', helloFor(3, 'boot-C'))
  const row = (await env.http('GET', '/api/v1/sessions/' + id)).body.session
  assert.equal(row.state, 'waiting_user', 'same runtime process: the turn survives a reconnect')
  const kinds = await latestKinds(id)
  assert.ok(!kinds.includes('turn_ended'))
  b.close()
})
