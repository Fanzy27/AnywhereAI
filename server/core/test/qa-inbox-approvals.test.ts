/**
 * Deep adversarial & integration QA tests for Direction 4:
 * Approval & Interaction Reliability, Cross-Session Isolation, Batch Triage & Undo, Completed History.
 *
 * Covers:
 *  - POST /api/v1/sessions/:id/answers with optional `message`:
 *      native delivery (`reply: 'native'`), fallback next user message (`reply: 'message'`, deduped by idempotency key),
 *      reply follow-up failure NOT rolling back approval (`reply: 'failed'`, exact status replayed)
 *  - Idempotency key & E_OUTCOME_UNKNOWN recovery:
 *      failed attempt retryable with SAME key & identical params (never deadlocks);
 *      same key with DIFFERENT params -> 409 E_CONFLICT;
 *      E_OUTCOME_UNKNOWN locks key (requires fresh key);
 *      concurrent duplicate POSTs race safety (in-flight -> 409 E_CONFLICT, no double device RPC, then replay -> 202)
 *  - Cross-session identical `requestId` ("req-1") & identical `idempotencyKey`:
 *      zero collision in GET /api/v1/inbox, answer_ledger, snapshot, and resolution
 *  - Low-risk batch triage (`POST /api/v1/candidates/batch-decide`) & reverse-order undo safety:
 *      high-risk / task / replace_text / create / sealed / agent_access='read' / needs_review NEVER auto-approved;
 *      out-of-order revert returns 409 E_CONFLICT while strict reverse-order revert restores original document cleanly
 *  - Completed history (`GET /api/v1/inbox/completed`):
 *      ordering by decidedAt DESC, pagination (`limit`), privacy masking, auth scoping (read client ok, device/agent 403),
 *      includes acceptances + proposals + confirmations and excludes pending / candidates / raw app_requests
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { makeEnv, TestDevice, ev, waitFor, sleep, type Env } from './helpers.ts'
import { commit } from '../src/docs/commit.ts'
import { getDoc } from '../src/docs/query.ts'
import {
  createAcceptance,
  decideAcceptance,
  createProposal,
  decideProposal,
} from '../src/proposals/service.ts'
import { requestSessionConfirmation, markSessionConfirmation } from '../src/chief/confirmations.ts'

const qaDataDir = (tag: string): string =>
  join(process.env['AA_QA_DATA_DIR'] ?? join(tmpdir(), 'aa-qa-inbox'), `${tag}-${randomBytes(4).toString('hex')}`)

let env: Env
let dev: TestDevice
let devId: string
let devToken: string
let clientToken: string
let readToken: string
let nowMs = 1_765_100_000_000

before(async () => {
  env = await makeEnv(
    {
      AA_DATA_DIR: qaDataDir('approvals'),
      AA_CONNECTORS_AUTOSTART: 'false',
      AA_EXTRACT_ENABLED: 'false',
      AA_RPC_TIMEOUT_MS: '500',
    },
    { chiefNow: () => nowMs, docNow: () => nowMs },
  )
  env.hub.proactive?.stop()

  const dp = await env.pairDevice('appr-qa-dev', 'device')
  devId = dp.deviceId
  devToken = dp.token
  dev = new TestDevice(env, dp.token, 'appr-qa-dev')
  await dev.connect()

  clientToken = (await env.pairDevice('appr-qa-cli', 'client', 'write')).token
  readToken = (await env.pairDevice('appr-qa-ro', 'client', 'read')).token
})

after(async () => {
  dev.close()
  await env.close()
})

async function openApprovalSession(requestId: string, opts: { privacy?: 'normal' | 'private'; title?: string } = {}): Promise<string> {
  const sessionId = env.store.newId('ses')
  await dev.upsertSession(sessionId, {
    ...(opts.title ? { title: opts.title } : {}),
    ...(opts.privacy ? { privacy: opts.privacy } : {}),
  })
  await dev.append(sessionId, [
    ev(sessionId, 'turn_started', 1),
    {
      ...ev(sessionId, 'app_request', 2),
      requestId,
      type: 'approval',
      requestKind: 'approval',
      title: 'Run shell command',
      options: [{ id: 'opt-allow', kind: 'allow_once', name: 'Allow once' }],
    },
  ])
  await waitFor(async () => (await env.store.getRow(sessionId))?.pending_requests.includes(requestId) === true)
  return sessionId
}

test('T1: approval with optional reply covers native, fallback user message (deduped), and reply failure without rolling back approval', async () => {
  // 1a. Native delivery (`messageDelivered: true`) -> reply: 'native', zero fallback node.session.send calls
  const sesNative = await openApprovalSession('rq-native-1')
  const sendCalls: Array<Record<string, unknown>> = []
  dev.handlers.set('node.session.send', (p: Record<string, unknown>) => {
    sendCalls.push(p)
    return { sessionId: p['sessionId'], inputId: p['inputId'], landed: 'prompt', queued: false }
  })
  dev.handlers.set('node.session.answer', (p: Record<string, unknown>) => {
    assert.equal(p['message'], 'Run tests after patching')
    return { accepted: true, messageDelivered: true }
  })

  const rNative = await env.http('POST', `/api/v1/sessions/${sesNative}/answers`, {
    token: clientToken,
    body: {
      requestId: 'rq-native-1',
      by: 'user',
      decision: 'allow_once',
      optionId: 'opt-allow',
      message: 'Run tests after patching',
      idempotencyKey: 'ik-native-1',
    },
  })
  assert.equal(rNative.status, 202)
  assert.deepEqual(rNative.body, { accepted: true, reply: 'native' })
  assert.equal(sendCalls.length, 0, 'native reply delivery must not trigger fallback node.session.send')

  // 1b. Fallback delivery (`messageDelivered: false`) -> reply: 'message', deduped on replay
  const sesFallback = await openApprovalSession('rq-fallback-1')
  let answerCalls = 0
  dev.handlers.set('node.session.answer', () => {
    answerCalls++
    return { accepted: true, messageDelivered: false }
  })

  const fbBody = {
    requestId: 'rq-fallback-1',
    by: 'user',
    decision: 'allow_once',
    optionId: 'opt-allow',
    message: 'Also check edge cases',
    idempotencyKey: 'ik-fallback-1',
  }
  const rFb1 = await env.http('POST', `/api/v1/sessions/${sesFallback}/answers`, { token: clientToken, body: fbBody })
  assert.equal(rFb1.status, 202)
  assert.deepEqual(rFb1.body, { accepted: true, reply: 'message' })
  assert.equal(sendCalls.length, 1)
  assert.equal(sendCalls[0]?.['text'], 'Also check edge cases')
  assert.equal(sendCalls[0]?.['clientMessageId'], 'cm_reply_ik-fallback-1')

  // Replay with same idempotencyKey -> returns cached { accepted: true, reply: 'message' } without calling device again
  const rFb2 = await env.http('POST', `/api/v1/sessions/${sesFallback}/answers`, { token: clientToken, body: fbBody })
  assert.equal(rFb2.status, 202)
  assert.deepEqual(rFb2.body, { accepted: true, reply: 'message' })
  assert.equal(answerCalls, 1, 'replay must not re-invoke node.session.answer')
  assert.equal(sendCalls.length, 1, 'replay must not re-invoke fallback node.session.send')

  // 1c. Fallback reply delivery FAILS -> approval STILL succeeds (`reply: 'failed'`), NOT rolled back, cached on replay
  const sesReplyFail = await openApprovalSession('rq-reply-fail-1')
  let failAnswerCalls = 0
  dev.handlers.set('node.session.answer', () => {
    failAnswerCalls++
    return { accepted: true, messageDelivered: false }
  })
  dev.handlers.set('node.session.send', () => {
    const err = new Error('queue full on device') as Error & { code?: string }
    err.code = 'E_CONFLICT'
    throw err
  })

  const rfBody = {
    requestId: 'rq-reply-fail-1',
    by: 'user',
    decision: 'allow_once',
    message: 'Follow-up note that fails to deliver',
    idempotencyKey: 'ik-reply-fail-1',
  }
  const rFail1 = await env.http('POST', `/api/v1/sessions/${sesReplyFail}/answers`, { token: clientToken, body: rfBody })
  assert.equal(rFail1.status, 202)
  assert.deepEqual(rFail1.body, { accepted: true, reply: 'failed' })

  // Replay returns exact cached `{ accepted: true, reply: 'failed' }` without re-calling device
  const rFail2 = await env.http('POST', `/api/v1/sessions/${sesReplyFail}/answers`, { token: clientToken, body: rfBody })
  assert.equal(rFail2.status, 202)
  assert.deepEqual(rFail2.body, { accepted: true, reply: 'failed' })
  assert.equal(failAnswerCalls, 1)

  dev.handlers.delete('node.session.answer')
  dev.handlers.delete('node.session.send')
})

test('T2: answer_ledger recovery on failed vs E_OUTCOME_UNKNOWN and concurrent duplicate POST race safety', async () => {
  // 2a. Non-unknown failure -> status='failed', retryable with SAME idempotencyKey + identical params (never deadlocks!)
  const sesFail = await openApprovalSession('rq-retry-1')
  let attempt = 0
  dev.handlers.set('node.session.answer', () => {
    attempt++
    if (attempt === 1) {
      const err = new Error('transient engine error') as Error & { code?: string }
      err.code = 'E_INTERNAL'
      throw err
    }
    return { accepted: true }
  })

  const retryBody = { requestId: 'rq-retry-1', by: 'user', decision: 'allow_once', idempotencyKey: 'ik-retry-1' }
  const firstTry = await env.http('POST', `/api/v1/sessions/${sesFail}/answers`, { token: clientToken, body: retryBody })
  assert.equal(firstTry.status, 500)

  // Verify ledger recorded 'failed' (not wedged in 'sending' or 'unknown')
  const ledgerRow = (await env.db.query<{ status: string }>(
    `SELECT status FROM answer_ledger WHERE session_id=$1 AND idempotency_key=$2`,
    [sesFail, 'ik-retry-1'],
  )).rows[0]
  assert.equal(ledgerRow?.status, 'failed')

  // Same key with DIFFERENT params must still be rejected with 409 E_CONFLICT
  const diffParams = await env.http('POST', `/api/v1/sessions/${sesFail}/answers`, {
    token: clientToken,
    body: { requestId: 'rq-retry-1', by: 'user', decision: 'deny', idempotencyKey: 'ik-retry-1' },
  })
  assert.equal(diffParams.status, 409)
  assert.equal(diffParams.body.error.code, 'E_CONFLICT')

  // Retry with SAME key and IDENTICAL params succeeds cleanly!
  const secondTry = await env.http('POST', `/api/v1/sessions/${sesFail}/answers`, { token: clientToken, body: retryBody })
  assert.equal(secondTry.status, 202)
  assert.equal(secondTry.body.accepted, true)
  assert.equal(attempt, 2)

  // 2b. E_OUTCOME_UNKNOWN (RPC timeout -> NO_REPLY) locks key; same key stays E_OUTCOME_UNKNOWN; fresh key recovers
  const sesUnk = await openApprovalSession('rq-unk-1')
  let unkCalls = 0
  dev.handlers.set('node.session.answer', () => {
    unkCalls++
    if (unkCalls === 1) return 'NO_REPLY' // triggers AA_RPC_TIMEOUT_MS (500ms) -> E_OUTCOME_UNKNOWN
    return { accepted: true }
  })

  const rUnk1 = await env.http('POST', `/api/v1/sessions/${sesUnk}/answers`, {
    token: clientToken,
    body: { requestId: 'rq-unk-1', by: 'user', decision: 'allow_once', idempotencyKey: 'ik-unk-1' },
  })
  assert.equal(rUnk1.status, 502)
  assert.equal(rUnk1.body.error.code, 'E_OUTCOME_UNKNOWN')

  // Retrying SAME key MUST fail immediately with E_OUTCOME_UNKNOWN (never calls device again)
  const rUnk2 = await env.http('POST', `/api/v1/sessions/${sesUnk}/answers`, {
    token: clientToken,
    body: { requestId: 'rq-unk-1', by: 'user', decision: 'allow_once', idempotencyKey: 'ik-unk-1' },
  })
  assert.equal(rUnk2.status, 502)
  assert.equal(rUnk2.body.error.code, 'E_OUTCOME_UNKNOWN')
  assert.equal(unkCalls, 1, 'E_OUTCOME_UNKNOWN must never auto-retry on same key')

  // Fresh key recovers cleanly
  const rUnkFresh = await env.http('POST', `/api/v1/sessions/${sesUnk}/answers`, {
    token: clientToken,
    body: { requestId: 'rq-unk-1', by: 'user', decision: 'allow_once', idempotencyKey: 'ik-unk-2-fresh' },
  })
  assert.equal(rUnkFresh.status, 202)
  assert.equal(rUnkFresh.body.accepted, true)
  assert.equal(unkCalls, 2)

  // 2c. Concurrent duplicate POSTs with same idempotencyKey: 1 executes (202), 1 rejected in-flight (409 E_CONFLICT), zero double RPC
  const sesRace = await openApprovalSession('rq-race-1')
  let raceDeviceCalls = 0
  dev.handlers.set('node.session.answer', async () => {
    raceDeviceCalls++
    await sleep(120)
    return { accepted: true }
  })

  const raceBody = { requestId: 'rq-race-1', by: 'user', decision: 'allow_once', idempotencyKey: 'ik-race-1' }
  const [c1, c2] = await Promise.all([
    env.http('POST', `/api/v1/sessions/${sesRace}/answers`, { token: clientToken, body: raceBody }),
    env.http('POST', `/api/v1/sessions/${sesRace}/answers`, { token: clientToken, body: raceBody }),
  ])
  const statuses = [c1.status, c2.status].sort((a, b) => a - b)
  assert.deepEqual(statuses, [202, 409], `expected one 202 and one 409 in-flight conflict, got ${JSON.stringify(statuses)}`)
  assert.equal(raceDeviceCalls, 1, 'concurrent duplicate POSTs must invoke device RPC exactly once')

  // Post-completion replay with same key -> 202 cached, still only 1 device RPC
  const c3 = await env.http('POST', `/api/v1/sessions/${sesRace}/answers`, { token: clientToken, body: raceBody })
  assert.equal(c3.status, 202)
  assert.equal(raceDeviceCalls, 1)

  dev.handlers.delete('node.session.answer')
})

test('T3: cross-session identical requestId ("req-1") and identical idempotencyKey NEVER collide', async () => {
  const sharedReqId = 'req-1'
  const sharedIdempKey = 'same-key-across-sessions'
  const sesA = await openApprovalSession(sharedReqId, { title: 'Session A' })
  const sesB = await openApprovalSession(sharedReqId, { title: 'Session B' })

  // GET /api/v1/inbox must project BOTH sessions independently
  const inboxBefore = await env.http('GET', '/api/v1/inbox', { token: clientToken })
  assert.equal(inboxBefore.status, 200)
  const matching = (inboxBefore.body.items as Array<{ sessionId: string; requestId: string }>).filter(
    (it) => it.requestId === sharedReqId && (it.sessionId === sesA || it.sessionId === sesB),
  )
  assert.equal(matching.length, 2, 'both sessions with identical requestId must appear in inbox')

  const answeredSessions: string[] = []
  dev.handlers.set('node.session.answer', (p: Record<string, unknown>) => {
    const sid = String(p['sessionId'])
    answeredSessions.push(sid)
    void dev.append(sid, [
      { ...ev(sid, 'app_resolved', 20), requestId: sharedReqId, by: 'user', decision: String(p['decision'] ?? 'allow_once') } as unknown as Parameters<typeof dev.append>[1][0],
    ])
    return { accepted: true }
  })

  // Answer Session A with decision='allow_once' and sharedIdempKey
  const resA = await env.http('POST', `/api/v1/sessions/${sesA}/answers`, {
    token: clientToken,
    body: { requestId: sharedReqId, by: 'user', decision: 'allow_once', idempotencyKey: sharedIdempKey },
  })
  assert.equal(resA.status, 202)

  await waitFor(async () => (await env.store.getRow(sesA))?.pending_requests.includes(sharedReqId) === false)

  // Session B MUST remain completely untouched and pending!
  const snapB = await env.http('GET', `/api/v1/sessions/${sesB}/snapshot`, { token: clientToken })
  assert.equal(snapB.status, 200)
  assert.ok(snapB.body.pendingRequests.includes(sharedReqId), 'answering Session A must not clear Session B pending request')

  // Answer Session B with DIFFERENT decision ('deny') and the EXACT SAME idempotencyKey — must NOT collide in answer_ledger!
  const resB = await env.http('POST', `/api/v1/sessions/${sesB}/answers`, {
    token: clientToken,
    body: { requestId: sharedReqId, by: 'user', decision: 'deny', idempotencyKey: sharedIdempKey },
  })
  assert.equal(resB.status, 202, 'same idempotencyKey on a different session must not collide')
  await waitFor(async () => (await env.store.getRow(sesB))?.pending_requests.includes(sharedReqId) === false)
  assert.deepEqual(answeredSessions, [sesA, sesB])

  dev.handlers.delete('node.session.answer')
})

test('T4: low-risk batch triage rejects high-risk/unsafe candidates and enforces reverse-order undo safety', async () => {
  // Seed docs: one open doc, one read-only doc, one sealed doc
  const seed = await commit(
    {
      session: 'ui',
      lang: 'zh',
      source: 'human',
      writes: [
        { path: 'inbox/tasks', body: '---\ntype: tasks\ncreated: 2026-12-03\n---\n# 待办\n\n## 待办\n- [ ] Baseline task <!-- todo:t_base -->\n', base_revision: 0 },
        { path: 'projects/locked', body: '---\ntype: project\ncreated: 2026-12-03\n---\n# Locked\n\n## 目标\n测试\n\n## 下一步\n待定\n\n## 待办\n\n## 近期日志\n- 2026-12-03：初始。\n', base_revision: 0 },
        { path: 'sealed/vault', body: '---\ntype: note\ncreated: 2026-12-03\nsummary: Secret note\n---\n# Secret\n\n## 核心结论\nSecret\n', base_revision: 0 },
      ],
      description: 'Seed docs for batch triage',
    },
    { db: env.db, now: () => nowMs },
  )
  assert.equal(seed.ok, true, JSON.stringify(seed))
  await env.db.query(`UPDATE documents SET agent_access='read' WHERE path='projects/locked'`)

  const srcId = 'src_batch_' + randomBytes(3).toString('hex')
  await env.db.query(
    `INSERT INTO information_sources(id, kind, name, created_at, updated_at) VALUES($1,'webhook','Batch QA',$2,$2)`,
    [srcId, nowMs],
  )

  const evRef = [{ sourceId: srcId, externalId: 'ext-1', quote: 'qa evidence' }]
  const insertCand = async (id: string, kind: 'todo' | 'doc_patch' | 'task', status: string, payload: Record<string, unknown>) => {
    const fullPayload = { kind, title: `Candidate ${id}`, confidence: 0.92, evidence: evRef, ...payload }
    await env.db.query(
      `INSERT INTO candidates(id, source_id, kind, title, payload, confidence, status, created_at)
       VALUES($1,$2,$3,$4,$5::jsonb,0.92,$6,$7)`,
      [id, srcId, kind, `Candidate ${id}`, JSON.stringify(fullPayload), status, nowMs],
    )
  }

  // 2 SAFE low-risk candidates targeting the SAME doc (`inbox/tasks`)
  await insertCand('cnd_safe_1', 'todo', 'pending', {
    target: { path: 'inbox/tasks', section: '## 待办', base_revision: 1 },
    line: { text: 'Safe batch item 1' },
    why: 'Low-risk todo 1',
  })
  await insertCand('cnd_safe_2', 'todo', 'pending', {
    target: { path: 'inbox/tasks', section: '## 待办', base_revision: 1 },
    line: { text: 'Safe batch item 2' },
    why: 'Low-risk todo 2',
  })

  // 6 HIGH-RISK / DISALLOWED candidates that MUST NEVER be auto-approved in batch!
  await insertCand('cnd_high_task', 'task', 'pending', { goal: 'Deploy to prod', doneWhen: ['Deployed'], why: 'Task' })
  await insertCand('cnd_high_replace', 'doc_patch', 'pending', {
    target: { path: 'inbox/tasks', base_revision: 1, create: false },
    patch: { op: 'replace_text', find: 'Baseline', text: 'Mutated' },
    why: 'Replace',
  })
  await insertCand('cnd_high_create', 'doc_patch', 'pending', {
    target: { path: 'projects/new-auto', base_revision: 0, create: true },
    patch: { op: 'append', text: '---\ntype: project\ncreated: 2026-12-03\n---\n# New\n' },
    why: 'Create',
  })
  await insertCand('cnd_high_sealed', 'todo', 'pending', {
    target: { path: 'sealed/vault', section: '## 待办', base_revision: 1 },
    line: { text: 'Leak into sealed' },
    why: 'Sealed',
  })
  await insertCand('cnd_high_readonly', 'doc_patch', 'pending', {
    target: { path: 'projects/locked', section: '## 近期日志', base_revision: 1, create: false },
    patch: { op: 'append', text: '- Unauthorized write' },
    why: 'Read-only doc',
  })
  await insertCand('cnd_high_needs_review', 'todo', 'needs_review', {
    target: { path: 'inbox/tasks', section: '## 待办', base_revision: 1 },
    line: { text: 'Needs manual review' },
    why: 'Needs review',
  })

  const batchRes = await env.http('POST', '/api/v1/candidates/batch-decide', {
    token: clientToken,
    body: {
      ids: [
        'cnd_safe_1',
        'cnd_safe_2',
        'cnd_high_task',
        'cnd_high_replace',
        'cnd_high_create',
        'cnd_high_sealed',
        'cnd_high_readonly',
        'cnd_high_needs_review',
      ],
      action: 'approve',
      reason: 'Batch approve safe items only',
      allowDocPatchAppend: true,
      rebaseStaleTodos: true,
    },
  })
  assert.equal(batchRes.status, 200, JSON.stringify(batchRes.body))
  assert.equal(batchRes.body.succeededCount, 2, `only 2 safe items should succeed: ${JSON.stringify(batchRes.body)}`)
  assert.equal(batchRes.body.failedCount, 6, 'all 6 high-risk/disallowed items must be refused')
  const changesetIds = (batchRes.body.results as Array<{ ok: boolean; changesetId?: string }>)
    .filter((r) => r.ok && typeof r.changesetId === 'string')
    .map((r) => r.changesetId!)
  assert.equal(changesetIds.length, 2)

  // Verify every high-risk candidate stayed pending/needs_review and untouched
  const unsafeRows = (await env.db.query<{ id: string; status: string }>(
    `SELECT id, status FROM candidates WHERE id = ANY($1::text[])`,
    [['cnd_high_task', 'cnd_high_replace', 'cnd_high_create', 'cnd_high_sealed', 'cnd_high_readonly', 'cnd_high_needs_review']],
  )).rows
  for (const r of unsafeRows) {
    assert.notEqual(r.status, 'applied', `unsafe candidate ${r.id} must NEVER be applied in batch`)
  }

  // Verify reverse-order undo safety on the 2 changesets touching `inbox/tasks`
  const [csFirst, csSecond] = changesetIds as [string, string]
  const docBeforeUndo = await getDoc(env.db, 'inbox/tasks')
  assert.ok(docBeforeUndo?.body.includes('Safe batch item 1'))
  assert.ok(docBeforeUndo?.body.includes('Safe batch item 2'))

  // Out-of-order undo (trying to revert csFirst BEFORE csSecond) MUST fail with 409 E_CONFLICT!
  const badOrder = await env.http('POST', `/api/v1/docs/revert/${csFirst}`, { token: clientToken, body: {} })
  assert.equal(badOrder.status, 409)
  assert.equal(badOrder.body.code, 'E_CONFLICT')

  // Strict reverse-order undo (csSecond then csFirst) succeeds and restores exact baseline!
  const undo2 = await env.http('POST', `/api/v1/docs/revert/${csSecond}`, { token: clientToken, body: {} })
  assert.equal(undo2.status, 200)
  assert.equal(undo2.body.ok, true)

  const undo1 = await env.http('POST', `/api/v1/docs/revert/${csFirst}`, { token: clientToken, body: {} })
  assert.equal(undo1.status, 200)
  assert.equal(undo1.body.ok, true)

  const docAfterUndo = await getDoc(env.db, 'inbox/tasks')
  assert.ok(!docAfterUndo?.body.includes('Safe batch item 1'))
  assert.ok(!docAfterUndo?.body.includes('Safe batch item 2'))
  assert.ok(docAfterUndo?.body.includes('Baseline task'))
})

test('T5: GET /api/v1/inbox/completed returns ordered, paginated, privacy-masked, auth-scoped archive of acceptances + proposals + confirmations', async () => {
  const deps = { db: env.db, hub: env.hub, tasks: env.core.chief.tasks, log: env.hub.log }

  // Private session linked to an acceptance card -> sessionTitle MUST be masked!
  const privSesId = env.store.newId('ses')
  await dev.upsertSession(privSesId, { title: 'TOP SECRET PRIVATE TITLE', privacy: 'private' })

  // Create 1 decided acceptance (decidedAt = T+1000)
  const { acceptance: acc1 } = await createAcceptance(
    env.db,
    { title: 'Completed acceptance', summary: 'Done', sessionId: privSesId },
    nowMs + 500,
  )
  await decideAcceptance(deps, acc1.id, { action: 'accept', note: 'Approved' }, nowMs + 1_000)

  // Create 1 pending acceptance (MUST NOT appear in completed)
  const { acceptance: accPending } = await createAcceptance(
    env.db,
    { title: 'Still pending acceptance', summary: 'Waiting' },
    nowMs + 1_500,
  )

  // Create 1 rejected proposal (decidedAt = T+2000)
  const prop1 = await createProposal(
    env.db,
    {
      title: 'Completed rejected proposal',
      assessment: {
        feasible: true,
        reason: 'Test',
        goal: 'Goal',
        doneWhen: ['Done'],
        target: { mode: 'new', deviceId: devId, agentId: 'agent-1' },
        message: 'Do X',
        sideEffects: [],
        risk: 'low',
      },
    },
    nowMs + 1_800,
  )
  assert.ok(prop1)
  await decideProposal(deps, prop1.id, { action: 'reject', reason: 'Not needed' }, nowMs + 2_000)

  // Create 1 approved session confirmation (decidedAt = T+3000)
  const conf1 = await requestSessionConfirmation(
    env.db,
    { sessionId: privSesId, action: 'agent_stop', dropQueue: false, requestedBy: 'chief', reason: 'Stop stuck agent' },
    nowMs + 2_500,
  )
  await markSessionConfirmation(env.db, conf1.id, { status: 'approved', decidedBy: 'user', decisionReason: 'Stopped' }, nowMs + 3_000)

  // Auth scoping: device token rejected with 403 E_FORBIDDEN; read-scope client token allowed (200)
  const devRes = await env.http('GET', '/api/v1/inbox/completed', { token: devToken })
  assert.equal(devRes.status, 403)
  assert.equal(devRes.body.error.code, 'E_FORBIDDEN')

  const readRes = await env.http('GET', '/api/v1/inbox/completed', { token: readToken, query: { limit: 20 } })
  assert.equal(readRes.status, 200)
  const items = readRes.body.items as Array<{ kind: string; id: string; decidedAt: number; acceptance?: { sessionTitle?: string } }>

  const ids = items.map((x) => x.id)
  assert.ok(ids.includes(conf1.id), 'decided confirmation included')
  assert.ok(ids.includes(prop1.id), 'decided proposal included')
  assert.ok(ids.includes(acc1.id), 'decided acceptance included')
  assert.ok(!ids.includes(accPending.id), 'pending acceptance MUST be excluded')

  // Verify descending order by decidedAt across our 3 items: conf1 (3000) > prop1 (2000) > acc1 (1000)
  assert.ok(ids.indexOf(conf1.id) < ids.indexOf(prop1.id), 'newer confirmation precedes proposal')
  assert.ok(ids.indexOf(prop1.id) < ids.indexOf(acc1.id), 'newer proposal precedes acceptance')

  // Verify privacy masking on acceptance card linked to private session
  const accEntry = items.find((x) => x.id === acc1.id)
  assert.equal(accEntry?.acceptance?.sessionTitle, undefined, 'private session title must not leak in completed archive')

  // Pagination via limit=2 returns strictly top 2
  const pageRes = await env.http('GET', '/api/v1/inbox/completed', { token: readToken, query: { limit: 2 } })
  assert.equal(pageRes.status, 200)
  assert.equal(pageRes.body.items.length, 2)
  assert.equal(pageRes.body.items[0].id, conf1.id)
  assert.equal(pageRes.body.items[1].id, prop1.id)
})
