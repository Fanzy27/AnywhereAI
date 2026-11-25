/** P2-4: wake delivery observability (per-kind/status aggregates, recent diagnostics) and failed-wake retry over the real REST surface. Own work. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, stopShared } from './helpers.ts'

test('wake observability aggregates by kind/status and requeues only failed wakes', async () => {
  const env = await makeEnv()
  try {
    const wakes = env.core.chief.wakes
    const longText = 'x'.repeat(400)
    const ackedId = await wakes.enqueue({ kind: 'task_failed', text: 'already delivered', dedupeKey: 'obs:acked' })
    const failedId = await wakes.enqueue({ kind: 'task_failed', text: 'delivery failed', dedupeKey: 'obs:failed' })
    const pendingId = await wakes.enqueue({ kind: 'reminder_due', text: longText, dedupeKey: 'obs:pending' })
    assert.ok(ackedId !== undefined && failedId !== undefined && pendingId !== undefined)
    const now = Date.now()
    await env.db.query(`UPDATE chief_wakes SET status='acked', attempts=1, claimed_at=$1, acked_at=$1 WHERE id=$2`, [now, ackedId])
    await env.db.query(`UPDATE chief_wakes SET status='failed', attempts=5, claimed_at=$1, last_error=$2 WHERE id=$3`, [now, 'bridge: no chief session', failedId])

    // The legacy endpoint keeps its coarse shape (stats + recent).
    const legacy = await env.http('GET', '/api/v1/chief/wakes')
    assert.equal(legacy.status, 200)
    assert.deepEqual(Object.keys(legacy.body).sort(), ['acked', 'failed', 'pending', 'recent'])
    assert.equal(legacy.body.acked, 1)
    assert.equal(legacy.body.failed, 1)

    const obs = await env.http('GET', '/api/v1/chief/wakes/observability')
    assert.equal(obs.status, 200)
    assert.equal(obs.body.total, 3)
    assert.deepEqual(obs.body.byStatus, { pending: 1, delivered: 0, acked: 1, failed: 1, dropped: 0, total: 3 })
    assert.equal(obs.body.byKind['task_failed'].total, 2)
    assert.equal(obs.body.byKind['task_failed'].acked, 1)
    assert.equal(obs.body.byKind['task_failed'].failed, 1)
    assert.equal(obs.body.byKind['reminder_due'].pending, 1)

    assert.equal(obs.body.recent.length, 3)
    const failedRow = obs.body.recent.find((r: { id: number }) => r.id === failedId)
    assert.equal(failedRow.status, 'failed')
    assert.equal(failedRow.attempts, 5)
    assert.equal(failedRow.lastError, 'bridge: no chief session')
    assert.equal(failedRow.claimedAt, now)
    assert.equal(typeof failedRow.createdAt, 'number')
    const ackedRow = obs.body.recent.find((r: { id: number }) => r.id === ackedId)
    assert.equal(ackedRow.ackedAt, now)
    const pendingRow = obs.body.recent.find((r: { id: number }) => r.id === pendingId)
    assert.equal(pendingRow.text.length, 281, 'text is truncated to 280 chars plus an ellipsis')
    assert.match(pendingRow.text, /…$/)

    // Retry moves failed→pending, resets availability/lease but keeps attempts and the last error for diagnosis.
    const retried = await env.http('POST', `/api/v1/chief/wakes/${failedId}/retry`)
    assert.equal(retried.status, 200)
    assert.equal(retried.body.wake.status, 'pending')
    assert.equal(retried.body.wake.attempts, 5)
    assert.equal(retried.body.wake.lastError, 'bridge: no chief session')
    assert.ok(retried.body.wake.availableAt <= Date.now() + 1_000)
    const after = (await env.http('GET', '/api/v1/chief/wakes/observability')).body
    assert.deepEqual(after.byStatus, { pending: 2, delivered: 0, acked: 1, failed: 0, dropped: 0, total: 3 })

    assert.equal((await env.http('POST', `/api/v1/chief/wakes/${pendingId}/retry`)).status, 404, 'a pending wake is not retryable')
    assert.equal((await env.http('POST', '/api/v1/chief/wakes/999999/retry')).status, 404)
    assert.equal((await env.http('GET', '/api/v1/chief/wakes/observability', { token: null })).status, 401, 'observability needs user auth')
  } finally { await env.close(); await stopShared() }
})
