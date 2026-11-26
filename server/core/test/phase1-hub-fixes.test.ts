/**
 * Regression tests for Phase 1 core hub fixes:
 *  - answer_ledger marks non-E_OUTCOME_UNKNOWN failures as 'failed' and allows clean retry with same key+params
 *  - denormalized sessions.last_turn_reason column tracks turn_ended outcomes and resets cleanly
 *  - global fanout forwards device_presence and session-scoped reset frames
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import type { StreamMsg } from '@anywhereai/protocol'
import { makeEnv, TestDevice, ev, waitFor, type Env } from './helpers.ts'

let env: Env, dev: TestDevice, devId: string, clientToken: string

before(async () => {
  env = await makeEnv({ AA_RPC_TIMEOUT_MS: '600' })
  const dp = await env.pairDevice('p1-dev'); devId = dp.deviceId
  dev = new TestDevice(env, dp.token, 'p1-dev'); await dev.connect()
  const cp = await env.pairDevice('p1-cli', 'client', 'write'); clientToken = cp.token
})
after(async () => { dev.close(); await env.close() })

test('answer_ledger: non-E_OUTCOME_UNKNOWN error marks status=failed so retry with same idempotencyKey succeeds', async () => {
  const sessionId = env.store.newId('ses')
  await dev.upsertSession(sessionId)
  const requestId = 'rq-retry-' + sessionId.slice(4, 10)
  await dev.append(sessionId, [
    ev(sessionId, 'turn_started', 1),
    { ...ev(sessionId, 'app_request', 2), requestId, type: 'approval', requestKind: 'approval', options: [{ id: 'opt-allow', kind: 'allow_once', name: 'Allow once' }] },
  ])
  await waitFor(async () => (await env.store.getRow(sessionId))?.pending_requests.includes(requestId) === true)

  let attempts = 0
  dev.handlers.set('node.session.answer', () => {
    attempts += 1
    if (attempts === 1) return { accepted: false } // deterministic conflict (not E_OUTCOME_UNKNOWN)
    return { accepted: true }
  })

  const key = 'idem-retry-' + sessionId.slice(4, 10)
  const first = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, {
    token: clientToken,
    body: { requestId, by: 'user', decision: 'allow_once', optionId: 'opt-allow', idempotencyKey: key },
  })
  assert.equal(first.status, 409)

  const rowAfterFirst = (await env.db.query<{ status: string }>(
    `SELECT status FROM answer_ledger WHERE session_id=$1 AND idempotency_key=$2`, [sessionId, key],
  )).rows[0]
  assert.equal(rowAfterFirst?.status, 'failed')

  // Same key + different decision must still fail with E_CONFLICT
  const mismatch = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, {
    token: clientToken,
    body: { requestId, by: 'user', decision: 'deny', idempotencyKey: key },
  })
  assert.equal(mismatch.status, 409)

  // Same key + same params succeeds on retry instead of wedging forever in 'sending'
  const retry = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, {
    token: clientToken,
    body: { requestId, by: 'user', decision: 'allow_once', optionId: 'opt-allow', idempotencyKey: key },
  })
  assert.equal(retry.status, 202)
  assert.equal(retry.body.accepted, true)
  assert.equal(attempts, 2)

  dev.handlers.delete('node.session.answer')
})

test('sessions.last_turn_reason column updates on turn_ended and clears on reset', async () => {
  const sessionId = env.store.newId('ses')
  await dev.upsertSession(sessionId)
  await dev.append(sessionId, [
    ev(sessionId, 'turn_started', 1),
    { ...ev(sessionId, 'turn_ended', 2), outcome: { kind: 'completed' } },
  ])
  let meta = await env.store.getMeta(sessionId)
  assert.equal(meta?.lastTurnReason, 'done')

  await dev.append(sessionId, [
    ev(sessionId, 'turn_started', 3),
    { ...ev(sessionId, 'turn_ended', 4), outcome: { kind: 'failed', failure: 'input_too_large', reason: 'too big' } },
  ])
  meta = await env.store.getMeta(sessionId)
  assert.equal(meta?.lastTurnReason, 'overflow')

  await env.store.resetSession(sessionId)
  meta = await env.store.getMeta(sessionId)
  assert.equal(meta?.lastTurnReason, undefined)
})

test('global fanout delivers reset (with sessionId) and device_presence frames', async () => {
  const seen: StreamMsg[] = []
  const detach = env.hub.fanout.attachAll((_sid, msg) => { seen.push(msg) })
  try {
    const sessionId = env.store.newId('ses')
    await dev.upsertSession(sessionId)
    await dev.append(sessionId, [ev(sessionId, 'turn_started', 1)])
    await env.store.resetSession(sessionId)

    const resetMsg = seen.find((m) => m.type === 'reset')
    assert.ok(resetMsg && resetMsg.type === 'reset')
    assert.equal(resetMsg.sessionId, sessionId)

    const dp2 = await env.pairDevice('p1-presence-dev')
    const dev2 = new TestDevice(env, dp2.token, 'p1-presence-dev')
    await dev2.connect()
    dev2.close()
    await waitFor(() => seen.some((m) => m.type === 'device_presence' && m.deviceId === dp2.deviceId && m.online === false))
    assert.ok(seen.some((m) => m.type === 'device_presence' && m.deviceId === dp2.deviceId && m.online === true))
    assert.ok(seen.some((m) => m.type === 'device_presence' && m.deviceId === dp2.deviceId && m.online === false))
    void devId
  } finally {
    detach()
  }
})
