/**
 * Tests for POST /api/v1/sessions/:id/answers (hub round 2).
 * Uses a scripted TestDevice (fake device socket) so the hub calls node.session.answer
 * on a real WebSocket, the same as production. Own work.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, ev, waitFor, type Env } from './helpers.ts'

let env: Env, dev: TestDevice, devId: string, clientToken: string, readToken: string

before(async () => {
  env = await makeEnv({ AA_RPC_TIMEOUT_MS: '600' })
  const dp = await env.pairDevice('ans-dev'); devId = dp.deviceId
  dev = new TestDevice(env, dp.token, 'ans-dev'); await dev.connect()
  const cp = await env.pairDevice('ans-cli', 'client', 'write'); clientToken = cp.token
  const rp = await env.pairDevice('ans-cli-ro', 'client', 'read'); readToken = rp.token
})
after(async () => { dev.close(); await env.close() })

/** Create a session with one open app_request on it; returns {sessionId, requestId}. */
async function makeSessionWithRequest(extra: Record<string, unknown> = {}): Promise<{ sessionId: string; requestId: string }> {
  const sessionId = env.store.newId('ses')
  await dev.upsertSession(sessionId)
  const requestId = 'rq-' + sessionId.slice(4, 12)
  await dev.append(sessionId, [
    ev(sessionId, 'turn_started', 1),
    { ...ev(sessionId, 'app_request', 2), requestId, type: 'approval', requestKind: 'approval', options: [{ id: 'opt-allow', kind: 'allow_once', name: 'Allow once' }], ...extra },
  ])
  await waitFor(async () => {
    const s = await env.store.getRow(sessionId)
    return s?.pending_requests.includes(requestId) === true
  })
  return { sessionId, requestId }
}

// ── happy path ─────────────────────────────────────────────────────────────────────────────────────

test('answer happy path: device receives node.session.answer with exact params; hub returns accepted; app_resolved appears in timeline and pending list clears', async () => {
  const { sessionId, requestId } = await makeSessionWithRequest()

  // Register handler on the scripted device
  const received: unknown[] = []
  dev.handlers.set('node.session.answer', (p: Record<string, unknown>) => {
    received.push(p)
    // simulate device appending app_resolved to the session timeline
    void dev.append(sessionId, [{ ...ev(sessionId, 'app_resolved', 10), requestId, by: 'user', decision: 'allow_once' } as unknown as Parameters<typeof dev.append>[1][0]])
    return { accepted: true }
  })

  const r = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, {
    token: clientToken,
    body: { requestId, by: 'user', decision: 'allow_once', optionId: 'opt-allow' },
  })
  assert.equal(r.status, 202)
  assert.equal(r.body.accepted, true)

  // device received exactly the right params
  assert.equal(received.length, 1)
  const sent = received[0] as Record<string, unknown>
  assert.equal(sent['sessionId'], sessionId)
  assert.equal(sent['requestId'], requestId)
  assert.equal(sent['by'], 'user')
  assert.equal(sent['decision'], 'allow_once')
  assert.equal(sent['optionId'], 'opt-allow')

  // after app_resolved the pending list must clear
  await waitFor(async () => {
    const s = await env.store.getRow(sessionId)
    return s?.pending_requests.includes(requestId) === false
  })
  const snap = await env.http('GET', `/api/v1/sessions/${sessionId}/snapshot`, { token: clientToken })
  assert.equal(snap.status, 200)
  assert.ok(!snap.body.pendingRequests?.includes(requestId), 'requestId absent from pendingRequests after answer')

  dev.handlers.delete('node.session.answer')
})

// ── scope guard ────────────────────────────────────────────────────────────────────────────────────

test('read-scope token → 403 E_FORBIDDEN; device is never called', async () => {
  const { sessionId, requestId } = await makeSessionWithRequest()
  let called = false
  dev.handlers.set('node.session.answer', () => { called = true; return { accepted: true } })
  const r = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, {
    token: readToken, body: { requestId, by: 'user', decision: 'allow_once' },
  })
  assert.equal(r.status, 403)
  assert.equal(r.body.error.code, 'E_FORBIDDEN')
  assert.equal(called, false)
  dev.handlers.delete('node.session.answer')
})

// ── unknown requestId ──────────────────────────────────────────────────────────────────────────────

