import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, deviceInfo, ADMIN, waitFor, type Env } from './helpers.ts'
import { sha256hex } from '../src/util/ids.ts'

let env: Env
before(async () => { env = await makeEnv() })
after(async () => { await env.close() })

const pairBody = (code: string) => ({ protocolVersions: ['1.0'], pairingCode: code, device: deviceInfo('p'), client: { kind: 'node', version: '1' } })

test('pairing happy path: admin creates code, device exchanges it for a token; only hashes are stored', async () => {
  const c = await env.http('POST', '/api/v1/pairing', { body: { label: 'laptop' } })
  assert.equal(c.status, 200)
  const code = c.body.pairingCode as string
  assert.match(code, /^[0-9A-Z]{5}-[0-9A-Z]{5}$/)
  const p = await env.http('POST', '/api/v1/pair', { token: null, body: pairBody(code) })
  assert.equal(p.status, 200)
  assert.ok(p.body.deviceToken.startsWith('aat_'))
  const rows = (await env.db.query<{ hash: string }>(`SELECT hash FROM device_tokens WHERE id=$1`, [p.body.tokenId])).rows
  assert.equal(rows[0]?.hash, sha256hex(p.body.deviceToken))
  const all = JSON.stringify((await env.db.query(`SELECT * FROM device_tokens`)).rows) + JSON.stringify((await env.db.query(`SELECT * FROM pairing_codes`)).rows)
  assert.ok(!all.includes(p.body.deviceToken), 'raw token must not be stored')
  assert.ok(!all.includes(code.replace('-', '')), 'raw code must not be stored')
})

test('pairing code is single-use (also under a concurrent race)', async () => {
  const c = await env.http('POST', '/api/v1/pairing', { body: {} })
  const code = c.body.pairingCode as string
  const rs = await Promise.all(Array.from({ length: 6 }, () => env.http('POST', '/api/v1/pair', { token: null, body: pairBody(code) })))
  assert.equal(rs.filter((r) => r.status === 200).length, 1)
  assert.ok(rs.filter((r) => r.status !== 200).every((r) => r.body.error.code === 'E_PAIRING_INVALID'))
  const again = await env.http('POST', '/api/v1/pair', { token: null, body: pairBody(code) })
  assert.equal(again.body.error.code, 'E_PAIRING_INVALID')
})

test('expired code is rejected', async () => {
  const c = await env.auth.createPairingCode({ kind: 'admin' }, { ttlSeconds: 30 })
  await env.db.query(`UPDATE pairing_codes SET expires_at = $1 WHERE prefix = $2`, [Date.now() - 1000, c.pairingCode.slice(0, 4)])
  const r = await env.http('POST', '/api/v1/pair', { token: null, body: pairBody(c.pairingCode) })
  assert.equal(r.status, 401); assert.equal(r.body.error.code, 'E_PAIRING_INVALID')
})

test('brute force on pairing is locked out (E_RATE_LIMITED) even for the right code afterwards', async () => {
  const e2 = await makeEnv()
  try {
    const good = await e2.auth.createPairingCode({ kind: 'admin' }, {})
    let limited = 0
    for (let i = 0; i < 12; i++) {
      const r = await e2.http('POST', '/api/v1/pair', { token: null, body: pairBody('AAAAA-BBBB' + String(i % 10)) })
      if (r.status === 429) limited++
    }
    assert.ok(limited >= 3, 'expected lock-out, got ' + limited)
    const r = await e2.http('POST', '/api/v1/pair', { token: null, body: pairBody(good.pairingCode) })
    assert.equal(r.status, 429); assert.equal(r.body.error.code, 'E_RATE_LIMITED')
  } finally { await e2.close() }
})

test('token auth: missing/garbage/wrong role, constant behaviour, device token cannot use client API', async () => {
  assert.equal((await env.http('GET', '/api/v1/devices', { token: null })).status, 401)
  assert.equal((await env.http('GET', '/api/v1/devices', { token: 'nope' })).status, 401)
  const d = await env.pairDevice('dd', 'device')
  const r = await env.http('GET', '/api/v1/devices', { token: d.token })
  assert.equal(r.status, 403); assert.equal(r.body.error.code, 'E_FORBIDDEN')
  const c = await env.pairDevice('cc', 'client')
  assert.equal((await env.http('GET', '/api/v1/devices', { token: c.token })).status, 200)
})

