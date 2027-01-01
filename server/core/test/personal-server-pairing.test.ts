import test from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, stopShared } from './helpers.ts'

test.after(async () => {
  await stopShared()
})

test('Core runtime publicUrl hot-update toggles pairing serverUrl without restarting Core/PG and preserves loopback & token isolation', async (t) => {
  const env = await makeEnv()
  t.after(() => env.close())

  // 1. Default local loopback mode: POST /api/v1/pairing omits loopback serverUrl
  const p0 = await env.http('POST', '/api/v1/pairing', { body: { role: 'client', scope: 'full' } })
  assert.equal(p0.status, 200)
  assert.ok(typeof p0.body.pairingCode === 'string' && p0.body.pairingCode.length >= 4)
  assert.equal(p0.body.serverUrl, undefined)
  assert.equal(env.core.getPublicUrl(), null)

  // 2. Reject loopback / unspecified / non-canonical / mapped IPv6 / metadata / malformed URLs on setPublicUrl without mutating state
  for (const bad of [
    'http://127.0.0.1:47921',
    'http://localhost:47921',
    'http://localhost.:47921',
    'http://[::1]:47921',
    'http://[::]:47921',
    'http://[0:0:0:0:0:0:0:1]:47921',
    'http://[::ffff:127.0.0.1]:47921',
    'http://[0:0:0:0:0:ffff:127.0.0.1]:47921',
    'http://0.0.0.0:47921',
    'http://0.1.2.3:47921',
    'http://0177.0.0.1:47921',
    'http://0x7f.0.0.1:47921',
    'http://169.254.169.254',
    'https://user:pass@mac.tail8a3b2.ts.net',
    'https://mac.tail8a3b2.ts.net/extra-path',
    'https://evil.com\\foo',
    'javascript:alert(1)',
  ]) {
    assert.throws(() => env.core.setPublicUrl(bad), /E_INVALID_PUBLIC_URL/, `should reject ${bad}`)
  }
  assert.equal(env.core.getPublicUrl(), null)

  // 3. Hot-update to Tailscale private HTTPS URL (no Core/PG restart)
  const applied = env.core.setPublicUrl('https://macbook.tail8a3b2.ts.net/')
  assert.equal(applied, 'https://macbook.tail8a3b2.ts.net')
  assert.equal(env.core.getPublicUrl(), 'https://macbook.tail8a3b2.ts.net')

  const p1 = await env.http('POST', '/api/v1/pairing', { body: { role: 'client', scope: 'write', ttlSeconds: 600 } })
  assert.equal(p1.status, 200)
  assert.equal(p1.body.serverUrl, 'https://macbook.tail8a3b2.ts.net')

  // 4. Mobile joins using minted one-time code -> receives scoped client token ONLY (cannot call admin routes)
  const joined = await env.http('POST', '/api/v1/join', {
    token: null,
    body: { code: p1.body.pairingCode, deviceName: 'iPhone 16 Pro', platform: 'ios', appVersion: '0.2.0' },
  })
  assert.equal(joined.status, 200)
  assert.equal(joined.body.role, 'client')
  assert.equal(joined.body.scope, 'write')
  assert.ok(typeof joined.body.deviceToken === 'string' && joined.body.deviceToken.length >= 16)

  // Verify admin endpoint rejects mobile client token (admin isolation)
  const adminAttempt = await env.http('POST', '/api/v1/admin/rate-limit/unlock', {
    token: joined.body.deviceToken,
    body: { all: true },
  })
  assert.equal(adminAttempt.status, 403)
  assert.equal(adminAttempt.body.error?.code, 'E_FORBIDDEN')

  // Verify one-time code cannot be replayed
  const replay = await env.http('POST', '/api/v1/join', {
    token: null,
    body: { code: p1.body.pairingCode, deviceName: 'Evil Phone', platform: 'ios' },
  })
  assert.equal(replay.status, 401)

  // 5. Hot-switch to LAN URL works, and clearing reverts to loopback-masked pairing response
  assert.equal(env.core.setPublicUrl('http://192.168.31.108:47929'), 'http://192.168.31.108:47929')
  const p2 = await env.http('POST', '/api/v1/pairing', { body: { role: 'client', scope: 'read' } })
  assert.equal(p2.status, 200)
  assert.equal(p2.body.serverUrl, 'http://192.168.31.108:47929')

  assert.equal(env.core.setPublicUrl(null), null)
  const p3 = await env.http('POST', '/api/v1/pairing', { body: { role: 'client', scope: 'full' } })
  assert.equal(p3.status, 200)
  assert.equal(p3.body.serverUrl, undefined)
})
