/**
 * Deep adversarial & integration regression tests for:
 * - session_list include_archived across project & agent modes
 * - Atomic project_dispatch (concurrent candidate races, post-delivery failure safety, offline/partial failure, sub-project deepest root)
 * - Device offline/flapping grace period & reconnect digest pull
 * - Side-channel read-only agent_ask (running non-interruption, readonly_resume, snapshot unsupported degradation_reason, archived fallback, timeout budget, privacy/worker guards)
 * - ProactiveScheduler fixes (00:00 brief, multi-day todo leadMin range, >50 overdue reminders starvation)
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, stopShared, TestDevice, ev, waitFor, sleep, ADMIN, type Env } from './helpers.ts'
import { ProactiveScheduler } from '../src/chief/proactive.ts'

const TMP_ROOT = join(tmpdir(), 'aa-qa-chief')

let mainDir = ''
let mainEnv: Env

async function callMcp(env: Env, token: string, name: string, args: Record<string, unknown>, extraHeaders: Record<string, string> = {}): Promise<any> {
  const r = await env.http('POST', '/api/v1/mcp', {
    token,
    headers: extraHeaders,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(r.status, 200, `MCP HTTP ${r.status}: ${JSON.stringify(r.body)}`)
  if (r.body?.result?.structuredContent !== undefined) return r.body.result.structuredContent
  const text = r.body?.result?.content?.[0]?.text
  assert.equal(typeof text, 'string', `Expected MCP JSON text payload, got: ${JSON.stringify(r.body)}`)
  return JSON.parse(text)
}

before(async () => {
  mkdirSync(TMP_ROOT, { recursive: true })
  mainDir = mkdtempSync(join(TMP_ROOT, 'orch-ask-'))
  mainEnv = await makeEnv({
    AA_DATA_DIR: join(mainDir, 'data'),
    AA_VAULT: join(mainDir, 'vault'),
    AA_CONNECTORS_AUTOSTART: 'false',
    AA_EXTRACT_ENABLED: 'false',
    AA_REPORT_WORKER_SESSIONS: 'false',
  })
})

after(async () => {
  await mainEnv.close()
  if (mainDir) rmSync(mainDir, { recursive: true, force: true })
  await stopShared()
})

test('1. session_list honors include_archived=true in both project mode and agent mode (without search query)', async () => {
  const env = mainEnv
  const devPair = await env.pairDevice('arch-dev', 'device', 'full')
  const dev = new TestDevice(env, devPair.token, 'arch-dev')
  dev.agents = [
    { id: 'claude_arch', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
  ]
  await dev.connect()
  try {
    const prj = await env.http('POST', '/api/v1/projects', {
      body: { name: 'ArchProj', deviceId: devPair.deviceId, rootPath: '/work/arch', enableBot: false },
    })
    assert.equal(prj.status, 201)
    const projectId = prj.body.project.id as string

    await dev.upsertSession('ses_active_1', { agentId: 'claude_arch', cwd: '/work/arch', title: 'Active Session', state: 'idle' })
    await dev.upsertSession('ses_archived_1', { agentId: 'claude_arch', cwd: '/work/arch', title: 'Archived Session', state: 'archived' })
    await env.db.query(`UPDATE sessions SET project_id=$1 WHERE id IN ('ses_active_1','ses_archived_1')`, [projectId])

    const prjDefault = await callMcp(env, ADMIN, 'session_list', { project: projectId, limit: 20 })
    assert.equal(prjDefault.ok, true)
    assert.deepEqual((prjDefault.sessions as any[]).map((s) => s.id), ['ses_active_1'])

    const prjArch = await callMcp(env, ADMIN, 'session_list', { project: projectId, include_archived: true, limit: 20 })
    assert.equal(prjArch.ok, true)
    assert.ok((prjArch.sessions as any[]).some((s) => s.id === 'ses_archived_1'), 'project session_list with include_archived=true must include archived sessions')

    const agDefault = await callMcp(env, ADMIN, 'session_list', { agent: 'claude_arch', limit: 20 })
    assert.equal(agDefault.ok, true)
    assert.equal((agDefault.sessions as any[]).some((s) => s.id === 'ses_archived_1'), false)

    const agArch = await callMcp(env, ADMIN, 'session_list', { agent: 'claude_arch', include_archived: true, limit: 20 })
    assert.equal(agArch.ok, true)
    assert.ok((agArch.sessions as any[]).some((s) => s.id === 'ses_archived_1'), 'agent session_list with include_archived=true must include archived sessions')
  } finally {
    dev.close()
  }
})

test('2. atomic project_dispatch: concurrent candidate dispatch prevents double-delivery, post-delivery error preserves receipt, and sub-project deepest root matches', async () => {
  const env = mainEnv
  const devPair = await env.pairDevice('disp-dev', 'device', 'full')
  const dev = new TestDevice(env, devPair.token, 'disp-dev')
  let deliveredCount = 0
  dev.agents = [
    { id: 'claude_disp', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    { id: 'bot_disp_parent', kind: 'server-bot', name: 'ParentBot', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['snapshot', 'digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    { id: 'bot_disp_child', kind: 'server-bot', name: 'ChildBot', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['snapshot', 'digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
  ]
  dev.handlers.set('node.session.send', async (p) => {
    await sleep(80)
    deliveredCount++
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'queue', queued: true }
  })
  await dev.connect()
  try {
    await dev.upsertSession('ses_bot_parent', { agentId: 'bot_disp_parent', title: 'Parent Bot' })
    await dev.upsertSession('ses_bot_child', { agentId: 'bot_disp_child', title: 'Child Bot' })

    const parent = await env.http('POST', '/api/v1/projects', {
      body: { name: 'MonoRepo', deviceId: devPair.deviceId, rootPath: '/work/mono', defaultAgentId: 'claude_disp', defaultPermission: 'write', enableBot: false },
    })
    const child = await env.http('POST', '/api/v1/projects', {
      body: { name: 'MonoWeb', deviceId: devPair.deviceId, rootPath: '/work/mono/web', defaultAgentId: 'claude_disp', defaultPermission: 'full', enableBot: false },
    })
    assert.equal(parent.status, 201)
    assert.equal(child.status, 201)
    const parentId = parent.body.project.id as string
    const childId = child.body.project.id as string

    await env.db.query(`UPDATE projects SET bot_agent_id='bot_disp_parent', bot_device_id=$2, bot_session_id='ses_bot_parent' WHERE id=$1`, [parentId, devPair.deviceId])
    await env.db.query(`UPDATE projects SET bot_agent_id='bot_disp_child', bot_device_id=$2, bot_session_id='ses_bot_child' WHERE id=$1`, [childId, devPair.deviceId])

    await dev.upsertSession('ses_sub_auto', { agentId: 'claude_disp', cwd: '/work/mono/web/src', title: 'Subproject work' })
    const autoRow = (await env.db.query<{ project_id: string | null }>(`SELECT project_id FROM sessions WHERE id='ses_sub_auto'`)).rows[0]
    assert.equal(autoRow?.project_id, childId, 'session in nested path must bind to deepest matching sub-project')

    await env.db.query(`INSERT INTO information_sources(id, kind, name, created_at, updated_at) VALUES ('src_disp', 'webhook', 'DispSrc', $1, $1)`, [Date.now()])
    await env.db.query(
      `INSERT INTO candidates(id, source_id, kind, title, payload, confidence, evidence, status, created_at)
       VALUES ('cand_race_1', 'src_disp', 'task', 'Race Task', $1::jsonb, 0.9, '[]'::jsonb, 'pending', $2)`,
      [JSON.stringify({ kind: 'task', title: 'Race Task', goal: 'Fix race', doneWhen: ['Fixed'] }), Date.now()],
    )

    // 1) Concurrent project_dispatch with different request_ids targeting the SAME candidate
    const [r1, r2] = await Promise.all([
      callMcp(env, ADMIN, 'project_dispatch', {
        project: parentId,
        goal: 'Handle race candidate A',
        done_when: ['Done'],
        candidates: ['cand_race_1'],
        reply_to: 'chief',
        request_id: 'rq_race_A',
      }),
      callMcp(env, ADMIN, 'project_dispatch', {
        project: parentId,
        goal: 'Handle race candidate B',
        done_when: ['Done'],
        candidates: ['cand_race_1'],
        reply_to: 'chief',
        request_id: 'rq_race_B',
      }),
    ])
    const successes = [r1, r2].filter((r) => r.ok === true)
    const failures = [r1, r2].filter((r) => r.ok === false)
    assert.equal(successes.length, 1, `Exactly one concurrent dispatch must succeed; got r1=${JSON.stringify(r1)} r2=${JSON.stringify(r2)}`)
    assert.equal(failures.length, 1)
    assert.equal(failures[0].code, 'E_CANDIDATE_DECIDED')
    assert.equal(deliveredCount, 1, 'Project Bot must receive exactly ONE delivery, never duplicate')

    // 2) Post-delivery failure must NOT wipe agent_dispatch_receipts or append contradictory failed ledger outcome
    const createdTask = await env.core.chief.tasks.create('chief', { title: 'Post-delivery test task', goal: 'ok', doneWhen: ['ok'], origin: 'chief' })
    const taskId = createdTask.id

    const origBind = env.core.chief.tasks.bindSession.bind(env.core.chief.tasks)
    env.core.chief.tasks.bindSession = async () => {
      throw new Error('simulated transient DB failure after hub.deliver succeeded')
    }
    try {
      const postFail = await callMcp(env, ADMIN, 'project_dispatch', {
        project: childId,
        goal: 'Deliver then fail bindSession',
        done_when: ['ok'],
        task: taskId,
        reply_to: 'chief',
        request_id: 'rq_post_deliv_1',
      })
      assert.equal(postFail.ok, false)
    } finally {
      env.core.chief.tasks.bindSession = origBind
    }
    const receipt = (await env.db.query<{ request_id: string }>(`SELECT request_id FROM agent_dispatch_receipts WHERE request_id='rq_post_deliv_1'`)).rows[0]
    assert.ok(receipt, 'agent_dispatch_receipts row must be preserved once hub.deliver succeeded')
    const ledgerKinds = (await env.db.query<{ kind: string }>(`SELECT kind FROM message_ledger WHERE request_id='rq_post_deliv_1' ORDER BY id`)).rows.map((x) => x.kind)
    assert.equal(ledgerKinds.includes('delivered'), true)
    assert.equal(ledgerKinds.includes('failed'), false, 'message_ledger must NOT record failed after delivered already succeeded')

    // 3) Offline device failure leaves candidate pending and leaves zero leaked receipt
    await env.db.query(
      `INSERT INTO candidates(id, source_id, kind, title, payload, confidence, evidence, status, created_at)
       VALUES ('cand_offline_1', 'src_disp', 'task', 'Offline Task', $1::jsonb, 0.9, '[]'::jsonb, 'pending', $2)`,
      [JSON.stringify({ kind: 'task', title: 'Offline Task', goal: 'Wait for online', doneWhen: ['Done'] }), Date.now()],
    )
    dev.close()
    await waitFor(() => !env.hub.isOnline(devPair.deviceId))
    const offRes = await callMcp(env, ADMIN, 'project_dispatch', {
      project: parentId,
      goal: 'Dispatch while offline',
      done_when: ['Done'],
      candidates: ['cand_offline_1'],
      reply_to: 'chief',
      request_id: 'rq_offline_cand_1',
    })
    assert.equal(offRes.ok, false)
    const offCand = (await env.db.query<{ status: string }>(`SELECT status FROM candidates WHERE id='cand_offline_1'`)).rows[0]
    assert.equal(offCand?.status, 'pending', 'failed delivery must leave candidate pending')
    const offRec = (await env.db.query(`SELECT 1 FROM agent_dispatch_receipts WHERE request_id='rq_offline_cand_1'`)).rows[0]
    assert.equal(offRec, undefined, 'failed pre-delivery dispatch must not leave orphaned receipt')
  } finally {
    dev.close()
  }
})

test('3. agent_ask deep side-channel tests: running non-interruption, readonly_resume, snapshot unsupported degradation_reason, archived fallback, and timeout budget', async () => {
  const env = mainEnv
  const devPair = await env.pairDevice('ask-dev', 'device', 'full')
  const dev = new TestDevice(env, devPair.token, 'ask-dev')
  const askCalls: Array<{ sessionId: string; mode: string; timeoutMs: number }> = []
  let stopOrInputCalls = 0

  dev.agents = [
    {
      id: 'claude_fork',
      kind: 'cli',
      engine: { runtime: 'claude' },
      state: 'ready',
      capabilities: { fork: 'native', ask: ['fork', 'snapshot', 'digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false },
    },
    {
      id: 'ro_resume_agent',
      kind: 'cli',
      engine: { runtime: 'codex' },
      state: 'ready',
      capabilities: { fork: 'none', ask: ['readonly_resume', 'digest'], resumeReadonlyVerified: true, steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false },
    },
    {
      id: 'digest_only_ag',
      kind: 'cli',
      engine: { runtime: 'antigravity' },
      state: 'ready',
      capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: false, durable: false }, withdraw: false, discover: false },
    },
  ]

  dev.handlers.set('node.session.stop', () => { stopOrInputCalls++; return { stopped: true } })
  dev.handlers.set('node.session.send', (p) => { stopOrInputCalls++; return { sessionId: p.sessionId, inputId: p.inputId, landed: 'queue', queued: true } })
  dev.handlers.set('node.session.ask', async (p) => {
    askCalls.push({ sessionId: p.sessionId, mode: p.mode, timeoutMs: p.timeoutMs })
    if (p.sessionId === 'ses_timeout_budget' && p.mode === 'fork') {
      await sleep(1_950)
      throw Object.assign(new Error('fork timed out'), { code: 'E_ASK_TIMEOUT' })
    }
    if (p.sessionId === 'ses_archived_ask') {
      throw Object.assign(new Error('session not found on device'), { code: 'E_SESSION_NOT_FOUND' })
    }
    return {
      answer: `Side answer via ${p.mode} for ${p.sessionId}`,
      modeUsed: p.mode,
      forkRef: p.mode === 'fork' ? 'fork_ephem_1' : undefined,
      basedOn: { turn: 1, asOf: Date.now(), includesInflight: false, freshness: 'fresh' },
    }
  })
  await dev.connect()
  try {
    // 1) Running session non-interruption
    await dev.upsertSession('ses_running_ask', { agentId: 'claude_fork', title: 'Running Refactor', state: 'idle' })
    await dev.append('ses_running_ask', [
      ev('ses_running_ask', 'user_message', 1, { input: 'refactor auth module', evidence: 'acknowledged' }),
      ev('ses_running_ask', 'turn_started', 2),
      ev('ses_running_ask', 'text_delta', 3, { text: 'Finished step 1 of auth refactor.' }),
      ev('ses_running_ask', 'turn_ended', 4, { outcome: { kind: 'completed' } }),
      ev('ses_running_ask', 'user_message', 5, { input: 'now run full test suite', evidence: 'acknowledged' }),
      ev('ses_running_ask', 'turn_started', 6),
    ])
    await env.core.chief.idle()

    const beforeRow = await env.store.require('ses_running_ask')
    assert.equal(beforeRow.state, 'running')
    const beforeDigestCount = (await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM session_digest_entry WHERE session_id='ses_running_ask'`)).rows[0]!.n

    const askRunning = await callMcp(env, ADMIN, 'agent_ask', {
      session: 'ses_running_ask',
      question: 'Which files changed in step 1?',
      mode: 'fork',
      request_id: 'rq_ask_running_1',
    })
    assert.equal(askRunning.ok, true)
    assert.equal(askRunning.mode_used, 'fork')
    assert.equal(askRunning.model_asked, true)
    assert.equal(askRunning.degraded, false)
    assert.equal(askRunning.degradation_reason, null)

    const afterRow = await env.store.require('ses_running_ask')
    assert.equal(afterRow.state, 'running', 'running session MUST stay running after agent_ask')
    assert.equal(afterRow.last_seq, beforeRow.last_seq, 'agent_ask MUST NOT append events to target session')
    assert.equal(afterRow.last_preview, beforeRow.last_preview, 'agent_ask MUST NOT pollute last_preview')
    const afterDigestCount = (await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM session_digest_entry WHERE session_id='ses_running_ask'`)).rows[0]!.n
    assert.equal(afterDigestCount, beforeDigestCount)
    assert.equal(stopOrInputCalls, 0)

    // 2) mode='readonly_resume' on verified agent MUST invoke node.session.ask with mode='readonly_resume'
    await dev.upsertSession('ses_ro_resume', { agentId: 'ro_resume_agent', title: 'RO Resume', state: 'idle' })
    const roRes = await callMcp(env, ADMIN, 'agent_ask', {
      session: 'ses_ro_resume',
      question: 'Summarize findings',
      mode: 'readonly_resume',
      request_id: 'rq_ro_resume_1',
    })
    assert.equal(roRes.ok, true, `readonly_resume ask failed: ${JSON.stringify(roRes)}`)
    assert.equal(roRes.mode_used, 'readonly_resume', 'mode=readonly_resume must actually execute readonly_resume')
    assert.equal(roRes.model_asked, true)
    assert.equal(roRes.degraded, false)
    assert.ok(askCalls.some((c) => c.sessionId === 'ses_ro_resume' && c.mode === 'readonly_resume'))

    // 3) mode='snapshot' on digest-only agent MUST report degradation_reason='agent_unsupported', NOT 'fork_failed'
    await dev.upsertSession('ses_digest_only', { agentId: 'digest_only_ag', title: 'Digest Only', state: 'idle' })
    await dev.append('ses_digest_only', [
      ev('ses_digest_only', 'user_message', 1, { input: 'analyze metrics', evidence: 'acknowledged' }),
      ev('ses_digest_only', 'turn_started', 2),
      ev('ses_digest_only', 'text_delta', 3, { text: 'P99 latency is 42ms.' }),
      ev('ses_digest_only', 'turn_ended', 4, { outcome: { kind: 'completed' } }),
    ])
    await env.core.chief.idle()

    const snapUnsup = await callMcp(env, ADMIN, 'agent_ask', {
      session: 'ses_digest_only',
      question: 'What was P99?',
      mode: 'snapshot',
      request_id: 'rq_snap_unsup_1',
    })
    assert.equal(snapUnsup.ok, true)
    assert.equal(snapUnsup.mode_used, 'digest')
    assert.equal(snapUnsup.model_asked, false)
    assert.equal(snapUnsup.degraded, true)
    assert.equal(snapUnsup.degradation_reason, 'agent_unsupported', 'unsupported snapshot must report agent_unsupported, not fork_failed')

    // 4) Archived session with mode='auto' MUST degrade cleanly to historical digest
    await dev.upsertSession('ses_archived_ask', { agentId: 'claude_fork', title: 'Archived Work', state: 'idle' })
    await dev.append('ses_archived_ask', [
      ev('ses_archived_ask', 'user_message', 1, { input: 'ship v1', evidence: 'acknowledged' }),
      ev('ses_archived_ask', 'turn_started', 2),
      ev('ses_archived_ask', 'text_delta', 3, { text: 'Shipped v1 build 108.' }),
      ev('ses_archived_ask', 'turn_ended', 4, { outcome: { kind: 'completed' } }),
    ])
    await env.core.chief.idle()
    await env.store.archive('ses_archived_ask')

    const archAsk = await callMcp(env, ADMIN, 'agent_ask', {
      session: 'ses_archived_ask',
      question: 'Which build was shipped?',
      mode: 'auto',
      request_id: 'rq_arch_ask_1',
    })
    assert.equal(archAsk.ok, true, `archived session auto ask must degrade to digest, got: ${JSON.stringify(archAsk)}`)
    assert.equal(archAsk.mode_used, 'digest')
    assert.equal(archAsk.model_asked, false)
    assert.equal(archAsk.degraded, true)
    assert.ok(Array.isArray(archAsk.entries) && archAsk.entries.length > 0)

    // 5) Timeout budget enforcement in mode='auto'
    await dev.upsertSession('ses_timeout_budget', { agentId: 'claude_fork', title: 'Timeout Budget', state: 'idle' })
    await dev.append('ses_timeout_budget', [
      ev('ses_timeout_budget', 'user_message', 1, { input: 'check db', evidence: 'acknowledged' }),
      ev('ses_timeout_budget', 'turn_started', 2),
      ev('ses_timeout_budget', 'text_delta', 3, { text: 'DB healthy.' }),
      ev('ses_timeout_budget', 'turn_ended', 4, { outcome: { kind: 'completed' } }),
    ])
    await env.core.chief.idle()
    const callsBeforeTimeout = askCalls.length

    const toRes = await callMcp(env, ADMIN, 'agent_ask', {
      session: 'ses_timeout_budget',
      question: 'Is DB healthy?',
      mode: 'auto',
      timeout_s: 2,
      request_id: 'rq_timeout_budget_1',
    })
    assert.equal(toRes.ok, true)
    assert.equal(toRes.mode_used, 'digest', 'must degrade to digest once timeout budget is exhausted')
    assert.equal(toRes.degraded, true)
    assert.equal(toRes.degradation_reason, 'timeout')
    const timeoutCalls = askCalls.slice(callsBeforeTimeout)
    assert.deepEqual(timeoutCalls.map((c) => c.mode), ['fork'], 'must not invoke snapshot after fork already consumed timeout_s budget')

    // 6) Private & worker sessions rejected
    await dev.upsertSession('ses_priv_ask', { agentId: 'claude_fork', title: 'Secret', privacy: 'private' })
    const privAsk = await callMcp(env, ADMIN, 'agent_ask', { session: 'ses_priv_ask', question: 'secret?', request_id: 'rq_priv_ask' })
    assert.equal(privAsk.ok, false)
    assert.equal(privAsk.code, 'E_PRIVATE')

    await dev.upsertSession('ses_work_ask', { agentId: 'claude_fork', title: 'Worker', worker: true })
    const workAsk = await callMcp(env, ADMIN, 'agent_ask', { session: 'ses_work_ask', question: 'worker?', request_id: 'rq_work_ask' })
    assert.equal(workAsk.ok, false)
    assert.equal(workAsk.code, 'E_VALIDATION')
  } finally {
    dev.close()
  }
})

test('4. device offline flapping during grace period never pollutes Chief wakes/events, and reconnect triggers digest pull for normal non-archived sessions only', async () => {
  const dir = mkdtempSync(join(TMP_ROOT, 'flap-'))
  const env = await makeEnv({
    AA_DATA_DIR: join(dir, 'data'),
    AA_VAULT: join(dir, 'vault'),
    AA_CONNECTORS_AUTOSTART: 'false',
    AA_EXTRACT_ENABLED: 'false',
    AA_REPORT_WORKER_SESSIONS: 'false',
    AA_DEVICE_OFFLINE_GRACE_MS: '400',
  })
  try {
    const devPair = await env.pairDevice('flap-laptop', 'device', 'full')
    const dev1 = new TestDevice(env, devPair.token, 'flap-laptop')
    dev1.agents = [
      { id: 'claude', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    ]
    await dev1.connect()
    await dev1.upsertSession('ses_normal_sync', { agentId: 'claude', title: 'Normal Sync', state: 'idle' })
    await dev1.upsertSession('ses_archived_skip', { agentId: 'claude', title: 'Archived Skip', state: 'archived' })
    await dev1.upsertSession('ses_worker_skip', { agentId: 'claude', title: 'Worker Skip', worker: true, state: 'idle' })
    await env.core.chief.idle()

    const wakesBefore = (await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM chief_wakes`)).rows[0]!.n
    const eventsBefore = (await env.http('GET', '/api/v1/chief/events?wait=false')).body.events.length

    dev1.close()
    await sleep(60)
    assert.equal(env.hub.isOnlineOrReconnecting(devPair.deviceId), true, 'device stays online/reconnecting during grace period')
    assert.equal(env.hub.isReconnecting(devPair.deviceId), true, 'device enters grace-period reconnecting state')

    const pulledIds: string[] = []
    const dev2 = new TestDevice(env, devPair.token, 'flap-laptop')
    dev2.agents = dev1.agents
    dev2.handlers.set('node.session.digest_pull', (p) => {
      pulledIds.push(p.sessionId)
      return { entries: [] }
    })
    await dev2.connect()
    await sleep(450)
    assert.equal(env.hub.isOnline(devPair.deviceId), true)

    dev2.close()
    await waitFor(() => !env.hub.isOnlineOrReconnecting(devPair.deviceId), 2000)

    const wakesAfterOffline = (await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM chief_wakes`)).rows[0]!.n
    assert.equal(wakesAfterOffline, wakesBefore, 'device going offline must NEVER enqueue Chief wakes')
    const eventsAfterOffline = (await env.http('GET', '/api/v1/chief/events?wait=false')).body.events as any[]
    assert.equal(eventsAfterOffline.length, eventsBefore, 'device offline/flapping must NEVER emit Chief events')

    const dev3 = new TestDevice(env, devPair.token, 'flap-laptop')
    dev3.agents = dev1.agents
    dev3.handlers.set('node.session.digest_pull', (p) => {
      pulledIds.push(p.sessionId)
      return { entries: [] }
    })
    await dev3.connect()
    await waitFor(() => pulledIds.includes('ses_normal_sync'), 2000)
    await sleep(100)
    assert.equal(pulledIds.includes('ses_normal_sync'), true)
    assert.equal(pulledIds.includes('ses_archived_skip'), false)
    assert.equal(pulledIds.includes('ses_worker_skip'), false)
    dev3.close()
  } finally {
    await env.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('5. ProactiveScheduler fixes: 00:00 brief fires, multi-day todo leadMin covers 1..leadDays, and >50 overdue reminders are never starved', async () => {
  const dir = mkdtempSync(join(TMP_ROOT, 'proactive-'))
  let clock = Date.parse('2026-06-15T00:05:00Z')
  const env = await makeEnv(
    {
      AA_DATA_DIR: join(dir, 'data'),
      AA_VAULT: join(dir, 'vault'),
      AA_CONNECTORS_AUTOSTART: 'false',
      AA_EXTRACT_ENABLED: 'false',
      AA_REPORT_WORKER_SESSIONS: 'false',
    },
    { chiefNow: () => clock },
  )
  try {
    const wakes = env.core.chief.wakes
    const policy = env.core.chief.proactivity
    const reminders = env.hub.reminders!
    const sched = new ProactiveScheduler({
      db: env.db,
      log: env.hub.log,
      wakes,
      reminders,
      policy,
      now: () => clock,
    })

    await policy.update({
      enabled: true,
      timezone: 'UTC',
      quietEnabled: false,
      quietHours: { enabled: false },
      briefs: {
        morning: { enabled: true, time: '00:00' },
        evening: { enabled: false, time: '21:30' },
        weekly: { enabled: false, weekday: 0, time: '20:00' },
        monthly: { enabled: false, dayOfMonth: 'last', time: '20:30' },
      },
      kinds: {
        morning_brief: { enabled: true, cooldownSec: 0 },
        todo_due: { enabled: true, leadMin: 4320, cooldownSec: 0 },
        reminder_due: { enabled: true, cooldownSec: 0 },
      },
      maxWakesPerDay: 200,
    })
    await sched.tick()
    const morningWakes = (await env.db.query<{ kind: string }>(`SELECT kind FROM chief_wakes WHERE kind='morning_brief'`)).rows
    assert.equal(morningWakes.length, 1, 'morning brief scheduled at 00:00 must fire at 00:05')

    clock = Date.parse('2026-06-15T11:00:00Z')
    const tasksBody = [
      '---',
      'type: tasks',
      'created: 2026-06-01',
      '---',
      '# Tasks',
      '',
      '## 待办',
      '- [ ] Due in 1 day @due(2026-06-16)',
      '- [ ] Due in 2 days @due(2026-06-17)',
      '- [ ] Due in 3 days @due(2026-06-18)',
      '- [ ] Due in 5 days @due(2026-06-20)',
    ].join('\n')
    const tasksHash = createHash('sha256').update(tasksBody).digest('hex')
    await env.db.query(
      `INSERT INTO documents(path, session, lang, revision, body, body_hash, fts_tokens, created_at, updated_at, agent_access)
       VALUES ('inbox/tasks', 'tasks', 'zh', 1, $1, $2, '', $3, $3, 'open')
       ON CONFLICT (path) DO UPDATE SET body=EXCLUDED.body, body_hash=EXCLUDED.body_hash, updated_at=EXCLUDED.updated_at`,
      [tasksBody, tasksHash, clock],
    )
    await sched.tick()
    const todoWake = (await env.db.query<{ payload: any; text: string }>(`SELECT payload, text FROM chief_wakes WHERE kind='todo_due' ORDER BY id DESC LIMIT 1`)).rows[0]
    assert.ok(todoWake, 'todo_due wake must be enqueued')
    assert.equal(todoWake.payload.upcomingCount, 3, `3-day lead must include +1d, +2d, and +3d todos; got payload=${JSON.stringify(todoWake.payload)}`)
    assert.ok(todoWake.text.includes('Due in 1 day'))
    assert.ok(todoWake.text.includes('Due in 2 days'))
    assert.ok(todoWake.text.includes('Due in 3 days'))
    assert.equal(todoWake.text.includes('Due in 5 days'), false)

    const createdIds: string[] = []
    for (let i = 1; i <= 55; i++) {
      const rem = await reminders.create({ title: `Reminder #${i}`, dueAt: clock - (60 - i) * 1000 })
      createdIds.push(rem.id)
    }
    await sched.tick()
    const remWakes = (await env.db.query<{ dedupe_key: string }>(`SELECT dedupe_key FROM chief_wakes WHERE kind='reminder_due'`)).rows
    assert.equal(remWakes.length, 55, `all 55 overdue reminders must fire without starving #51-#55; fired=${remWakes.length}`)
    assert.ok(remWakes.some((w) => w.dedupe_key === `reminder:${createdIds[54]}`))
    const stillPending = (await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM reminders WHERE status='pending'`)).rows[0]!.n
    assert.equal(Number(stillPending), 55)
  } finally {
    await env.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
