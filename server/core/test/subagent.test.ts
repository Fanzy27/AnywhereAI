/**
 * Hub-side subagent list/continuation routes (inspector-panel contract 2026-11-22 §1). Own work.
 * A scripted TestDevice covers: list forwarding, graceful `supported:false` downgrade, prompt passthrough (exactly one
 * side-effecting call), host error codes (409 not-resumable), device offline and validation.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, sleep, waitFor, type Env } from './helpers.ts'

let env: Env, dev: TestDevice, deviceId: string

/** Mutable per-test script: the fake device answers from these and records every call. */
let listCalls: any[] = []
let promptCalls: any[] = []
let listReply: unknown = { supported: true, subagents: [] }
let listError: { code: string } | undefined
let promptReply: unknown = { messageId: 'msg-1' }
let promptError: { code: string } | undefined

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('sa')
  deviceId = p.deviceId
  dev = new TestDevice(env, p.token, 'sa')
  dev.handlers.set('node.subagent.list', (params: any) => {
    listCalls.push(params)
    if (listError) throw Object.assign(new Error('runtime cannot list'), listError)
    return listReply
  })
  dev.handlers.set('node.subagent.prompt', (params: any) => {
    promptCalls.push(params)
    if (promptError) throw Object.assign(new Error('runtime refused'), promptError)
    return promptReply
  })
  await dev.connect()
})
after(async () => { dev.close(); await env.close() })

const reset = (): void => { listCalls = []; promptCalls = []; listReply = { supported: true, subagents: [] }; listError = undefined; promptReply = { messageId: 'msg-1' }; promptError = undefined }

test('GET /sessions/:id/subagents forwards the catalog from the device (read-only)', async () => {
  reset()
  await dev.upsertSession('s1')
  listReply = { supported: true, subagents: [
    { id: 'child-1', label: 'explore auth', mode: 'continuable', activity: 'running', parentId: 'native-s1', depth: 1, hasChildren: false },
    { id: 'child-2', mode: 'one-shot', activity: 'inactive', parentId: 'child-1', depth: 2, hasChildren: false },
  ] }
  const r = await env.http('GET', '/api/v1/sessions/s1/subagents')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.supported, true)
  assert.deepEqual(r.body.subagents.map((s: any) => s.id), ['child-1', 'child-2'])
  assert.deepEqual(listCalls, [{ sessionId: 's1' }])
})

test('GET /sessions/:id/subagents: a device that cannot list degrades to 200 {supported:false} (never 5xx)', async () => {
  reset()
  await dev.upsertSession('s1')
  for (const code of ['E_SUBAGENT_UNAVAILABLE', 'E_AGENT_UNAVAILABLE', 'E_UNSUPPORTED_METHOD']) {
    listError = { code }
    const r = await env.http('GET', '/api/v1/sessions/s1/subagents')
    assert.equal(r.status, 200, `${code}: ${JSON.stringify(r.body)}`)
    assert.deepEqual(r.body, { supported: false, subagents: [] }, code)
    listError = undefined
  }
})

test('GET /sessions/:id/subagents: unknown session is 404; retained host errors pass through', async () => {
  reset()
  const missing = await env.http('GET', '/api/v1/sessions/nope/subagents')
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'E_SESSION_NOT_FOUND')
  await dev.upsertSession('s1')
  listError = { code: 'E_TIMEOUT' } // transport-ish failures are NOT hidden as "unsupported"
  const timedOut = await env.http('GET', '/api/v1/sessions/s1/subagents')
  assert.equal(timedOut.status, 504, JSON.stringify(timedOut.body))
  assert.equal(timedOut.body.error.code, 'E_TIMEOUT')
})

