// One whole-shell stream per client: switching sessions must not need a ticket/SSE handshake (2026-11-22 perf round).
import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, openSse, waitFor, ev, type Env } from './helpers.ts'

let env: Env, dev: TestDevice, clientToken: string
before(async () => {
  env = await makeEnv()
  const d = await env.pairDevice('stream-dev', 'device'); dev = new TestDevice(env, d.token, 'stream-dev'); await dev.connect()
  clientToken = (await env.pairDevice('stream-client', 'client', 'read')).token
})
after(async () => { dev.close(); await env.close() })

test('global client stream carries events and meta from multiple sessions on one connection', async () => {
  const sse = await openSse(env.base + '/api/v1/client/events', clientToken)
  try {
    assert.equal(sse.status, 200)
    for (const id of ['cs-a', 'cs-b']) await dev.rpc('core.session.upsert', { session: { id, agentId: 'agent-1', title: id, state: 'idle', startedBy: 'you', writes: false } })
    await dev.append('cs-a', [ev('cs-a', 'user_message', 1, { input: 'hello a', evidence: 'conversation' })])
    await dev.append('cs-b', [ev('cs-b', 'notice', 1, { text: 'note b' })])
    await waitFor(() => sse.msgs.some((m) => m.type === 'event' && m.event.sessionId === 'cs-a') && sse.msgs.some((m) => m.type === 'event' && m.event.sessionId === 'cs-b'), 5000)
    await waitFor(() => sse.msgs.some((m) => m.type === 'meta' && m.session.id === 'cs-a'), 3000)
  } finally { sse.abort() }
})

test('client stream is auth-gated; a read client token is enough', async () => {
  const bad = await openSse(env.base + '/api/v1/client/events', null)
  assert.equal(bad.status, 401)
  bad.abort()
})

test('SSE carries CORS headers for cross-origin mobile WebViews', async () => {
  // Regression: raw.writeHead() bypasses the Fastify onRequest CORS hook. Android WebView rejects the SSE fetch with
  // ERR_FAILED unless the actual response (not only the OPTIONS preflight) has access-control-allow-origin.
  const sse = await openSse(env.base + '/api/v1/client/events', clientToken, { origin: 'https://localhost' })
  try {
    assert.equal(sse.status, 200)
    assert.equal(sse.headers.get('access-control-allow-origin'), '*')
  } finally { sse.abort() }
})
