/**
 * Phase 2 Core Regression Suite covering WS-1 Core items:
 *  - CT-01: Hub.askSession hardening (ask-fork E_FORBIDDEN, readonly_resume, archived auto->digest,
 *           E_SESSION_NOT_FOUND/E_SESSION_ARCHIVED degradable, pre-call agent_unsupported vs RPC fork_failed, shared deadline budget)
 *  - CT-03: POST /api/v1/tasks/:id/review delegates pendingAcc to decideAcceptance() (completeLinkedTodos + FOR UPDATE)
 *  - CT-04 [part 1]: per-candidate atomic claim & failure rollback preventing concurrent double-apply
 *  - CT-05: SessionStore.inbox excludes worker=true sessions
 *  - CUX-02 [core]: ConfigSchema.AA_PUSH_ALLOW_LOOPBACK & PushService opts.allowLoopback ?? cfg.AA_PUSH_ALLOW_LOOPBACK
 *  - DO-1.3: protocol-aware normalizeUrl in ChiefModelConfigStore
 *  - KI-08 / KI-09 / KI-10 / DVS-2.5: source_window_get 50-event DRILLDOWN_CAP fit, title 500-char cap,
 *           Bot-mode candidate_write shared batchLatestRev, persisted active pack ID in inferCurrentPack()
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createECDH, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseTodos } from '@anywhereai/docs'
import { LIMITS } from '@anywhereai/protocol'
import { makeEnv, TestDevice, ev, nodeHello, stopShared, ADMIN, type Env } from './helpers.ts'
import { loadConfig } from '../src/config.ts'
import { PushService } from '../src/push/service.ts'
import { normalizeUrl } from '../src/chief/model-config.ts'
import { ToolRouter } from '../src/chief/tools.ts'
import { commit } from '../src/docs/commit.ts'
import { getDoc } from '../src/docs/query.ts'
import { SourcesService } from '../src/sources/service.ts'
import { buildWindows } from '../src/extract/windows.ts'
import { insertCandidates, getCandidate } from '../src/extract/candidates.ts'
import { loadStructure } from '../src/extract/structure.ts'
import { savePolicy } from '../src/extract/policy.ts'
import { createAcceptance } from '../src/proposals/service.ts'

let tmpRoot: string

before(() => {
  mkdirSync('/tmp/aa-p2-core', { recursive: true })
  tmpRoot = mkdtempSync('/tmp/aa-p2-core/run-')
})

after(async () => {
  await stopShared()
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true })
})

function isolatedEnvVars(subdir: string, extra: Record<string, string> = {}): Record<string, string> {
  const dir = join(tmpRoot, subdir)
  mkdirSync(dir, { recursive: true })
  return {
    AA_DATA_DIR: dir,
    AA_CONNECTORS_AUTOSTART: 'false',
    AA_EXTRACT_ENABLED: 'false',
    ...extra,
  }
}

const adminPrincipal = { kind: 'admin' as const }

// ── CT-01: Hub.askSession hardening ───────────────────────────────────────────────────────────────────────────

test('CT-01: Hub.askSession rejects ask-fork, supports readonly_resume, short-circuits archived, distinguishes agent_unsupported vs fork_failed, and enforces shared deadline', async () => {
  const env = await makeEnv(isolatedEnvVars('ct01'))
  const pair = await env.pairDevice('ct01-dev')
  const dev = new TestDevice(env, pair.token, 'ct01-dev')
  const baseAgent = nodeHello().agents[0] as Record<string, unknown>
  dev.agents = [
    {
      ...baseAgent,
      id: 'ag_ro',
      capabilities: { fork: 'none', ask: ['readonly_resume', 'digest'], resumeReadonlyVerified: true, steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false },
    },
    {
      ...baseAgent,
      id: 'ag_digest_only',
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false },
    },
    {
      ...baseAgent,
      id: 'ag_snap_only',
      capabilities: { fork: 'snapshot', ask: ['snapshot', 'digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false },
    },
    {
      ...baseAgent,
      id: 'ag_full',
      capabilities: { fork: 'native', ask: ['fork', 'snapshot', 'digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false },
    },
  ]
  dev.handlers.set('node.session.digest_pull', (p: { sinceSeq: number }) => ({ entries: [], throughSeq: p.sinceSeq, hasMore: false }))
  await dev.connect()

  try {
    // 1. ask-fork session must be rejected with 403 E_FORBIDDEN
    const forkSid = env.store.newId('ses')
    await dev.upsertSession(forkSid, { agentId: 'ag_full', kind: 'ask-fork' })
    const askForkRes = await env.http('POST', `/api/v1/sessions/${forkSid}/ask`, {
      body: { question: 'nested ask?', mode: 'auto' },
    })
    assert.equal(askForkRes.status, 403, JSON.stringify(askForkRes.body))
    assert.equal(askForkRes.body.error.code, 'E_FORBIDDEN')

    // 2. readonly_resume routes to device with mode='readonly_resume' and returns modeUsed='readonly_resume'
    const roSid = env.store.newId('ses')
    await dev.upsertSession(roSid, { agentId: 'ag_ro' })
    const roCalls: any[] = []
    dev.handlers.set('node.session.ask', (p: any) => {
      roCalls.push(p)
      return {
        answer: 'verified readonly answer',
        modeUsed: 'readonly_resume',
        basedOn: { turn: 1, asOf: Date.now(), includesInflight: false },
      }
    })
    const roRes = await env.http('POST', `/api/v1/sessions/${roSid}/ask`, {
      body: { question: 'check status', mode: 'readonly_resume' },
    })
    assert.equal(roRes.status, 200, JSON.stringify(roRes.body))
    assert.equal(roCalls.length, 1)
    assert.equal(roCalls[0].mode, 'readonly_resume')
    assert.equal(roRes.body.modeUsed, 'readonly_resume')
    assert.equal(roRes.body.modelAsked, true)
    assert.equal(roRes.body.degraded, false)
    assert.equal(roRes.body.degradationReason, null)

    // 3. Archived session on mode='auto' short-circuits directly to digest WITHOUT calling device RPC
    const archSid = env.store.newId('ses')
    await dev.upsertSession(archSid, { agentId: 'ag_full', state: 'archived' })
    await env.db.query(`UPDATE sessions SET state = 'archived' WHERE id = $1`, [archSid])
    let archivedRpcCount = 0
    dev.handlers.set('node.session.ask', () => {
      archivedRpcCount++
      throw Object.assign(new Error('not found on device'), { code: 'E_SESSION_NOT_FOUND' })
    })
    const archRes = await env.http('POST', `/api/v1/sessions/${archSid}/ask`, {
      body: { question: 'what happened?', mode: 'auto' },
    })
    assert.equal(archRes.status, 200, JSON.stringify(archRes.body))
    assert.equal(archivedRpcCount, 0, 'archived session on mode=auto must short-circuit to digest without RPC')
    assert.equal(archRes.body.modeUsed, 'digest')
    assert.equal(archRes.body.modelAsked, false)
    assert.equal(archRes.body.degraded, true)

    // 4. Device RPC returning E_SESSION_NOT_FOUND / E_SESSION_ARCHIVED is degradable on mode='auto'
    const missingSid = env.store.newId('ses')
    await dev.upsertSession(missingSid, { agentId: 'ag_full', state: 'idle' })
    const degModes: string[] = []
    dev.handlers.set('node.session.ask', (p: any) => {
      degModes.push(p.mode)
      if (p.mode === 'fork') throw Object.assign(new Error('gone'), { code: 'E_SESSION_NOT_FOUND' })
      throw Object.assign(new Error('archived remotely'), { code: 'E_SESSION_ARCHIVED' })
    })
    const degRes = await env.http('POST', `/api/v1/sessions/${missingSid}/ask`, {
      body: { question: 'still there?', mode: 'auto' },
    })
    assert.equal(degRes.status, 200, JSON.stringify(degRes.body))
    assert.deepEqual(degModes, ['fork', 'snapshot'])
    assert.equal(degRes.body.modeUsed, 'digest')
    assert.equal(degRes.body.degraded, true)
    assert.equal(degRes.body.degradationReason, 'fork_failed')

    // 5. Distinguish pre-call agent_unsupported vs runtime RPC fork_failed
    const digSid = env.store.newId('ses')
    await dev.upsertSession(digSid, { agentId: 'ag_digest_only' })
    const preUnsupported = await env.http('POST', `/api/v1/sessions/${digSid}/ask`, {
      body: { question: 'snap?', mode: 'snapshot' },
    })
    assert.equal(preUnsupported.status, 200, JSON.stringify(preUnsupported.body))
    assert.equal(preUnsupported.body.modeUsed, 'digest')
    assert.equal(preUnsupported.body.degraded, true)
    assert.equal(preUnsupported.body.degradationReason, 'agent_unsupported')

    const snapSid = env.store.newId('ses')
    await dev.upsertSession(snapSid, { agentId: 'ag_snap_only' })
    dev.handlers.set('node.session.ask', () => {
      throw Object.assign(new Error('snapshot failed on device'), { code: 'E_FORK_UNSUPPORTED' })
    })
    const rpcFailed = await env.http('POST', `/api/v1/sessions/${snapSid}/ask`, {
      body: { question: 'snap?', mode: 'snapshot' },
    })
    assert.equal(rpcFailed.status, 200, JSON.stringify(rpcFailed.body))
    assert.equal(rpcFailed.body.modeUsed, 'digest')
    assert.equal(rpcFailed.body.degraded, true)
    assert.equal(rpcFailed.body.degradationReason, 'fork_failed')

    // 6. Shared deadline budget: fork consumes budget and times out -> snapshot is skipped and digest returns quickly
    const slowSid = env.store.newId('ses')
    await dev.upsertSession(slowSid, { agentId: 'ag_full' })
    const budgetCalls: Array<{ mode: string; timeoutMs: number }> = []
    dev.handlers.set('node.session.ask', async (p: any) => {
      budgetCalls.push({ mode: p.mode, timeoutMs: p.timeoutMs })
      await new Promise((r) => setTimeout(r, 900))
      throw Object.assign(new Error('timed out'), { code: 'E_ASK_TIMEOUT' })
    })
    const t0 = Date.now()
    const budgetRes = await env.http('POST', `/api/v1/sessions/${slowSid}/ask`, {
      body: { question: 'slow?', mode: 'auto', timeoutMs: 1_200 },
    })
    const elapsed = Date.now() - t0
    assert.equal(budgetRes.status, 200, JSON.stringify(budgetRes.body))
    assert.equal(budgetRes.body.modeUsed, 'digest')
    assert.equal(budgetRes.body.degradationReason, 'timeout')
    assert.equal(budgetCalls.length, 1, 'snapshot must not run after shared deadline budget is exhausted')
    assert.equal(budgetCalls[0]?.mode, 'fork')
    assert.ok(elapsed < 2_500, `expected bounded elapsed < 2500ms, got ${elapsed}ms`)
  } finally {
    dev.close()
    await env.close()
  }
})

// ── CT-03: POST /api/v1/tasks/:id/review delegates pendingAcc to decideAcceptance() ───────────────────────────

test('CT-03: POST /api/v1/tasks/:id/review delegates pending acceptance to decideAcceptance (completes linked todos + FOR UPDATE race safety)', async () => {
  const env = await makeEnv(isolatedEnvVars('ct03'))
  try {
    // Seed inbox/tasks with an open todo
    const seed = await commit(
      {
        session: 'ui',
        lang: 'zh',
        source: 'human',
        writes: [{ path: 'inbox/tasks', base_revision: 0, body: '---\ntype: tasks\ncreated: 2026-12-04\n---\n# 待办\n\n## 待办\n\n- [ ] 整理周报\n' }],
      },
      { db: env.db },
    )
    assert.equal(seed.ok, true)

    const task = await env.core.chief.tasks.create('chief', { title: '整理周报', goal: '完成周报并验收', origin: 'chief' })
    await env.core.chief.tasks.update(task.id, { state: 'review', result: '已完成周报草稿' })

    const seededDoc = (await getDoc(env.db, 'inbox/tasks'))!
    const todo = parseTodos('inbox/tasks', seededDoc.body)[0]!
    assert.ok(todo, 'seeded todo must parse')

    const { acceptance } = await createAcceptance(env.db, {
      taskId: task.id,
      cardKind: 'acceptance',
      title: '验收：整理周报',
      summary: '周报已输出',
      todos: [{ todoId: todo.id, docPath: 'inbox/tasks', text: todo.text }],
    })

    // Fire concurrent POST /api/v1/tasks/:id/review and POST /api/v1/acceptances/:id/decide
    const [reviewRes, accRes] = await Promise.all([
      env.http('POST', `/api/v1/tasks/${task.id}/review`, {
        body: { decision: 'accept', result: '通过验收' },
      }),
      env.http('POST', `/api/v1/acceptances/${acceptance.id}/decide`, {
        body: { action: 'accept', note: '并发验收' },
      }),
    ])
    const statuses = [reviewRes.status, accRes.status].sort((a, b) => a - b)
    assert.deepEqual(statuses, [200, 409], `expected one 200 and one 409, got review=${reviewRes.status} acc=${accRes.status}`)

    // Linked todo in Vault MUST be checked off and acceptances.completed_todos populated
    const docAfter = await getDoc(env.db, 'inbox/tasks')
    assert.ok(docAfter)
    assert.match(docAfter.body, /- \[x\] 整理周报/, `linked todo must be marked [x], got:\n${docAfter.body}`)

    const accRow = (await env.db.query<{ status: string; completed_todos: unknown[] }>(
      `SELECT status, completed_todos FROM acceptances WHERE id = $1`,
      [acceptance.id],
    )).rows[0]
    assert.equal(accRow?.status, 'accepted')
    assert.ok(Array.isArray(accRow?.completed_todos) && accRow.completed_todos.length === 1, `expected 1 completed_todo, got ${JSON.stringify(accRow?.completed_todos)}`)

    const taskAfter = await env.core.chief.tasks.get(task.id)
    assert.equal(taskAfter?.state, 'done')
  } finally {
    await env.close()
  }
})

// ── CT-04 [part 1]: per-candidate atomic claim & rollback on failure ──────────────────────────────────────────

test('CT-04 [part 1]: concurrent batch/batch and single/batch candidate approvals never double-apply, and failed apply rolls back to pending', async () => {
  const env = await makeEnv(isolatedEnvVars('ct04'))
  try {
    const seed = await commit(
      {
        session: 'ui',
        lang: 'zh',
        source: 'human',
        writes: [{ path: 'inbox/tasks', base_revision: 0, body: '---\ntype: tasks\ncreated: 2026-12-04\n---\n# 待办\n\n## 待办\n\n- [ ] 既有事项\n' }],
      },
      { db: env.db },
    )
    assert.equal(seed.ok, true)

    const sources = new SourcesService(env.db)
    const { source: src } = await sources.create({
      kind: 'webhook',
      name: 'CT04 Source',
      monitoring: { mode: 'selected', targets: [{ id: 's1', kind: 'group', label: 'S1', enabled: true }] },
      cloudAnalysis: true,
    })
    const t0 = Date.parse('2026-12-04T07:00:00Z')
    await sources.ingest(src.id, {
      events: [{ externalId: 'e1', subject: { id: 's1', kind: 'group', label: 'S1' }, kind: 'message', occurredAt: new Date(t0).toISOString(), actor: 'u', text: 'A B C' }],
    })
    await buildWindows(env.db, { idleMinutes: 10, maxEvents: 50 }, t0 + 15 * 60_000)
    const winId = (await env.db.query<{ id: string }>(`SELECT id FROM source_windows WHERE source_id = $1 LIMIT 1`, [src.id])).rows[0]!.id
    const structure = await loadStructure(env.db, {})

    const ins = await insertCandidates(
      { db: env.db, sourceId: src.id, windowId: winId, sourceKind: 'webhook', events: [], structure, verifyEvidence: false },
      [
        {
          kind: 'todo',
          title: '并发防重待办A',
          confidence: 0.95,
          evidence: [{ sourceId: src.id, externalId: 'e1', quote: 'A' }],
          target: { path: 'inbox/tasks', section: '## 待办', base_revision: 1 },
          line: { text: '并发防重待办A' },
        },
        {
          kind: 'todo',
          title: '单条批量并发待办B',
          confidence: 0.95,
          evidence: [{ sourceId: src.id, externalId: 'e2', quote: 'B' }],
          target: { path: 'inbox/tasks', section: '## 待办', base_revision: 1 },
          line: { text: '单条批量并发待办B' },
        },
        {
          kind: 'todo',
          title: '失败回滚待办C',
          confidence: 0.95,
          evidence: [{ sourceId: src.id, externalId: 'e3', quote: 'C' }],
          target: { path: 'inbox/tasks', section: '## 待办', base_revision: 1 },
          line: { text: '失败回滚待办C' },
        },
      ],
    )
    assert.equal(ins.inserted.length, 3)
    const [candA, candB, candC] = ins.inserted

    // 1. Concurrent batch + batch on candA
    const [b1, b2] = await Promise.all([
      env.http('POST', '/api/v1/candidates/batch-decide', {
        body: { ids: [candA!.id], action: 'approve', rebaseStaleTodos: true },
      }),
      env.http('POST', '/api/v1/candidates/batch-decide', {
        body: { ids: [candA!.id], action: 'approve', rebaseStaleTodos: true },
      }),
    ])
    const batchResults = [b1.body.results[0], b2.body.results[0]]
    assert.equal(batchResults.filter((r: any) => r.ok && r.status === 'applied').length, 1, JSON.stringify(batchResults))
    assert.equal(batchResults.filter((r: any) => !r.ok && r.status === 'skipped' && r.error?.code === 'E_CANDIDATE_DECIDED').length, 1, JSON.stringify(batchResults))

    const docAfterA = (await getDoc(env.db, 'inbox/tasks'))!.body
    assert.equal((docAfterA.match(/并发防重待办A/g) ?? []).length, 1, 'candA must appear exactly once')

    // 2. Concurrent single /:id/decide + batch-decide on candB (note inbox/tasks is now rev 2, so update base_revision to 2)
    await env.db.query(
      `UPDATE candidates SET payload = jsonb_set(payload, '{target,base_revision}', '2'::jsonb) WHERE id = $1`,
      [candB!.id],
    )
    const [singleRes, batchBRes] = await Promise.all([
      env.http('POST', `/api/v1/candidates/${candB!.id}/decide`, { body: { action: 'approve' } }),
      env.http('POST', '/api/v1/candidates/batch-decide', { body: { ids: [candB!.id], action: 'approve', rebaseStaleTodos: true } }),
    ])
    const singleWon = singleRes.status === 200
    const batchWon = batchBRes.body.results[0]?.ok === true
    assert.notEqual(singleWon, batchWon, `exactly one of single(${singleRes.status}) / batch(${JSON.stringify(batchBRes.body)}) must win`)
    if (singleWon) {
      assert.equal(batchBRes.body.results[0]?.error?.code, 'E_CANDIDATE_DECIDED')
    } else {
      assert.equal(singleRes.status, 409)
      assert.equal(singleRes.body.error.code, 'E_CANDIDATE_DECIDED')
    }
    const docAfterB = (await getDoc(env.db, 'inbox/tasks'))!.body
    assert.equal((docAfterB.match(/单条批量并发待办B/g) ?? []).length, 1, 'candB must appear exactly once')

    // 3. Failure rollback: candC still has stale base_revision=1 (doc is at rev 3); without rebaseStaleTodos it fails and MUST roll back to 'pending'
    const failStale = await env.http('POST', '/api/v1/candidates/batch-decide', {
      body: { ids: [candC!.id], action: 'approve', rebaseStaleTodos: false },
    })
    assert.equal(failStale.body.results[0]?.ok, false)
    assert.equal(failStale.body.results[0]?.error?.code, 'E_CONFLICT')
    const rowAfterFail = await getCandidate(env.db, candC!.id)
    assert.equal(rowAfterFail?.status, 'pending', 'failed apply must roll back candidate status to pending')

    // Retry with rebaseStaleTodos=true succeeds cleanly
    const retryOk = await env.http('POST', '/api/v1/candidates/batch-decide', {
      body: { ids: [candC!.id], action: 'approve', rebaseStaleTodos: true },
    })
    assert.equal(retryOk.body.results[0]?.ok, true)
    assert.equal(retryOk.body.results[0]?.status, 'applied')
  } finally {
    await env.close()
  }
})

// ── CT-05: SessionStore.inbox excludes worker=true sessions ───────────────────────────────────────────────────

test('CT-05: SessionStore.inbox and GET /api/v1/inbox exclude worker=true sessions', async () => {
  const env = await makeEnv(isolatedEnvVars('ct05'))
  const pair = await env.pairDevice('ct05-dev')
  const dev = new TestDevice(env, pair.token, 'ct05-dev')
  dev.handlers.set('node.session.digest_pull', (p: { sinceSeq: number }) => ({ entries: [], throughSeq: p.sinceSeq, hasMore: false }))
  await dev.connect()
  try {
    const normalSid = env.store.newId('ses')
    const workerSid = env.store.newId('ses')
    await dev.upsertSession(normalSid, { agentId: 'agent-1', worker: false })
    await dev.upsertSession(workerSid, { agentId: 'agent-1', worker: true })

    await dev.append(normalSid, [ev(normalSid, 'app_request', 1, { requestId: 'rq_normal', requestKind: 'approval', action: 'run normal' })])
    await dev.append(workerSid, [ev(workerSid, 'app_request', 2, { requestId: 'rq_worker', requestKind: 'approval', action: 'run worker' })])

    const storeItems = await env.store.inbox()
    assert.deepEqual(storeItems.map((i) => i.sessionId), [normalSid])
    assert.equal(storeItems.some((i) => i.sessionId === workerSid), false)

    const httpInbox = await env.http('GET', '/api/v1/inbox')
    assert.equal(httpInbox.status, 200)
    assert.deepEqual(httpInbox.body.items.map((i: any) => i.sessionId), [normalSid])
  } finally {
    dev.close()
    await env.close()
  }
})

// ── CUX-02 [core]: AA_PUSH_ALLOW_LOOPBACK in ConfigSchema + PushService ───────────────────────────────────────

test('CUX-02 [core]: ConfigSchema declares AA_PUSH_ALLOW_LOOPBACK and PushService honors opts.allowLoopback ?? cfg.AA_PUSH_ALLOW_LOOPBACK', async () => {
  const dataDir = join(tmpRoot, 'cux02-cfg')
  mkdirSync(dataDir, { recursive: true })
  const cfgDefault = loadConfig({ AA_DATA_DIR: dataDir })
  assert.equal(cfgDefault.AA_PUSH_ALLOW_LOOPBACK, false)
  assert.equal(loadConfig({ AA_DATA_DIR: dataDir, AA_PUSH_ALLOW_LOOPBACK: 'true' }).AA_PUSH_ALLOW_LOOPBACK, true)
  assert.equal(loadConfig({ AA_DATA_DIR: dataDir, AA_PUSH_ALLOW_LOOPBACK: '1' }).AA_PUSH_ALLOW_LOOPBACK, true)
  assert.equal(loadConfig({ AA_DATA_DIR: dataDir, AA_PUSH_ALLOW_LOOPBACK: '0' }).AA_PUSH_ALLOW_LOOPBACK, false)
  assert.throws(() => loadConfig({ AA_DATA_DIR: dataDir, AA_PUSH_ALLOW_LOOPBACK: 'yes' }))

  const prevEnv = process.env['AA_PUSH_ALLOW_LOOPBACK']
  delete process.env['AA_PUSH_ALLOW_LOOPBACK']
  const envBlocked = await makeEnv(isolatedEnvVars('cux02-blocked'))
  const envAllowed = await makeEnv(isolatedEnvVars('cux02-allowed', { AA_PUSH_ALLOW_LOOPBACK: 'true' }))
  try {
    const makeKeys = () => {
      const ecdh = createECDH('prime256v1')
      ecdh.generateKeys()
      return { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') }
    }

    const rBlocked = await envBlocked.http('POST', '/api/v1/push/subscriptions', {
      body: { endpoint: 'http://127.0.0.1:19155/push/sub', keys: makeKeys() },
    })
    assert.equal(rBlocked.status, 400, 'default AA_PUSH_ALLOW_LOOPBACK=false must block loopback')

    const rAllowed = await envAllowed.http('POST', '/api/v1/push/subscriptions', {
      body: { endpoint: 'http://127.0.0.1:19155/push/sub', keys: makeKeys() },
    })
    assert.equal(rAllowed.status, 201, `AA_PUSH_ALLOW_LOOPBACK=true in Config must allow loopback: ${JSON.stringify(rAllowed.body)}`)

    // Explicit opts.allowLoopback=false overrides cfg.AA_PUSH_ALLOW_LOOPBACK=true
    const explicitFalse = new PushService({
      db: envAllowed.db,
      log: envAllowed.hub.log,
      cfg: envAllowed.cfg,
      allowLoopback: false,
    })
    await assert.rejects(
      () => explicitFalse.upsertSubscription({ endpoint: 'http://127.0.0.1:19155/push/override', keys: makeKeys() }),
      (err: any) => err?.code === 'E_VALIDATION',
    )
  } finally {
    if (prevEnv === undefined) delete process.env['AA_PUSH_ALLOW_LOOPBACK']
    else process.env['AA_PUSH_ALLOW_LOOPBACK'] = prevEnv
    await envBlocked.close()
    await envAllowed.close()
  }
})

// ── DO-1.3: protocol-aware normalizeUrl in chief/model-config.ts ──────────────────────────────────────────────

test('DO-1.3: protocol-aware normalizeUrl strips endpoint suffixes, query/fragment, and trailing /v1 for anthropic', async () => {
  assert.equal(normalizeUrl('https://api.openai.com/v1/chat/completions?foo=1#bar', 'openai'), 'https://api.openai.com/v1')
  assert.equal(normalizeUrl('https://api.openai.com/v1/completions/', 'openai'), 'https://api.openai.com/v1')
  assert.equal(normalizeUrl('https://api.openai.com/v1/responses?beta=1', 'openai'), 'https://api.openai.com/v1')
  assert.equal(normalizeUrl('https://api.openai.com/v1/models#list', 'openai'), 'https://api.openai.com/v1')
  assert.equal(normalizeUrl('https://api.deepseek.com/v1/', 'openai'), 'https://api.deepseek.com/v1')

  assert.equal(normalizeUrl('https://api.anthropic.com/v1/messages?beta=true#top', 'anthropic'), 'https://api.anthropic.com')
  assert.equal(normalizeUrl('https://api.anthropic.com/v1/', 'anthropic'), 'https://api.anthropic.com')
  assert.equal(normalizeUrl('https://proxy.example.com/anthropic/v1/messages', 'anthropic'), 'https://proxy.example.com/anthropic')
  assert.equal(normalizeUrl('https://proxy.example.com/anthropic/models', 'anthropic'), 'https://proxy.example.com/anthropic')

  assert.throws(() => normalizeUrl('https://user:pass@api.anthropic.com/v1', 'anthropic'), (e: any) => e?.code === 'E_VALIDATION')
  assert.throws(() => normalizeUrl('ftp://api.openai.com/v1', 'openai'), (e: any) => e?.code === 'E_VALIDATION')

  // End-to-end ChiefModelConfigStore PUT persists canonical URL & preserves key across suffix-variant updates
  const env = await makeEnv(isolatedEnvVars('do13'))
  try {
    const saveRes = await env.http('PUT', '/api/v1/server/chief-model', {
      token: ADMIN,
      body: {
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1/messages?foo=bar#hash',
        apiKey: 'sk-ant-test-key-12345678',
        primaryModel: 'claude-sonnet-4-5',
      },
    })
    assert.equal(saveRes.status, 200, JSON.stringify(saveRes.body))
    assert.equal(saveRes.body.baseUrl, 'https://api.anthropic.com')
    assert.equal(saveRes.body.wireApi, 'anthropic-messages')

    // Re-updating model with `/v1` suffix and omitting apiKey keeps the stored key
    const updateRes = await env.http('PUT', '/api/v1/server/chief-model', {
      token: ADMIN,
      body: {
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        primaryModel: 'claude-opus-4-5',
      },
    })
    assert.equal(updateRes.status, 200, JSON.stringify(updateRes.body))
    assert.equal(updateRes.body.baseUrl, 'https://api.anthropic.com')
    assert.equal(updateRes.body.primaryModel, 'claude-opus-4-5')
    assert.equal(updateRes.body.hasApiKey, true)
  } finally {
    await env.close()
  }
})

// ── KI-08, KI-09, KI-10, DVS-2.5: server/core/src/chief/tools.ts ──────────────────────────────────────────────

test('KI-08 & KI-10: source_window_get keeps all 50 full-length events <= 32 KiB DRILLDOWN_CAP and preserves 500-char titles in source_window_get/source_query', async () => {
  const env = await makeEnv(isolatedEnvVars('ki08-10'))
  try {
    const sources = new SourcesService(env.db)
    const { source: src } = await sources.create({
      kind: 'webhook',
      name: 'Full Window Source',
      monitoring: { mode: 'selected', targets: [{ id: 'room-1', kind: 'group', label: 'Room 1', enabled: true }] },
      cloudAnalysis: true,
    })
    const longTitle350 = '会议标题-' + 'T'.repeat(345) // 350 chars
    const longTitle500 = '满额标题-' + 'X'.repeat(495) // 500 chars (max ingest length)

    const t0 = Date.parse('2026-12-04T08:00:00Z')
    const eventsToPush = Array.from({ length: 50 }, (_, i) => ({
      externalId: `ev_${String(i).padStart(2, '0')}`,
      subject: { id: 'room-1', kind: 'group', label: 'Room 1' },
      kind: 'message',
      occurredAt: new Date(t0 + i * 1_000).toISOString(),
      actor: 'alice',
      ...(i === 0 ? { title: longTitle350 } : i === 1 ? { title: longTitle500 } : {}),
      text: `Event #${i}: ` + 'M'.repeat(750),
    }))
    await sources.ingest(src.id, { events: eventsToPush })
    const built = await buildWindows(env.db, { idleMinutes: 10, maxEvents: 50 }, t0 + 20 * 60_000)
    assert.ok(built.created >= 1)
    const winId = (await env.db.query<{ id: string }>(`SELECT id FROM source_windows WHERE source_id = $1 LIMIT 1`, [src.id])).rows[0]!.id

    const winCall = await env.core.chief.router.call('source_window_get', { window: winId }, adminPrincipal)
    assert.equal(winCall.ok, true, JSON.stringify(winCall))
    const winRes = winCall as Record<string, any>
    assert.equal(winRes['truncated'], undefined, 'capResult must NOT halve events or mark truncated')
    assert.equal(winRes['events'].length, 50, 'all 50 events must be preserved')
    assert.ok(
      Buffer.byteLength(JSON.stringify(winRes), 'utf8') <= LIMITS.chief.drilldownResultBytes,
      `response must fit in DRILLDOWN_CAP (${LIMITS.chief.drilldownResultBytes})`,
    )
    assert.equal(winRes['events'][0].title, longTitle350, 'KI-10: 350-char title must not be truncated at 200')
    assert.equal(winRes['events'][1].title, longTitle500, 'KI-10: 500-char title must be preserved verbatim')

    // KI-10 on source_query as well
    const qAll = await env.core.chief.router.call('source_query', { source: src.id, q: '会议标题-', limit: 5 }, adminPrincipal)
    assert.equal(qAll.ok, true, JSON.stringify(qAll))
    const qRes = qAll as Record<string, any>
    assert.equal(qRes['events'][0].title, longTitle350, 'KI-10: source_query must preserve 350-char title')
  } finally {
    await env.close()
  }
})

test('KI-09: Bot-mode candidate_write auto-applies multiple candidates targeting the same doc via shared batchLatestRev', async () => {
  const env = await makeEnv(isolatedEnvVars('ki09'))
  try {
    const seed = await commit(
      {
        session: 'ui',
        lang: 'zh',
        source: 'human',
        writes: [{ path: 'inbox/tasks', base_revision: 0, body: '---\ntype: tasks\ncreated: 2026-12-04\n---\n# 待办\n\n## 待办\n\n- [ ] 初始事项\n' }],
      },
      { db: env.db },
    )
    assert.equal(seed.ok, true)

    const sources = new SourcesService(env.db)
    const { source: src } = await sources.create({
      kind: 'webhook',
      name: 'Auto L2 Source',
      monitoring: { mode: 'selected', targets: [{ id: 's1', kind: 'group', label: 'S1', enabled: true }] },
      cloudAnalysis: true,
    })
    await savePolicy(env.db, src.id, { defaultLevel: 'auto_append', dailyCap: 20 })

    const t0 = Date.parse('2026-12-04T09:00:00Z')
    await sources.ingest(src.id, {
      events: [
        { externalId: 'm1', subject: { id: 's1', kind: 'group', label: 'S1' }, kind: 'message', occurredAt: new Date(t0).toISOString(), actor: 'bob', text: '请今天提交报销单并更新里程碑计划' },
      ],
    })
    await buildWindows(env.db, { idleMinutes: 10, maxEvents: 50 }, t0 + 15 * 60_000)
    const winId = (await env.db.query<{ id: string }>(`SELECT id FROM source_windows WHERE source_id = $1 LIMIT 1`, [src.id])).rows[0]!.id

    const writeCall = await env.core.chief.router.call(
      'candidate_write',
      {
        window: winId,
        candidates: [
          {
            kind: 'todo',
            title: '提交报销单',
            confidence: 0.96,
            evidence: [{ sourceId: src.id, externalId: 'm1', quote: '提交报销单' }],
            target: { path: 'inbox/tasks', section: '## 待办', base_revision: 1 },
            line: { text: '提交报销单' },
          },
          {
            kind: 'todo',
            title: '更新里程碑计划',
            confidence: 0.96,
            evidence: [{ sourceId: src.id, externalId: 'm1', quote: '更新里程碑计划' }],
            target: { path: 'inbox/tasks', section: '## 待办', base_revision: 1 },
            line: { text: '更新里程碑计划' },
          },
        ],
      },
      adminPrincipal,
    )
    assert.equal(writeCall.ok, true, JSON.stringify(writeCall))
    const res = writeCall as Record<string, any>
    assert.equal(res['auto_applied'], 2, `both same-doc candidates must auto-apply without E_CONFLICT: ${JSON.stringify(res)}`)
    const doc = (await getDoc(env.db, 'inbox/tasks'))!
    assert.match(doc.body, /提交报销单/)
    assert.match(doc.body, /更新里程碑计划/)
  } finally {
    await env.close()
  }
})

test('DVS-2.5: active pack ID is persisted on pack switch and preferred in inferCurrentPack even after customizing system/home with residual old-pack docs', async () => {
  const env = await makeEnv(isolatedEnvVars('dvs25'))
  try {
    // 1. Apply student pack (creates courses/timetable, courses/assignments, student system/home)
    const applyStudent = await env.core.chief.router.call(
      'pack',
      { action: 'reset', pack: 'student', scope: 'all-pack-docs', confirm: true, lang: 'zh' },
      adminPrincipal,
    )
    assert.equal(applyStudent.ok, true, JSON.stringify(applyStudent))
    assert.ok(await getDoc(env.db, 'courses/timetable'), 'student pack must create courses/timetable')

    // 2. Switch to general pack (leaves residual courses/timetable untouched for user data safety)
    const switchGeneral = await env.core.chief.router.call(
      'pack',
      { action: 'reset', pack: 'general', scope: 'all-pack-docs', confirm: true, lang: 'zh' },
      adminPrincipal,
    )
    assert.equal(switchGeneral.ok, true, JSON.stringify(switchGeneral))
    const undoGeneralId = (switchGeneral as Record<string, any>)['undo_id'] as string
    assert.ok(undoGeneralId)
    assert.ok(await getDoc(env.db, 'courses/timetable'), 'residual courses/timetable stays in vault')

    // 3. Customize system/home (with approval token) so it no longer verbatim-matches general.home.zh
    const homeDoc = (await getDoc(env.db, 'system/home'))!
    const customHomeBody = homeDoc.body.replace('greeting: true', 'greeting: false')
    const apv = await env.http('POST', '/api/v1/docs/approvals', {
      body: {
        session: 'ui',
        items: [{ path: 'system/home', body: customHomeBody }],
      },
    })
    assert.equal(apv.status, 200, JSON.stringify(apv.body))
    const editHome = await env.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'ui',
        lang: 'zh',
        approvalToken: apv.body.token,
        writes: [{ path: 'system/home', base_revision: homeDoc.revision, body: customHomeBody }],
      },
    })
    assert.equal(editHome.status, 200, JSON.stringify(editHome.body))

    // 4. pack(list) / pack(diff) / pack(reset scope='home') MUST still report 'general' (NOT fall back to 'student')
    const list1 = await env.core.chief.router.call('pack', { action: 'list', lang: 'zh' }, adminPrincipal)
    assert.equal(list1.ok, true)
    assert.equal((list1 as Record<string, any>)['current'], 'general')

    const diff1 = await env.core.chief.router.call('pack', { action: 'diff', lang: 'zh' }, adminPrincipal)
    assert.equal(diff1.ok, true)
    assert.equal((diff1 as Record<string, any>)['pack'], 'general')

    // 5. Simulate server restart with a fresh ToolRouter reading the same Postgres DB
    const freshRouter = new ToolRouter({
      hub: env.hub,
      cfg: env.cfg,
      digest: env.core.chief.digest,
      ledger: env.core.chief.ledger,
      tasks: env.core.chief.tasks,
      events: env.core.chief.events,
      browser: env.core.chief.browser,
    })
    const listAfterRestart = await freshRouter.call('pack', { action: 'list', lang: 'zh' }, adminPrincipal)
    assert.equal(listAfterRestart.ok, true)
    assert.equal((listAfterRestart as Record<string, any>)['current'], 'general')

    // 6. pack(reset scope='home') without explicit pack must NOT fail with E_PACK_SCOPE
    const resetHome = await freshRouter.call('pack', { action: 'reset', scope: 'home', confirm: true, lang: 'zh' }, adminPrincipal)
    assert.equal(resetHome.ok, true, JSON.stringify(resetHome))
    assert.equal((resetHome as Record<string, any>)['pack'], 'general')

    // 7. Reverting the home reset + reverting the student->general switch restores 'student'
    const resetHomeUndo = (resetHome as Record<string, any>)['undo_id'] as string | undefined
    if (resetHomeUndo) {
      const revHome = await env.http('POST', `/api/v1/docs/revert/${resetHomeUndo}`, { body: { session: 'ui' } })
      assert.equal(revHome.status, 200)
    }
    const revEdit = await env.http('POST', `/api/v1/docs/revert/${editHome.body.changeset_id}`, { body: { session: 'ui' } })
    assert.equal(revEdit.status, 200)
    const revSwitch = await env.http('POST', `/api/v1/docs/revert/${undoGeneralId}`, { body: { session: 'ui' } })
    assert.equal(revSwitch.status, 200, JSON.stringify(revSwitch.body))
    const listAfterRevert = await freshRouter.call('pack', { action: 'list', lang: 'zh' }, adminPrincipal)
    assert.equal(listAfterRevert.ok, true)
    assert.equal((listAfterRevert as Record<string, any>)['current'], 'student')
  } finally {
    await env.close()
  }
})
