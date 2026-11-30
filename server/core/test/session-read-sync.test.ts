// Cross-device session unread sync: POST /api/v1/sessions/:id/read persists `last_read_at` and fans out `meta` over SSE.
import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, openSse, waitFor, ev, type Env } from './helpers.ts'

let env: Env, dev: TestDevice, writeToken: string, readToken: string
before(async () => {
  env = await makeEnv()
  const d = await env.pairDevice('read-sync-dev', 'device')
  dev = new TestDevice(env, d.token, 'read-sync-dev')
  await dev.connect()
  writeToken = (await env.pairDevice('desktop-client', 'client', 'write')).token
  readToken = (await env.pairDevice('phone-client', 'client', 'read')).token
})
after(async () => { dev.close(); await env.close() })

test('POST /api/v1/sessions/:id/read persists lastReadAt monotonically and broadcasts meta to other clients', async () => {
  const sid = 'ses_read_sync_1'
  const phoneSse = await openSse(env.base + '/api/v1/client/events', readToken)
  try {
    assert.equal(phoneSse.status, 200)
    await dev.rpc('core.session.upsert', {
      session: { id: sid, agentId: 'agent-1', title: 'Sync test', state: 'idle', startedBy: 'you', writes: false },
    })
    // Simulate a finished turn advancing `lastAt` past creation time
    await new Promise((r) => setTimeout(r, 15))
    await dev.append(sid, [
      ev(sid, 'turn_started', 1, { turnId: 't1' }),
      ev(sid, 'text_delta', 2, { text: 'Task finished', messageId: 'm1' }),
      ev(sid, 'turn_ended', 3, { turnId: 't1', reason: 'done' }),
    ])

    const beforeRes = await env.http('GET', `/api/v1/sessions/${sid}`, { token: readToken })
    assert.equal(beforeRes.status, 200)
    const beforeMeta = (beforeRes.body as { session: { lastAt: number; lastReadAt?: number } }).session
    assert.ok(beforeMeta.lastAt > (beforeMeta.lastReadAt ?? 0), 'finished turn makes session unread before desktop reads it')

    // Desktop marks session read (also test that a wildly future client clock gets clamped)
    const skewedFuture = Date.now() + 60 * 60_000
    const markRes = await env.http('POST', `/api/v1/sessions/${sid}/read`, {
      token: writeToken,
      body: { readAt: skewedFuture },
    })
    assert.equal(markRes.status, 200)
    const marked = (markRes.body as { session: { lastAt: number; lastReadAt?: number } }).session
    assert.ok(typeof marked.lastReadAt === 'number' && marked.lastReadAt >= beforeMeta.lastAt, 'lastReadAt covers the finished turn')
    assert.ok(marked.lastReadAt! <= Date.now() + 5_000, 'skewed future client clock is clamped to server ceiling')

    // Phone SSE stream receives the updated `meta` frame with `lastReadAt`
    await waitFor(
      () => phoneSse.msgs.some((m) => m.type === 'meta' && m.session.id === sid && (m.session.lastReadAt ?? 0) >= beforeMeta.lastAt),
      5000,
    )

    // GET /api/v1/sessions list also returns persisted `lastReadAt` for offline/reloaded clients
    const listRes = await env.http('GET', '/api/v1/sessions?limit=20', { token: readToken })
    assert.equal(listRes.status, 200)
    const listed = (listRes.body as { sessions: Array<{ id: string; lastReadAt?: number }> }).sessions.find((s) => s.id === sid)
    assert.equal(listed?.lastReadAt, marked.lastReadAt)

    // Older readAt never moves watermark backwards
    const staleRes = await env.http('POST', `/api/v1/sessions/${sid}/read`, {
      token: writeToken,
      body: { readAt: 1000 },
    })
    assert.equal(staleRes.status, 200)
    const afterStale = (staleRes.body as { session: { lastReadAt?: number } }).session
    assert.equal(afterStale.lastReadAt, marked.lastReadAt)
  } finally {
    phoneSse.abort()
  }
})