test('revoke kills the live socket with node.auth.revoked and blocks reconnects', async () => {
  const d = await env.pairDevice('rv')
  const dev = new TestDevice(env, d.token, 'rv')
  await dev.connect()
  assert.ok(env.hub.isOnline(d.deviceId))
  const r = await env.http('POST', `/api/v1/devices/${d.deviceId}/revoke`, { body: {} })
  assert.equal(r.status, 200)
  const closed = await dev.closed.promise
  assert.equal(closed.code, 4401)
  assert.ok(dev.notifications.some((n) => n.method === 'node.auth.revoked' && n.params.reason === 'revoked'))
  await waitFor(() => !env.hub.isOnline(d.deviceId))
  const again = new TestDevice(env, d.token, 'rv')
  await assert.rejects(again.connect())
  const refused = new TestDevice(env, d.token, 'rv')
  await refused.connect({ hello: false })
  await assert.rejects(refused.hello(), (e: { code?: string }) => e.code === 'E_TOKEN_REVOKED')
  refused.close()
  const audit = (await env.db.query(`SELECT action FROM audit_log WHERE action='device.revoke' AND target_id=$1`, [d.deviceId])).rows
  assert.equal(audit.length, 1)
})

test('no secrets in logs: tokens, pairing codes and the admin token never appear', async () => {
  const d = await env.pairDevice('lg')
  const dev = new TestDevice(env, d.token, 'lg'); await dev.connect()
  await env.http('GET', '/api/v1/devices', { token: 'garbage-token-value-xyz' })
  const code = (await env.http('POST', '/api/v1/pairing', { body: {} })).body.pairingCode as string
  await env.http('POST', '/api/v1/pair', { token: null, body: pairBody(code) })
  dev.close()
  const all = env.logs.join('')
  for (const secret of [d.token, ADMIN, code, code.replace('-', ''), 'garbage-token-value-xyz']) assert.ok(!all.includes(secret), 'leaked: ' + secret.slice(0, 6))
})

test('GET /api/v1/devices excludes internal & agent-only synthetic rows while keeping real devices and clients', async () => {
  const realDev = await env.pairDevice('real-mac', 'device')
  const mobileClient = await env.http('POST', '/api/v1/pairing', { body: { role: 'client', scope: 'full' } })
  const joinedMobile = await env.http('POST', '/api/v1/join', { token: null, body: { code: mobileClient.body.pairingCode, deviceName: 'My Phone', platform: 'ios' } })
  assert.equal(joinedMobile.status, 200)

  // Synthetic agent-scope-only row (e.g. Chief / monitor bot token paired separately)
  const agentCode = await env.http('POST', '/api/v1/pairing', { body: { role: 'client', agent: true } })
  assert.equal(agentCode.status, 200)
  const agentPair = await env.http('POST', '/api/v1/pair', { token: null, body: pairBody(agentCode.body.pairingCode) })
  assert.equal(agentPair.status, 200)

  // Explicit internal device row (e.g. Monitor Bot Internal)
  await env.db.query(`INSERT INTO devices(id, name, platform, info, created_at) VALUES ('dev_test_internal', 'Monitor Bot Internal', 'linux', '{"internal":true}', $1) ON CONFLICT DO NOTHING`, [Date.now()])

  const listed = await env.http('GET', '/api/v1/devices')
  assert.equal(listed.status, 200)
  const ids = new Set<string>(listed.body.devices.map((d: { id: string }) => d.id))
  assert.ok(ids.has(realDev.deviceId), 'real device must be listed')
  assert.ok(ids.has(joinedMobile.body.deviceId), 'mobile client must be listed')
  assert.ok(!ids.has(agentPair.body.deviceId), 'agent-scope-only synthetic device must be excluded')
  assert.ok(!ids.has('dev_test_internal'), 'internal device must be excluded')

  const devEntry = listed.body.devices.find((d: { id: string }) => d.id === realDev.deviceId)
  const mobEntry = listed.body.devices.find((d: { id: string }) => d.id === joinedMobile.body.deviceId)
  assert.equal(devEntry.role, 'device')
  assert.equal(mobEntry.role, 'client')
  assert.equal(mobEntry.clientKind, 'mobile')

  const withInternal = await env.http('GET', '/api/v1/devices?includeInternal=1')
  assert.ok(withInternal.body.devices.some((d: { id: string }) => d.id === 'dev_test_internal'))
})
