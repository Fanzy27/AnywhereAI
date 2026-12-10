import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ProtocolError } from '@anywhereai/protocol'
import { makeEnv, TestDevice, deviceInfo, openSse, ADMIN } from './helpers.ts'
import { FailureLimiter } from '../src/util/ratelimit.ts'
import { authCredKey } from '../src/auth/service.ts'
import { sha256hex } from '../src/util/ids.ts'

const pairBody = (code: string) => ({
  protocolVersions: ['1.0'],
  pairingCode: code,
  device: deviceInfo('rl-dev'),
  client: { kind: 'node' as const, version: '1' },
})

test('FailureLimiter: structured details (scope/key/retryAfterMs), skipGlobal, countGlobal=false, unlock & snapshot', () => {
  let t = 10_000
  const fl = new FailureLimiter({ maxFailures: 3, windowMs: 60_000, lockMs: 300_000, globalMaxFailures: 5, now: () => t })

  // countGlobal: false locks only the key and does not increment globalFails
  for (let i = 0; i < 3; i++) fl.fail('cred:a', { countGlobal: false })
  assert.equal(fl.snapshot().globalFailuresInWindow, 0)
  assert.equal(fl.snapshot().globalLocked, false)
  assert.throws(
    () => fl.check('cred:a', { skipGlobal: true }),
    (e: unknown) => {
      assert.ok(e instanceof ProtocolError)
      assert.equal(e.code, 'E_RATE_LIMITED')
      const d = e.details as { retryAfterMs: number; scope: string; key?: string }
      assert.equal(d.retryAfterMs, 300_000)
      assert.equal(d.scope, 'key')
      assert.equal(d.key, 'cred:a')
      return true
    },
  )

  // Trip global lock using separate keys
  for (let i = 0; i < 5; i++) fl.fail('ip:' + i)
  assert.equal(fl.snapshot().globalLocked, true)
  assert.throws(
    () => fl.check('ip:fresh'),
    (e: unknown) => {
      assert.ok(e instanceof ProtocolError)
      assert.equal(e.code, 'E_RATE_LIMITED')
      const d = e.details as { retryAfterMs: number; scope: string; key?: string }
      assert.equal(d.retryAfterMs, 300_000)
      assert.equal(d.scope, 'global')
      assert.equal(d.key, undefined)
      return true
    },
  )
  // skipGlobal ignores global lock for an unlocked key
  assert.doesNotThrow(() => fl.check('cred:fresh', { skipGlobal: true }))

  // Selective unlock clears only that key, leaving global lock active
  const r1 = fl.unlock({ key: 'cred:a' })
  assert.deepEqual(r1, { clearedKeys: 1, clearedGlobal: false })
  assert.doesNotThrow(() => fl.check('cred:a', { skipGlobal: true }))
  assert.equal(fl.snapshot().globalLocked, true)

  // Missing key returns clearedKeys=0
  assert.deepEqual(fl.unlock({ key: 'cred:nonexistent' }), { clearedKeys: 0, clearedGlobal: false })

  // Full unlock clears remaining tracked keys AND global lock
  const r2 = fl.unlock({ all: true })
  assert.ok(r2.clearedKeys >= 5)
  assert.equal(r2.clearedGlobal, true)
  assert.equal(fl.snapshot().globalLocked, false)
  assert.equal(fl.snapshot().trackedKeys, 0)
  assert.doesNotThrow(() => fl.check('ip:fresh'))

  // Expired locks gc cleanly
  for (let i = 0; i < 3; i++) fl.fail('ip:exp')
  t += 300_001
  assert.equal(fl.snapshot().lockedKeys.length, 0)
  assert.deepEqual(fl.unlock({ all: true }), { clearedKeys: 0, clearedGlobal: false })
})