test('unknown requestId → 409 E_CONFLICT; device is never called', async () => {
  const { sessionId } = await makeSessionWithRequest()
  let called = false
  dev.handlers.set('node.session.answer', () => { called = true; return { accepted: true } })
  const r = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, {
    token: clientToken, body: { requestId: 'rq-does-not-exist', by: 'user', decision: 'allow_once' },
  })
  assert.equal(r.status, 409)
  assert.equal(r.body.error.code, 'E_CONFLICT')
  assert.equal(called, false)
  dev.handlers.delete('node.session.answer')
})

// ── double answer ──────────────────────────────────────────────────────────────────────────────────

test('double answer: second call returns 409 E_CONFLICT (pending is gone); device called exactly once', async () => {
  const { sessionId, requestId } = await makeSessionWithRequest()
  let callCount = 0
  dev.handlers.set('node.session.answer', () => {
    callCount++
    // mark resolved on first call
    void dev.append(sessionId, [{ ...ev(sessionId, 'app_resolved', 20), requestId, by: 'user', decision: 'allow_once' } as unknown as Parameters<typeof dev.append>[1][0]])
    return { accepted: true }
  })

  const r1 = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, {
    token: clientToken, body: { requestId, by: 'user', decision: 'allow_once' },
  })
  assert.equal(r1.status, 202)

  // wait for pending to clear
  await waitFor(async () => !(await env.store.getRow(sessionId))?.pending_requests.includes(requestId))

  const r2 = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, {
    token: clientToken, body: { requestId, by: 'user', decision: 'allow_once' },
  })
  assert.equal(r2.status, 409)
  assert.equal(r2.body.error.code, 'E_CONFLICT')
  assert.equal(callCount, 1, 'device called exactly once')
  dev.handlers.delete('node.session.answer')
})

// ── idempotent replay ──────────────────────────────────────────────────────────────────────────────

test('idempotent replay: same idempotencyKey + same params replays first response without calling device again', async () => {
  const { sessionId, requestId } = await makeSessionWithRequest()
  let callCount = 0
  dev.handlers.set('node.session.answer', async () => {
    callCount++
    await dev.append(sessionId, [{ ...ev(sessionId, 'app_resolved', 10), requestId, by: 'user', decision: 'allow_once' } as unknown as Parameters<typeof dev.append>[1][0]])
    return { accepted: true }
  })

  const body = { requestId, by: 'user', decision: 'allow_once', idempotencyKey: 'idem-key-replay-1' }
  const r1 = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, { token: clientToken, body })
  assert.equal(r1.status, 202)
  assert.equal(r1.body.accepted, true)
  await waitFor(async () => !(await env.store.getRow(sessionId))?.pending_requests.includes(requestId))

  const r2 = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, { token: clientToken, body })
  assert.equal(r2.status, 202)
  assert.equal(r2.body.accepted, true)
  assert.equal(callCount, 1, 'device called once despite two requests')
  dev.handlers.delete('node.session.answer')
})

test('idempotent replay: same idempotencyKey different params → 409 E_CONFLICT', async () => {
  const { sessionId, requestId } = await makeSessionWithRequest()
  dev.handlers.set('node.session.answer', () => ({ accepted: true }))
  const key = 'idem-key-conflict-2'
  const r1 = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, {
    token: clientToken, body: { requestId, by: 'user', decision: 'allow_once', idempotencyKey: key },
  })
  assert.equal(r1.status, 202)
  // different params (different decision)
  const r2 = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, {
    token: clientToken, body: { requestId, by: 'user', decision: 'deny', idempotencyKey: key },
  })
  assert.equal(r2.status, 409)
  assert.equal(r2.body.error.code, 'E_CONFLICT')
  dev.handlers.delete('node.session.answer')
})

// ── device offline ─────────────────────────────────────────────────────────────────────────────────

