/**
 * 个人版连接码（2026-11-23）: `POST /api/v1/join` exchanges one short code (role device/client) for a token
 * without exposing client/admin tokens; the code is single-use, and the issued token authenticates normally.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, ADMIN, type Env } from './helpers.ts'

let env: Env
before(async () => { env = await makeEnv() })
after(async () => { await env.close() })

async function code(role: 'device' | 'client') {
  const r = await env.http('POST', '/api/v1/pairing', { body: { role, scope: 'write', ttlSeconds: 600, label: 'setup card' } })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.pairingCode as string
}

test('a connection code joins a device without any client/admin token', async () => {
  const c = await code('device')
  const joined = await env.http('POST', '/api/v1/join', { token: null, body: { code: c, deviceName: 'My MacBook', platform: 'macos', appVersion: '1.0' } })
  assert.equal(joined.status, 200, JSON.stringify(joined.body))
  assert.equal(joined.body.role, 'device')
  assert.equal(joined.body.scope, 'write')
  assert.ok(String(joined.body.deviceToken).startsWith('aat_'))
  assert.ok(String(joined.body.clientToken).startsWith('aat_'), 'a computer join also returns a UI client token')
  const devices = await env.http('GET', '/api/v1/devices', { token: joined.body.clientToken })
  assert.equal(devices.status, 200)
  const mine = devices.body.devices.find((d: any) => d.id === joined.body.deviceId)
  assert.equal(mine.name, 'My MacBook')
  assert.equal(mine.platform, 'macos')
})

test('a connection code is single-use and cannot be replayed', async () => {
  const c = await code('client')
  const first = await env.http('POST', '/api/v1/join', { token: null, body: { code: c, deviceName: 'Phone', platform: 'ios' } })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.equal(first.body.role, 'client')
  const again = await env.http('POST', '/api/v1/join', { token: null, body: { code: c, deviceName: 'Phone 2', platform: 'android' } })
  assert.equal(again.status, 401, JSON.stringify(again.body))
  assert.equal(again.body.error.code, 'E_PAIRING_INVALID')
})

test('an invalid connection code is rejected for everyone (no auth bypass)', async () => {
  const r = await env.http('POST', '/api/v1/join', { token: null, body: { code: 'ZZZZ-ZZZZ' } })
  assert.equal(r.status, 401)
  assert.equal(r.body.error.code, 'E_PAIRING_INVALID')
  const missing = await env.http('POST', '/api/v1/join', { token: null, body: {} })
  assert.equal(missing.status, 400)
  assert.equal(missing.body.error.code, 'E_VALIDATION')
})

test('the join endpoint still needs the write scope to mint a code', async () => {
  const read = await env.pairDevice('reader', 'client', 'read')
  const forbidden = await env.http('POST', '/api/v1/pairing', { token: read.token, body: { role: 'client', scope: 'read' } })
  assert.equal(forbidden.status, 403, 'a read token cannot mint join codes')
  const deviceCode = await env.http('POST', '/api/v1/pairing', { token: null, body: {} })
  assert.equal(deviceCode.status, 401)
  assert.ok(ADMIN.length > 0)
})


test('cross-origin join from a mobile/webview origin is allowed (preflight + response header)', async () => {
  const pre = await fetch(env.base + '/api/v1/join', { method: 'OPTIONS', headers: { origin: 'https://localhost', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } })
  assert.equal(pre.status, 204)
  assert.equal(pre.headers.get('access-control-allow-origin'), '*')
  assert.ok((pre.headers.get('access-control-allow-methods') ?? '').includes('POST'))
  const c = await code('client')
  const r = await fetch(env.base + '/api/v1/join', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://localhost' }, body: JSON.stringify({ code: c, deviceName: 'WebView', platform: 'android' }) })
  assert.equal(r.status, 200, await r.text())
  assert.equal(r.headers.get('access-control-allow-origin'), '*')
})

test('POST /api/v1/pairing omits loopback serverUrl and returns authoritative AA_PUBLIC_URL / AA_ADVERTISE_URL when configured', async () => {
  const localPair = await env.http('POST', '/api/v1/pairing', { body: { role: 'client', scope: 'full' } })
  assert.equal(localPair.status, 200)
  assert.equal(localPair.body.serverUrl, undefined, 'loopback-only requests must not advertise 127.0.0.1 as serverUrl')

  const pubEnv = await makeEnv({ AA_PUBLIC_URL: 'https://203.0.113.42/' })
  try {
    const pubPair = await pubEnv.http('POST', '/api/v1/pairing', { body: { role: 'client', scope: 'full' } })
    assert.equal(pubPair.status, 200)
    assert.equal(pubPair.body.serverUrl, 'https://203.0.113.42')
  } finally {
    await pubEnv.close()
  }

  const advEnv = await makeEnv({ AA_ADVERTISE_URL: 'http://10.20.30.40:8787/' })
  try {
    const advPair = await advEnv.http('POST', '/api/v1/pairing', { body: { role: 'device', scope: 'full' } })
    assert.equal(advPair.status, 200)
    assert.equal(advPair.body.serverUrl, 'http://10.20.30.40:8787')
  } finally {
    await advEnv.close()
  }
})