test('revoked token locked on 127.0.0.1 does NOT block valid admin, client, Chief agent, or device tokens on the same IP', async () => {
  const env = await makeEnv({ AA_REST_RATE_PER_MIN: '5000' })
  try {
    const doomed = await env.pairDevice('doomed-client', 'client', 'full')
    const healthyClient = await env.pairDevice('healthy-client', 'client', 'full')
    const healthyDevice = await env.pairDevice('healthy-device', 'device', 'full')

    // Provision a valid Chief agent-scoped token
    const chiefCode = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
    const chiefPair = await env.auth.pair(pairBody(chiefCode.pairingCode), '127.0.0.1')

    // Revoke doomed client
    const rev = await env.http('POST', `/api/v1/devices/${doomed.deviceId}/revoke`, { body: {} })
    assert.equal(rev.status, 200)

    // 8 failures with the revoked token on 127.0.0.1 -> all return 401 E_TOKEN_REVOKED
    for (let i = 0; i < 8; i++) {
      const r = await env.http('GET', '/api/v1/devices', { token: doomed.token })
      assert.equal(r.status, 401, `attempt ${i + 1}`)
      assert.equal(r.body.error.code, 'E_TOKEN_REVOKED')
    }

    // 9th attempt with the SAME revoked token -> 429 E_RATE_LIMITED scoped to its non-reversible credential fingerprint
    const ninth = await env.http('GET', '/api/v1/devices', { token: doomed.token })
    assert.equal(ninth.status, 429)
    assert.equal(ninth.body.error.code, 'E_RATE_LIMITED')
    assert.ok(ninth.body.error.details.retryAfterMs > 0)
    assert.equal(ninth.body.error.details.scope, 'key')
    assert.equal(ninth.body.error.details.key, authCredKey(sha256hex(doomed.token)))
    assert.ok(!JSON.stringify(ninth.body).includes(doomed.token), 'raw revoked token must never leak in error details')

    // Immediately on the SAME IP (127.0.0.1): ALL valid credentials succeed!
    assert.equal((await env.http('GET', '/api/v1/devices', { token: ADMIN })).status, 200, 'admin must succeed')
    assert.equal((await env.http('GET', '/api/v1/devices', { token: healthyClient.token })).status, 200, 'valid client must succeed')
    assert.equal((await env.http('GET', '/api/v1/proactivity', { token: chiefPair.deviceToken })).status, 200, 'valid Chief agent token must succeed')

    const dev = new TestDevice(env, healthyDevice.token, 'healthy-device')
    await dev.connect()
    assert.ok(env.hub.isOnline(healthyDevice.deviceId), 'valid device WS link must succeed')
    dev.close()
  } finally {
    await env.close()
  }
})

test('single revoked token retrying 300 times in a loop never trips global lock and never blocks /api/v1/pair or other IPs', async () => {
  const env = await makeEnv({ AA_REST_RATE_PER_MIN: '5000', AA_TRUST_PROXY: 'true' })
  try {
    const doomed = await env.pairDevice('looping-client', 'client', 'full')
    const healthyClient = await env.pairDevice('healthy-client', 'client', 'full')
    await env.http('POST', `/api/v1/devices/${doomed.deviceId}/revoke`, { body: {} })

    let revokedCount = 0
    let rateLimitedCount = 0
    for (let i = 0; i < 300; i++) {
      const r = await env.http('GET', '/api/v1/devices', { token: doomed.token })
      if (r.status === 401 && r.body.error.code === 'E_TOKEN_REVOKED') revokedCount++
      else if (r.status === 429 && r.body.error.code === 'E_RATE_LIMITED') rateLimitedCount++
      else assert.fail(`unexpected status ${r.status} on attempt ${i + 1}: ${JSON.stringify(r.body)}`)
    }
    assert.equal(revokedCount, 8)
    assert.equal(rateLimitedCount, 292)

    // Global failure counter must have stopped at 8 (NOT 200 or 300) and global lock must be inactive
    const snap = env.auth.failures.snapshot()
    assert.equal(snap.globalLocked, false)
    assert.equal(snap.globalFailuresInWindow, 8)

    // Valid auth on same IP and on a different proxied IP succeeds
    assert.equal((await env.http('GET', '/api/v1/devices', { token: healthyClient.token })).status, 200)
    assert.equal((await env.http('GET', '/api/v1/devices', { token: healthyClient.token, headers: { 'x-forwarded-for': '203.0.113.42' } })).status, 200)

    // Pairing on BOTH the same IP (127.0.0.1) and a different IP succeeds
    const codeSameIp = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client' })
    const pairSameIp = await env.http('POST', '/api/v1/pair', { token: null, body: pairBody(codeSameIp.pairingCode) })
    assert.equal(pairSameIp.status, 200, 'POST /api/v1/pair from same IP must not be locked out')

    const codeOtherIp = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client' })
    const pairOtherIp = await env.http('POST', '/api/v1/pair', {
      token: null,
      headers: { 'x-forwarded-for': '203.0.113.77' },
      body: pairBody(codeOtherIp.pairingCode),
    })
    assert.equal(pairOtherIp.status, 200, 'POST /api/v1/pair from other IP must not be locked out')

    // Another IP sending a single invalid token still receives 401 (not globally locked)
    const otherBad = await env.http('GET', '/api/v1/devices', {
      token: 'aat_invalid_from_other_ip',
      headers: { 'x-forwarded-for': '203.0.113.99' },
    })
    assert.equal(otherBad.status, 401)
    assert.equal(otherBad.body.error.code, 'E_UNAUTHENTICATED')
  } finally {
    await env.close()
  }
})