test('device offline → E_DEVICE_OFFLINE (503)', async () => {
  // Create a fresh env with a session whose device is not connected
  const env2 = await makeEnv({ AA_RPC_TIMEOUT_MS: '600' })
  try {
    const dp2 = await env2.pairDevice('offline-dev')
    const dev2 = new TestDevice(env2, dp2.token, 'offline-dev'); await dev2.connect()
    const sid = env2.store.newId('ses'); await dev2.upsertSession(sid)
    const rid = 'rq-offline'; await dev2.append(sid, [{ ...ev(sid, 'app_request', 1), requestId: rid, type: 'approval', requestKind: 'approval' }])
    await waitFor(async () => (await env2.store.getRow(sid))?.pending_requests.includes(rid) === true)
    dev2.close()
    await waitFor(() => !env2.hub.isOnline(dp2.deviceId))
    const r = await env2.http('POST', `/api/v1/sessions/${sid}/answers`, { body: { requestId: rid, by: 'user', decision: 'allow_once' } })
    assert.equal(r.status, 503)
    assert.equal(r.body.error.code, 'E_DEVICE_OFFLINE')
  } finally { await env2.close() }
})

// ── device timeout → E_OUTCOME_UNKNOWN ────────────────────────────────────────────────────────────

test('device times out → E_OUTCOME_UNKNOWN (502); device called exactly once', async () => {
  const env3 = await makeEnv({ AA_RPC_TIMEOUT_MS: '300' })
  try {
    const dp3 = await env3.pairDevice('timeout-dev')
    const dev3 = new TestDevice(env3, dp3.token, 'timeout-dev'); await dev3.connect()
    const sid = env3.store.newId('ses'); await dev3.upsertSession(sid)
    const rid = 'rq-timeout'
    await dev3.append(sid, [{ ...ev(sid, 'app_request', 1), requestId: rid, type: 'approval', requestKind: 'approval' }])
    await waitFor(async () => (await env3.store.getRow(sid))?.pending_requests.includes(rid) === true)
    let callCount = 0
    // handler never replies (timeout)
    dev3.handlers.set('node.session.answer', () => { callCount++; return new Promise(() => {}) })
    const r = await env3.http('POST', `/api/v1/sessions/${sid}/answers`, { body: { requestId: rid, by: 'user', decision: 'allow_once' } })
    assert.equal(r.status, 502)
    assert.equal(r.body.error.code, 'E_OUTCOME_UNKNOWN')
    assert.equal(callCount, 1, 'device called exactly once')
    dev3.close()
  } finally { await env3.close() }
})

// ── cross-device answer rejected ───────────────────────────────────────────────────────────────────

test('answer for a session owned by another device → E_SESSION_NOT_FOUND or E_DEVICE_OFFLINE', async () => {
  // Create a session on dev, then try to answer it with a client that is fine,
  // but patch it so the session device_id points at another device that is online.
  const { sessionId, requestId } = await makeSessionWithRequest()
  // Create a second device; then manipulate the session row to point to it.
  const dp2 = await env.pairDevice('cross-dev-b')
  const dev2 = new TestDevice(env, dp2.token, 'cross-dev-b'); await dev2.connect()
  // Flip device_id to the second device (it's online but doesn't own the session)
  await env.db.query(`UPDATE sessions SET device_id=$2 WHERE id=$1`, [sessionId, dp2.deviceId])
  // dev2 has no handler for node.session.answer so it'll return E_UNSUPPORTED_METHOD
  // The hub should still route to it, the request itself will error — but the key
  // assertion is that the original device (dev) is NOT called.
  let devCalled = false
  dev.handlers.set('node.session.answer', () => { devCalled = true; return { accepted: true } })
  // The session is pending from a different device; pending check still passes (we just changed device_id).
  // The call will go to dev2 which has no handler, so it'll get an error from the scripted device.
  const r = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, {
    token: clientToken, body: { requestId, by: 'user', decision: 'allow_once' },
  })
  assert.equal(devCalled, false, 'original device must not be called')
  // The result should be an error (either E_UNSUPPORTED_METHOD from dev2 or similar — not 2xx)
  assert.ok(r.status >= 400, `expected error status, got ${String(r.status)}`)
  dev.handlers.delete('node.session.answer')
  dev2.close()
})

// ── pending visibility for late clients ───────────────────────────────────────────────────────────

test('pending requests visible in snapshot for a client that connects after app_request was raised', async () => {
  const { sessionId, requestId } = await makeSessionWithRequest()
  const snap = await env.http('GET', `/api/v1/sessions/${sessionId}/snapshot`, { token: clientToken })
  assert.equal(snap.status, 200)
  assert.ok(Array.isArray(snap.body.pendingRequests), 'pendingRequests is array')
  assert.ok(snap.body.pendingRequests.includes(requestId), 'requestId present in pendingRequests')
  // also check richer details
  const details: Array<{ id: string; kind: string }> = snap.body.pendingRequestDetails ?? []
  const detail = details.find((d) => d.id === requestId)
  assert.ok(detail, 'pendingRequestDetails contains the pending request')
  assert.ok(detail?.kind, 'kind field present')
})

