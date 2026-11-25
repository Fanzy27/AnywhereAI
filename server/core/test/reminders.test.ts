// Durable reminders: create/due/ack/cancel + HTTP listing (2026-11-23).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, type Env } from './helpers.ts'

let env: Env, clientToken: string
before(async () => { env = await makeEnv(); clientToken = (await env.pairDevice('rem-client', 'client', 'write')).token })
after(async () => { await env.close() })

test('reminder create/list/due/ack/cancel are durable and HTTP-visible', async () => {
  const svc = env.hub.reminders!
  const now = Date.now()
  const future = await svc.create({ title: '未来提醒', body: '喝水', dueAt: now + 60_000 })
  const past = await svc.create({ title: '到期提醒', dueAt: now - 1_000 })
  const list = await env.http('GET', '/api/v1/reminders?status=pending', { token: clientToken })
  assert.equal(list.status, 200)
  assert.equal(list.body.reminders.length, 2)
  const due = await env.http('GET', '/api/v1/reminders?due=1', { token: clientToken })
  assert.equal(due.status, 200)
  assert.deepEqual(due.body.reminders.map((r: { id: string }) => r.id), [past.id])
  const ack = await env.http('POST', `/api/v1/reminders/${past.id}/ack`, { token: clientToken, body: {} })
  assert.equal(ack.status, 200)
  assert.equal(ack.body.reminder.status, 'fired')
  const due2 = await env.http('GET', '/api/v1/reminders?due=1', { token: clientToken })
  assert.equal(due2.body.reminders.length, 0)
  const cancel = await env.http('POST', `/api/v1/reminders/${future.id}/cancel`, { token: clientToken, body: {} })
  assert.equal(cancel.status, 200)
  assert.equal(cancel.body.reminder.status, 'cancelled')
  const fired = await env.http('GET', '/api/v1/reminders?status=fired', { token: clientToken })
  assert.equal(fired.body.reminders.length, 1)
})