test('brute-forcing 8 distinct random invalid tokens locks invalid attempts from that IP while valid tokens still pass without clearing the lock', async () => {
  const env = await makeEnv({ AA_REST_RATE_PER_MIN: '5000' })
  try {
    const healthyClient = await env.pairDevice('good-client', 'client', 'full')

    for (let i = 0; i < 8; i++) {
      const r = await env.http('GET', '/api/v1/devices', { token: `aat_random_guess_${i}_abcdefgh` })
      assert.equal(r.status, 401)
      assert.equal(r.body.error.code, 'E_UNAUTHENTICATED')
    }

    // Valid client & admin tokens from the same IP still succeed
    assert.equal((await env.http('GET', '/api/v1/devices', { token: healthyClient.token })).status, 200)
    assert.equal((await env.http('GET', '/api/v1/devices', { token: ADMIN })).status, 200)

    // 9th distinct invalid token from the same IP is STILL rate-limited (valid auth did not clear the IP lock)
    const ninth = await env.http('GET', '/api/v1/devices', { token: 'aat_random_guess_9_abcdefgh' })
    assert.equal(ninth.status, 429)
    assert.equal(ninth.body.error.code, 'E_RATE_LIMITED')
    assert.equal(ninth.body.error.details.scope, 'key')
    assert.equal(ninth.body.error.details.key, 'auth:127.0.0.1')
    assert.ok(ninth.body.error.details.retryAfterMs > 0)

    // Missing token from the same locked IP is also rate-limited without pumping globalFails
    const missing = await env.http('GET', '/api/v1/devices', { token: null })
    assert.equal(missing.status, 429)
    assert.equal(missing.body.error.code, 'E_RATE_LIMITED')
    assert.equal(env.auth.failures.snapshot().globalFailuresInWindow, 8)
  } finally {
    await env.close()
  }
})

test('distributed random invalid tokens tripping global lock STILL allow valid admin, client, Chief agent, and device tokens', async () => {
  const env = await makeEnv({ AA_REST_RATE_PER_MIN: '5000' })
  try {
    const healthyClient = await env.pairDevice('dist-client', 'client', 'full')
    const healthyDevice = await env.pairDevice('dist-device', 'device', 'full')
    const chiefCode = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
    const chiefPair = await env.auth.pair(pairBody(chiefCode.pairingCode), '127.0.0.1')

    // 25 distinct IPs x 8 distinct random bad tokens = 200 failures -> triggers globalLockedUntil
    for (let ipIdx = 1; ipIdx <= 25; ipIdx++) {
      const ip = `198.51.100.${ipIdx}`
      for (let k = 0; k < 8; k++) {
        await assert.rejects(
          env.auth.authenticate(`aat_dist_attack_${ipIdx}_${k}`, ip),
          (e: unknown) => e instanceof ProtocolError && e.code === 'E_UNAUTHENTICATED',
        )
      }
    }
    assert.equal(env.auth.failures.snapshot().globalLocked, true)

    // An invalid token from a brand-new IP is rejected with scope='global'
    await assert.rejects(
      env.auth.authenticate('aat_dist_attack_new_ip', '198.51.100.200'),
      (e: unknown) => {
        assert.ok(e instanceof ProtocolError)
        assert.equal(e.code, 'E_RATE_LIMITED')
        const d = e.details as { retryAfterMs: number; scope: string }
        assert.equal(d.scope, 'global')
        assert.ok(d.retryAfterMs > 0)
        return true
      },
    )

    // Unauthenticated pairing is blocked while global lock is active
    const pairCode = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client' })
    const blockedPair = await env.http('POST', '/api/v1/pair', { token: null, body: pairBody(pairCode.pairingCode) })
    assert.equal(blockedPair.status, 429)
    assert.equal(blockedPair.body.error.code, 'E_RATE_LIMITED')
    assert.equal(blockedPair.body.error.details.scope, 'global')

    // ALL valid authenticated callers pass unimpeded!
    assert.equal((await env.http('GET', '/api/v1/devices', { token: ADMIN })).status, 200, 'admin must bypass global lock')
    assert.equal((await env.http('GET', '/api/v1/devices', { token: healthyClient.token })).status, 200, 'valid client must bypass global lock')
    assert.equal((await env.http('GET', '/api/v1/proactivity', { token: chiefPair.deviceToken })).status, 200, 'valid Chief token must bypass global lock')

    const dev = new TestDevice(env, healthyDevice.token, 'dist-device')
    await dev.connect()
    assert.ok(env.hub.isOnline(healthyDevice.deviceId), 'valid device WS link must bypass global lock')
    dev.close()
  } finally {
    await env.close()
  }
})