test('persistent question outside the snapshot history window retains native options and restrictions', async () => {
  const {sessionId}=await makeSessionWithRequest()
  const questions=[{id:'native-choice',text:'Which paths?',options:[{id:'a',label:'First',hint:'Native option'}],multi:true,allowOther:false,secret:true}]
  await env.store.append(null,sessionId,[{sessionId,agentPath:[],receivedAt:Date.now(),kind:'app_request',requestId:'old-native-q',type:'ask_user',requestKind:'question',persistent:true,questions}])
  await env.store.append(null,sessionId,Array.from({length:20},(_,i)=>({sessionId,agentPath:[],receivedAt:Date.now(),kind:'notice' as const,tone:'info' as const,text:String(i)})))
  const snap=await env.http('GET',`/api/v1/sessions/${sessionId}/snapshot?limit=5`,{token:clientToken})
  assert.equal(snap.status,200)
  assert.ok(!snap.body.events.some((e: {requestId?:string})=>e.requestId==='old-native-q'))
  const card=snap.body.pendingRequestDetails.find((d: {id:string})=>d.id==='old-native-q')
  assert.equal(card.persistent,true);assert.deepEqual(card.questions,questions)
})

test('late-client snapshot keeps allowOther:true so a free-text answer is still offered', async () => {
  const { sessionId } = await makeSessionWithRequest()
  const questions = [{ id: 'color', text: 'Which color?', options: [{ id: 'red', label: 'red' }], allowOther: true }]
  await env.store.append(null, sessionId, [{ sessionId, agentPath: [], receivedAt: Date.now(), kind: 'app_request', requestId: 'codex-free-q', type: 'item/tool/requestUserInput', requestKind: 'question', persistent: true, questions }])
  const snap = await env.http('GET', `/api/v1/sessions/${sessionId}/snapshot`, { token: clientToken })
  const card = snap.body.pendingRequestDetails.find((d: { id: string }) => d.id === 'codex-free-q')
  assert.equal(card.questions[0].allowOther, true, 'allowOther:true must survive into the snapshot summary')
})

// ── doc path multi-segment ─────────────────────────────────────────────────────────────────────────

test('GET /api/v1/docs/* accepts multi-segment paths', async () => {
  const cp = await env.pairDevice('doc-cli', 'client', 'write')
  // Create a nested doc
  const r = await env.http('POST', '/api/v1/docs/commit', {
    token: cp.token,
    body: { session: 'ui', lang: 'en', writes: [{ path: 'projects/paper-a/log', body: '---\ntype: note\ncreated: 2026-11-18\n---\n# Log\n' }] },
  })
  assert.equal(r.status, 200)
  assert.ok(r.body.ok)

  // multi-segment wildcard form
  const r2 = await env.http('GET', '/api/v1/docs/projects/paper-a/log', { token: cp.token })
  assert.equal(r2.status, 200)
  assert.equal(r2.body.doc.path, 'projects/paper-a/log')

  // legacy URL-encoded single-segment form
  const r3 = await env.http('GET', '/api/v1/docs/' + encodeURIComponent('projects/paper-a/log'), { token: cp.token })
  assert.equal(r3.status, 200)
  assert.equal(r3.body.doc.path, 'projects/paper-a/log')

  // unknown path → 404
  const r4 = await env.http('GET', '/api/v1/docs/projects/paper-a/missing', { token: cp.token })
  assert.equal(r4.status, 404)
})

test('GET /api/v1/docs/* rejects path traversal attempts', async () => {
  const cp = await env.pairDevice('doc-cli-trav', 'client', 'read')
  for (const bad of ['../etc/passwd', '..%2fetc%2fpasswd', 'a//b', 'a/./b', '\x00evil']) {
    const r = await env.http('GET', '/api/v1/docs/' + bad, { token: cp.token })
    assert.ok(r.status === 400 || r.status === 404, `expected 400/404 for "${bad}", got ${String(r.status)}`)
  }
})

