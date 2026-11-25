// A restarted/rebuilt device must not keep serving the previous process's `node.hello` (2026-11-22 bugfix round).
// Node revisions restart at 1 per process; only `core.node.update` is ordered by revision, the first hello is authoritative.
import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, type Env } from './helpers.ts'

let env: Env, dev: TestDevice, devId: string, token: string
before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('hello-rev'); devId = p.deviceId; token = p.token
  dev = new TestDevice(env, token, 'hello-rev')
  dev.agents = [{ id: 'a-old', kind: 'cli', state: 'ready', engine: { runtime: 'claude' }, capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } }]
  dev.tools = [{ name: 'old.tool', tier: 'read', scope: 'device', schema: {} }]
  await dev.connect({ revision: 9 })
})
after(async () => { dev.close(); await env.close() })

test('hello of a new connection replaces a higher revision from the previous process', async () => {
  const before = (await env.http('GET', '/api/v1/devices')).body.devices.find((d: { id: string }) => d.id === devId)
  assert.deepEqual(before.tools.map((t: { name: string }) => t.name), ['old.tool'])

  dev.close()
  const again = new TestDevice(env, token, 'hello-rev')
  again.agents = [{ id: 'a-new', kind: 'cli', state: 'ready', engine: { runtime: 'claude' }, capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } }]
  again.tools = [{ name: 'fs.read', tier: 'read', scope: 'workspace', schema: {}, description: 'read a file' }]
  await again.connect({ revision: 1 })
  try {
    const after = (await env.http('GET', '/api/v1/devices')).body.devices.find((d: { id: string }) => d.id === devId)
    assert.deepEqual(after.tools.map((t: { name: string }) => t.name), ['fs.read'], 'stale hello kept: ' + JSON.stringify(after.tools))
    assert.deepEqual(after.agents.map((a: { id: string }) => a.id), ['a-new'])
  } finally { again.close() }
})
