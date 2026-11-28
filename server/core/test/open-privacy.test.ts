import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, stopShared, TestDevice, type Env } from './helpers.ts'

let env: Env
let dev: TestDevice
let devId: string
let clientToken: string

before(async () => {
  env = await makeEnv()
  const dp = await env.pairDevice('priv-dev')
  devId = dp.deviceId
  dev = new TestDevice(env, dp.token, 'priv-dev')
  await dev.connect()
  dev.handlers.set('node.lease.acquire', () => ({ leaseId: 'ls_1' }))
  dev.handlers.set('node.lease.release', () => ({}))
  dev.handlers.set('node.session.open', (p) => ({
    session: {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? 'Privacy Session',
      state: 'idle',
      startedBy: p.startedBy ?? 'you',
      writes: p.writes,
      cwd: p.cwd,
    },
  }))
  clientToken = (await env.pairDevice('priv-cli', 'client', 'write')).token
})

after(async () => {
  dev.close()
  await env.close()
  await stopShared()
})

test('POST /api/v1/sessions persists privacy: private and sensitive on session meta', async () => {
  for (const privacy of ['private', 'sensitive'] as const) {
    const res = await env.http('POST', '/api/v1/sessions', {
      token: clientToken,
      body: {
        deviceId: devId,
        agentId: 'agent-1',
        mode: 'new',
        writes: false,
        title: `My ${privacy} chat`,
        privacy,
      },
    })
    assert.equal(res.status, 201)
    assert.equal(res.body.session.privacy, privacy)

    const sid = res.body.session.id as string
    const fetched = await env.http('GET', `/api/v1/sessions/${sid}`, { token: clientToken })
    assert.equal(fetched.status, 200)
    assert.equal(fetched.body.session.privacy, privacy)

    const row = (await env.db.query<{ privacy: string }>('SELECT privacy FROM sessions WHERE id = $1', [sid])).rows[0]
    assert.equal(row?.privacy, privacy)
  }
})