test('POST /sessions/:id/subagents/:childId/messages forwards the continuation exactly once', async () => {
  reset()
  await dev.upsertSession('s1')
  const requestId = '00000000-0000-4000-8000-0000000000c1'
  const r = await env.http('POST', '/api/v1/sessions/s1/subagents/child-1/messages', { body: { text: 'continue please', delivery: 'steer', clientMessageId: requestId } })
  assert.equal(r.status, 202, JSON.stringify(r.body))
  assert.equal(r.body.messageId, 'msg-1')
  assert.deepEqual(promptCalls, [{ sessionId: 's1', childId: 'child-1', text: 'continue please', delivery: 'steer', requestId }], 'one call: the client UUID is the durable request identity')
  // no clientMessageId => the device mints the identity; delivery defaults to queue
  promptCalls = []
  await dev.upsertSession('s2')
  const plain = await env.http('POST', '/api/v1/sessions/s2/subagents/child-1/messages', { body: { text: 'hi' } })
  assert.equal(plain.status, 202)
  assert.deepEqual(promptCalls, [{ sessionId: 's2', childId: 'child-1', text: 'hi', delivery: 'queue' }])
  // a non-UUID clientMessageId is not forced into requestId (the device would reject it as a malformed UUID)
  promptCalls = []
  await env.http('POST', '/api/v1/sessions/s1/subagents/child-1/messages', { body: { text: 'again', clientMessageId: 'not-a-uuid' } })
  assert.equal('requestId' in promptCalls[0]!, false)
})

test('POST .../messages: not-resumable is 409 and side-effecting failures are never retried', async () => {
  reset()
  await dev.upsertSession('s1')
  promptError = { code: 'E_SUBAGENT_NOT_RESUMABLE' }
  const r = await env.http('POST', '/api/v1/sessions/s1/subagents/child-1/messages', { body: { text: 'continue' } })
  assert.equal(r.status, 409, JSON.stringify(r.body))
  assert.equal(r.body.error.code, 'E_SUBAGENT_NOT_RESUMABLE')
  assert.equal(promptCalls.length, 1, 'a continuation is a side effect: exactly one attempt')
  // the other host code keeps its 503/not-retryable meaning
  reset()
  promptError = { code: 'E_SUBAGENT_UNAVAILABLE' }
  const unavailable = await env.http('POST', '/api/v1/sessions/s1/subagents/child-1/messages', { body: { text: 'continue' } })
  assert.equal(unavailable.status, 503)
  assert.equal(unavailable.body.error.code, 'E_SUBAGENT_UNAVAILABLE')
})

test('POST .../messages: validation and missing session/device are plain errors', async () => {
  reset()
  await dev.upsertSession('s1')
  assert.equal((await env.http('POST', '/api/v1/sessions/s1/subagents/child-1/messages', { body: { delivery: 'queue' } })).status, 400)
  assert.equal((await env.http('POST', '/api/v1/sessions/s1/subagents/child-1/messages', { body: { text: 'x', delivery: 'now' } })).status, 400)
  assert.equal((await env.http('POST', '/api/v1/sessions/nope/subagents/child-1/messages', { body: { text: 'x' } })).status, 404)
  assert.equal(promptCalls.length, 0)
})

test('device offline: both routes answer 503 E_DEVICE_OFFLINE (not a degraded empty list)', async () => {
  reset()
  await dev.upsertSession('s1')
  dev.close()
  await waitFor(() => !env.hub.isOnline(deviceId))
  try {
    const list = await env.http('GET', '/api/v1/sessions/s1/subagents')
    assert.equal(list.status, 503)
    assert.equal(list.body.error.code, 'E_DEVICE_OFFLINE')
    const prompt = await env.http('POST', '/api/v1/sessions/s1/subagents/child-1/messages', { body: { text: 'x' } })
    assert.equal(prompt.status, 503)
    assert.equal(prompt.body.error.code, 'E_DEVICE_OFFLINE')
    assert.equal(listCalls.length + promptCalls.length, 0, 'an offline device is never called')
  } finally {
    await dev.connect()
    await sleep(10)
  }
})