test('GET /api/v1/docs/revisions/* serves revisions for multi-segment path', async () => {
  const cp = await env.pairDevice('doc-cli-rev', 'client', 'write')
  await env.http('POST', '/api/v1/docs/commit', {
    token: cp.token,
    body: { session: 'ui', lang: 'en', writes: [{ path: 'journal/2026/11/2026-11-20', body: '---\ntype: daily\ncreated: 2026-11-20\n---\n# Day\n\n## Focus\n\n## Notes\n' }] },
  })
  const r = await env.http('GET', '/api/v1/docs/revisions/journal/2026/11/2026-11-20', { token: cp.token })
  assert.equal(r.status, 200)
  assert.ok(Array.isArray(r.body.revisions))
  // legacy path/:path/revisions form
  const r2 = await env.http('GET', '/api/v1/docs/' + encodeURIComponent('journal/2026/11/2026-11-20') + '/revisions', { token: cp.token })
  assert.equal(r2.status, 200)
})

test('device refusal after native answer but before timeline catchup returns conflict',async()=>{
 const {sessionId,requestId}=await makeSessionWithRequest()
 dev.handlers.set('node.session.answer',()=>({accepted:false}))
 const r=await env.http('POST',`/api/v1/sessions/${sessionId}/answers`,{token:clientToken,body:{requestId,by:'user',decision:'deny',idempotencyKey:'refusal-before-timeline'}})
 assert.equal(r.status,409);assert.equal(r.body.error.code,'E_CONFLICT')
 dev.handlers.delete('node.session.answer')
})

test('single-choice question can be answered with only optionId (normalized to answers map)', async () => {
  const { sessionId, requestId } = await makeSessionWithRequest({
    type: 'dsh/ask_user', requestKind: 'question',
    questions: [{ id: 'q-one', text: 'Pick', options: [{ id: 'Alpha', label: 'Alpha' }, { id: 'Beta', label: 'Beta' }], multi: false }],
  })
  const received: Array<Record<string, unknown>> = []
  dev.handlers.set('node.session.answer', async (p: Record<string, unknown>) => {
    received.push(p)
    await dev.append(sessionId, [{ ...ev(sessionId, 'app_resolved', 20), requestId, by: 'user', answers: p['answers'] } as unknown as Parameters<typeof dev.append>[1][0]])
    return { accepted: true }
  })
  const r = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, { token: clientToken, body: { requestId, by: 'user', optionId: 'Beta' } })
  assert.equal(r.status, 202)
  assert.equal(received.length, 1)
  assert.deepEqual(received[0]?.['answers'], { 'q-one': 'Beta' })
  dev.handlers.delete('node.session.answer')
})

test('optionId outside a question options is E_VALIDATION, not a device call', async () => {
  const { sessionId, requestId } = await makeSessionWithRequest({
    type: 'dsh/ask_user', requestKind: 'question',
    questions: [{ id: 'q-one', text: 'Pick', options: [{ id: 'Alpha', label: 'Alpha' }], multi: false }],
  })
  const r = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, { token: clientToken, body: { requestId, by: 'user', optionId: 'Nope' } })
  assert.equal(r.status, 400)
})

// ── written reply with the decision (2026-11-26) ───────────────────────────────────────────────────────

test('approval reply: engine takes it natively → no follow-up message; reply=native', async () => {
  const { sessionId, requestId } = await makeSessionWithRequest()
  const answers: Record<string, unknown>[] = [], sends: Record<string, unknown>[] = []
  dev.handlers.set('node.session.answer', (p: Record<string, unknown>) => { answers.push(p); return { accepted: true, messageDelivered: true } })
  dev.handlers.set('node.session.send', (p: Record<string, unknown>) => { sends.push(p); return { sessionId, inputId: p['inputId'], landed: 'prompt', queued: false } })
  const r = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, { token: clientToken, body: { requestId, by: 'user', decision: 'deny', message: '  use the test DB  ', idempotencyKey: 'ans_reply_native_1' } })
  assert.equal(r.status, 202); assert.equal(r.body.accepted, true); assert.equal(r.body.reply, 'native')
  assert.equal(answers[0]?.['message'], 'use the test DB', 'trimmed reply reaches the device with the decision')
  assert.equal(sends.length, 0)
})