test('stream and download ticket failure limiting is isolated from valid tickets, valid bearer tokens, and pairing', async () => {
  const env = await makeEnv({ AA_REST_RATE_PER_MIN: '5000' })
  const p = await env.pairDevice('ticket-dev', 'device')
  const client = await env.pairDevice('ticket-client', 'client', 'full')
  const dev = new TestDevice(env, p.token, 'ticket-dev')
  try {
    await dev.connect()
    await dev.upsertSession('ses-ticket-rl')

    // Retry the SAME invalid stream ticket 20 times on 127.0.0.1
    const badStreamTicket = 'stk_expired_looping_123456'
    for (let i = 0; i < 8; i++) {
      const r = await openSse(`${env.base}/api/v1/sessions/ses-ticket-rl/stream?ticket=${badStreamTicket}`, null)
      assert.equal(r.status, 401, `stream ticket attempt ${i + 1}`)
    }
    for (let i = 0; i < 12; i++) {
      const r = await openSse(`${env.base}/api/v1/sessions/ses-ticket-rl/stream?ticket=${badStreamTicket}`, null)
      assert.equal(r.status, 429, `stream ticket locked attempt ${i + 9}`)
    }
    assert.equal(env.auth.failures.snapshot().globalFailuresInWindow, 8)
    assert.equal(env.auth.failures.snapshot().globalLocked, false)

    // Immediately afterwards on the SAME IP: valid stream ticket, valid bearer auth, and pairing all succeed!
    const freshTicket = await env.http('POST', '/api/v1/stream-ticket', { token: client.token, body: { sessionId: 'ses-ticket-rl' } })
    assert.equal(freshTicket.status, 200)
    const sse = await openSse(`${env.base}/api/v1/sessions/ses-ticket-rl/stream?ticket=${freshTicket.body.ticket}`, null)
    assert.equal(sse.status, 200, 'valid stream ticket must succeed even while bad ticket is locked')
    sse.abort()

    assert.equal((await env.http('GET', '/api/v1/devices', { token: client.token })).status, 200)
    const pairCode = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client' })
    assert.equal((await env.http('POST', '/api/v1/pair', { token: null, body: pairBody(pairCode.pairingCode) })).status, 200)

    // Distinct invalid download tickets also enforce per-IP ticket lock without affecting valid bearer auth
    const dlRes = await env.http('GET', '/api/v1/sessions/ses-ticket-rl/files/raw', {
      token: null,
      query: { path: 'README.md', ticket: 'dtk_distinct_bad_ticket_1' },
    })
    assert.equal(dlRes.status, 429)
    assert.equal(dlRes.body.error.code, 'E_RATE_LIMITED')
    assert.equal(dlRes.body.error.details.key, 'ticket:127.0.0.1')
    assert.equal((await env.http('GET', '/api/v1/devices', { token: client.token })).status, 200)
  } finally {
    dev.close()
    await env.close()
  }
})