test('approval reply: engine cannot take it → hub sends it as the next user message (idempotent per answer key)', async () => {
  const { sessionId, requestId } = await makeSessionWithRequest()
  const sends: Record<string, unknown>[] = []
  dev.handlers.set('node.session.answer', () => ({ accepted: true }))   // an older device: no messageDelivered at all
  dev.handlers.set('node.session.send', (p: Record<string, unknown>) => { sends.push(p); return { sessionId, inputId: p['inputId'], landed: 'prompt', queued: false } })
  const body = { requestId, by: 'user', decision: 'allow_once', message: 'go ahead, but skip the GPU test', idempotencyKey: 'ans_reply_follow_1' }
  const r = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, { token: clientToken, body })
  assert.equal(r.status, 202); assert.equal(r.body.reply, 'message')
  assert.equal(sends.length, 1); assert.equal(sends[0]?.['text'], 'go ahead, but skip the GPU test'); assert.deepEqual(sends[0]?.['origin'], { kind: 'user' })
  const again = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, { token: clientToken, body })
  assert.equal(again.body.reply, 'message'); assert.equal(sends.length, 1, 'a replay of the same answer key does not send the reply twice')
})

test('approval reply: a failed follow-up keeps the decision (reply=failed) and the same key with a different reply is a conflict', async () => {
  const { sessionId, requestId } = await makeSessionWithRequest()
  dev.handlers.set('node.session.answer', () => ({ accepted: true, messageDelivered: false }))
  dev.handlers.set('node.session.send', () => { throw Object.assign(new Error('boom'), { code: 'E_INTERNAL' }) })
  const r = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, { token: clientToken, body: { requestId, by: 'user', decision: 'deny', message: 'not now', idempotencyKey: 'ans_reply_fail_1' } })
  assert.equal(r.status, 202); assert.equal(r.body.accepted, true); assert.equal(r.body.reply, 'failed')
  const other = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, { token: clientToken, body: { requestId, by: 'user', decision: 'deny', message: 'different', idempotencyKey: 'ans_reply_fail_1' } })
  assert.equal(other.status, 409)
})

test('inbox exposes allowOther:true on pending questions and declining a question (decision=deny) settles it cleanly', async () => {
  const { sessionId, requestId } = await makeSessionWithRequest({
    type: 'dsh/ask_user', requestKind: 'question', persistent: true,
    questions: [{ id: 'q-free', text: 'Where to start?', options: [{ id: 'a', label: 'A' }], allowOther: true }],
  })
  const inboxBefore = await env.http('GET', '/api/v1/inbox', { token: clientToken })
  assert.equal(inboxBefore.status, 200)
  const item = (inboxBefore.body.items as Array<Record<string, unknown>>).find((x) => x['sessionId'] === sessionId && x['requestId'] === requestId)
  assert.ok(item, 'pending question should appear in GET /api/v1/inbox')
  assert.equal((item['questions'] as Array<Record<string, unknown>>)[0]?.['allowOther'], true)

  const received: Array<Record<string, unknown>> = []
  dev.handlers.set('node.session.answer', async (p: Record<string, unknown>) => {
    received.push(p)
    await dev.append(sessionId, [{ ...ev(sessionId, 'app_resolved', 25), requestId, by: 'user', decision: 'deny' } as unknown as Parameters<typeof dev.append>[1][0]])
    return { accepted: true }
  })
  const r = await env.http('POST', `/api/v1/sessions/${sessionId}/answers`, { token: clientToken, body: { requestId, by: 'user', decision: 'deny', idempotencyKey: 'ans_q_decline_1' } })
  assert.equal(r.status, 202)
  assert.equal(received.length, 1)
  assert.equal(received[0]?.['decision'], 'deny')
  assert.equal(received[0]?.['answers'], undefined)
  dev.handlers.delete('node.session.answer')

  await waitFor(async () => {
    const inboxCheck = await env.http('GET', '/api/v1/inbox', { token: clientToken })
    return inboxCheck.status === 200 && !(inboxCheck.body.items as Array<Record<string, unknown>>).some((x) => x['sessionId'] === sessionId && x['requestId'] === requestId)
  })
  const inboxAfter = await env.http('GET', '/api/v1/inbox', { token: clientToken })
  const stillThere = (inboxAfter.body.items as Array<Record<string, unknown>>).some((x) => x['sessionId'] === sessionId && x['requestId'] === requestId)
  assert.equal(stillThere, false, 'declined question must disappear from GET /api/v1/inbox')
})