test('POST /api/v1/admin/rate-limit/unlock enforces admin-only auth, unlocks key or all even during global lockout, and audits', async () => {
  const env = await makeEnv({ AA_REST_RATE_PER_MIN: '5000' })
  try {
    const fullClient = await env.pairDevice('full-client', 'client', 'full')
    const devTok = await env.pairDevice('dev-tok', 'device', 'full')
    const chiefCode = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
    const chiefPair = await env.auth.pair(pairBody(chiefCode.pairingCode), '127.0.0.1')

    // Non-admin callers are rejected
    assert.equal((await env.http('POST', '/api/v1/admin/rate-limit/unlock', { token: null, body: { all: true } })).status, 401)
    const cRes = await env.http('POST', '/api/v1/admin/rate-limit/unlock', { token: fullClient.token, body: { all: true } })
    assert.equal(cRes.status, 403)
    assert.equal(cRes.body.error.code, 'E_FORBIDDEN')
    const dRes = await env.http('POST', '/api/v1/admin/rate-limit/unlock', { token: devTok.token, body: { all: true } })
    assert.equal(dRes.status, 403)
    assert.equal(dRes.body.error.code, 'E_FORBIDDEN')
    const aRes = await env.http('POST', '/api/v1/admin/rate-limit/unlock', { token: chiefPair.deviceToken, body: { all: true } })
    assert.equal(aRes.status, 403)
    assert.equal(aRes.body.error.code, 'E_FORBIDDEN')

    // Invalid body { all: false } without key -> 400 E_VALIDATION
    const badBody = await env.http('POST', '/api/v1/admin/rate-limit/unlock', { token: ADMIN, body: { all: false } })
    assert.equal(badBody.status, 400)
    assert.equal(badBody.body.error.code, 'E_VALIDATION')

    // Lock BOTH auth:127.0.0.1 and pair:127.0.0.1
    for (let i = 0; i < 8; i++) {
      await env.http('GET', '/api/v1/devices', { token: `aat_unlock_test_bad_${i}` })
      await env.http('POST', '/api/v1/pair', { token: null, body: pairBody('AAAAA-CCCC' + String(i)) })
    }
    const pairGood1 = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client' })
    assert.equal((await env.http('POST', '/api/v1/pair', { token: null, body: pairBody(pairGood1.pairingCode) })).status, 429)
    assert.equal((await env.http('GET', '/api/v1/devices', { token: 'aat_unlock_test_bad_9' })).status, 429)

    // Selective unlock: clear ONLY pair:127.0.0.1
    const unlockPair = await env.http('POST', '/api/v1/admin/rate-limit/unlock', {
      token: ADMIN,
      body: { key: 'pair:127.0.0.1' },
    })
    assert.equal(unlockPair.status, 200)
    assert.deepEqual(unlockPair.body, { ok: true, clearedKeys: 1, clearedGlobal: false })

    // Pairing now works, while auth:127.0.0.1 remains locked!
    assert.equal((await env.http('POST', '/api/v1/pair', { token: null, body: pairBody(pairGood1.pairingCode) })).status, 200)
    assert.equal((await env.http('GET', '/api/v1/devices', { token: 'aat_unlock_test_bad_10' })).status, 429)

    // Trigger global lock across 25 IPs
    for (let ipIdx = 1; ipIdx <= 25; ipIdx++) {
      for (let k = 0; k < 8; k++) {
        await assert.rejects(env.auth.authenticate(`aat_global_unlock_${ipIdx}_${k}`, `203.0.113.${ipIdx}`))
      }
    }
    assert.equal(env.auth.failures.snapshot().globalLocked, true)
    const pairGood2 = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client' })
    assert.equal((await env.http('POST', '/api/v1/pair', { token: null, body: pairBody(pairGood2.pairingCode) })).status, 429)

    // Admin unlocks ALL even while auth:127.0.0.1 AND global lock are active!
    const unlockAll = await env.http('POST', '/api/v1/admin/rate-limit/unlock', {
      token: ADMIN,
      body: { all: true },
    })
    assert.equal(unlockAll.status, 200)
    assert.equal(unlockAll.body.ok, true)
    assert.ok(unlockAll.body.clearedKeys > 0)
    assert.equal(unlockAll.body.clearedGlobal, true)
    assert.equal(env.auth.failures.snapshot().globalLocked, false)
    assert.equal(env.auth.failures.snapshot().lockedKeys.length, 0)

    // Both pairing and invalid-token 401 reporting are immediately restored
    assert.equal((await env.http('POST', '/api/v1/pair', { token: null, body: pairBody(pairGood2.pairingCode) })).status, 200)
    assert.equal((await env.http('GET', '/api/v1/devices', { token: 'aat_after_unlock_check' })).status, 401)

    // Default empty body {} also works as all=true
    const unlockDefault = await env.http('POST', '/api/v1/admin/rate-limit/unlock', { token: ADMIN, body: {} })
    assert.equal(unlockDefault.status, 200)
    assert.equal(unlockDefault.body.ok, true)

    // Verify audit_log records all admin unlock operations
    const audits = (await env.db.query<{ action: string; target_kind: string; target_id: string | null; details: any }>(
      `SELECT action, target_kind, target_id, details FROM audit_log WHERE action='admin.rate_limit.unlock' ORDER BY at ASC`,
    )).rows
    assert.equal(audits.length, 3)
    assert.equal(audits[0]!.target_kind, 'rate_limit')
    assert.equal(audits[0]!.target_id, 'pair:127.0.0.1')
    assert.equal(audits[1]!.target_id, 'all')
    assert.equal(audits[2]!.target_id, 'all')
  } finally {
    await env.close()
  }
})
