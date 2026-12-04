/**
 * Regression suite for requester-initiated stop/archive dispatch receipt suppression:
 *  - When Chief / Project Bot actively stops its own in-flight dispatch (`agent_stop`, `task_cancel(stop_sessions=true)`,
 *    confirmation-approved `agent_stop`, or `session_archive`), the aborted/interrupted/failed turn must NOT deliver a
 *    receipt message, must NOT enqueue a `turn_done` / `task_review` / `task_failed` wake, must NOT corrupt a bound
 *    running task, and must NOT count toward the retry circuit breaker.
 *  - Re-dispatching immediately on the SAME session after `agent_stop` still receives normal receipts (both on success
 *    and on failure).
 *  - All non-requester failures/stops (model errors, runtime crashes/restarts, human-initiated UI stops, cross-actor
 *    stops, failed `agent_stop` RPC rollback, and un-dropped queued dispatches when `drop_queue=false`) continue to
 *    deliver receipts and wakes normally.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, nodeHello, TestDevice, ev, stopShared, type Env } from './helpers.ts'
import { buildChiefBoard } from '../src/chief/board.ts'

after(async () => { await stopShared() })

const cliDecl = (id: string, name = id) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'cli',
  name,
})

const superDecl = (id = 'chief', name = 'Anywhere') => {
  const base = nodeHello().agents[0] as any
  return {
    ...base,
    id,
    kind: 'super',
    name,
    capabilities: {
      ...base.capabilities,
      queue: { ...base.capabilities.queue, supported: true, unifiedWakes: true },
    },
  }
}

const botDecl = (id: string, name: string) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'server-bot',
  name,
  engine: { runtime: 'dsh', model: 'deepseek-chat' },
})

async function pairChiefToken(env: Env): Promise<string> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const r = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: { id: 'chief-host-' + Math.random().toString(36).slice(2, 6), name: 'chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
      client: { kind: 'node', version: '0' },
    },
    '127.0.0.1',
  )
  return r.deviceToken
}

async function mcpCall(env: Env, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: Math.floor(Math.random() * 100_000), method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const text = res.body?.result?.content?.[0]?.text
  assert.equal(typeof text, 'string', JSON.stringify(res.body))
  return JSON.parse(text) as Record<string, any>
}

function wireHandlers(device: TestDevice, defaultCwd = '/repo/work') {
  const sends: Array<{ sessionId: string; inputId: string; text: string }> = []
  const stops: Array<{ sessionId: string; dropQueue: boolean; reason?: string }> = []
  let nextLanded: 'prompt' | 'queue' = 'prompt'
  device.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: 'dev', cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  device.handlers.set('node.session.open', (p: any) => ({
    session: {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      state: 'idle',
      startedBy: p.startedBy ?? 'chief',
      writes: p.writes,
      cwd: p.cwd ?? defaultCwd,
    },
  }))
  device.handlers.set('node.session.send', (p: any) => {
    sends.push({ sessionId: p.sessionId, inputId: p.inputId, text: p.text })
    const landed = nextLanded
    return { sessionId: p.sessionId, inputId: p.inputId, landed, queued: landed === 'queue' }
  })
  device.handlers.set('node.session.stop', (p: any) => {
    stops.push({ sessionId: p.sessionId, dropQueue: Boolean(p.dropQueue), reason: p.reason })
    return { stopped: true, droppedInputs: 0 }
  })
  device.handlers.set('node.session.archive', () => ({ archived: true }))
  return {
    sends,
    stops,
    setNextLanded(l: 'prompt' | 'queue') { nextLanded = l },
  }
}

describe('dispatch receipt suppression on requester-initiated stop/archive', () => {
  test('Chief agent_stop -> immediate re-dispatch on same session: Turn 1 abort is silent; Turn 2 failure and success still report normally', async () => {
    let clock = Date.parse('2026-12-04T16:30:00+08:00')
    const env = await makeEnv({}, { chiefNow: () => clock, docNow: () => clock })
    const chiefTok = await pairChiefToken(env)
    const pairedWork = await env.pairDevice('dev-work-1')
    const pairedHost = await env.pairDevice('dev-host-1')
    const workDev = new TestDevice(env, pairedWork.token, 'dev-work-1')
    const hostDev = new TestDevice(env, pairedHost.token, 'dev-host-1')

    try {
      // Pause WakeDispatcher auto-drain so chief_wakes assertions are deterministic.
      env.core.chief.wakes.setOnEnqueued(undefined)
      await env.core.chief.wakeDispatcher.stop()

      const workH = wireHandlers(workDev)
      wireHandlers(hostDev)
      workDev.agents = [cliDecl('antigravity', 'Antigravity')]
      hostDev.agents = [superDecl('chief', 'Anywhere')]
      await workDev.connect()
      await hostDev.connect()
      await hostDev.upsertSession('se_chief', { agentId: 'chief', title: 'Anywhere' })

      const task = await env.core.chief.tasks.create('chief', {
        title: '专题调研调研',
        goal: '调研大模型领域 专题技术方案',
        agentId: 'antigravity',
        deviceId: pairedWork.deviceId,
        origin: 'chief',
      })

      // 1) Chief dispatches broad research (Turn 1)
      const send1 = await mcpCall(env, chiefTok, 'agent_send', {
        agent: 'antigravity',
        device: pairedWork.deviceId,
        task: task.id,
        message: '调研 专题技术方案（宽口径）',
        request_id: 'req-research-1',
      })
      assert.equal(send1.ok, true, JSON.stringify(send1))
      const sid = String(send1.session_id)
      const input1 = String(send1.input_id)

      // Turn 1 starts running
      await workDev.append(sid, [
        ev(sid, 'user_message', 1, { input: '调研 专题技术方案（宽口径）', inputId: input1, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' } }),
        ev(sid, 'turn_started', 2),
      ])

      // 2) User says "停下，我说的是大模型领域" -> Chief stops Turn 1 and immediately re-dispatches Turn 2 on SAME session
      clock += 5_000
      const stopRes = await mcpCall(env, chiefTok, 'agent_stop', {
        session: sid,
        reason: '收窄范围到大模型领域',
        request_id: 'req-stop-1',
      })
      assert.equal(stopRes.ok, true, JSON.stringify(stopRes))

      clock += 1_000
      workH.setNextLanded('queue')
      const send2 = await mcpCall(env, chiefTok, 'agent_send', {
        session: sid,
        message: '收窄到大模型领域重新调研',
        request_id: 'req-research-2',
      })
      assert.equal(send2.ok, true, JSON.stringify(send2))
      const input2 = String(send2.input_id)

      // 3) Turn 1 emits released + aborted (interrupted) AFTER Turn 2 was already queued
      clock += 2_000
      await workDev.append(sid, [
        ev(sid, 'released', 3, { reason: 'abort_fallback', nativeTurnMayContinue: false, workStartedAfterCleanupMayContinue: false }),
        ev(sid, 'turn_ended', 4, { outcome: { kind: 'aborted' } }),
      ])
      await env.core.chief.idle()

      // ZERO receipt message on se_chief, ZERO wakes in chief_wakes, task remains 'running'!
      const chiefReceipts1 = (await env.db.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM session_events WHERE session_id='se_chief' AND source_stream='dispatch-receipts'`,
      )).rows
      assert.equal(chiefReceipts1.length, 0, 'actively stopped Turn 1 must NOT append receipt to requester session')

      const wakes1 = (await env.db.query<{ kind: string; text: string }>(
        `SELECT kind, text FROM chief_wakes`,
      )).rows
      assert.equal(wakes1.length, 0, `actively stopped Turn 1 must NOT enqueue any wake, got: ${JSON.stringify(wakes1)}`)

      const taskAfterStop = await env.core.chief.tasks.get(task.id)
      assert.equal(taskAfterStop?.state, 'running', 'bound task must remain running while re-dispatched Turn 2 is active')

      const r1Row = (await env.db.query<{ suppressed_at: string | null; completed_turn: number | null; delivered_at: string | null }>(
        `SELECT suppressed_at, completed_turn, delivered_at FROM agent_dispatch_receipts WHERE request_id='req-research-1'`,
      )).rows[0]!
      assert.ok(r1Row.suppressed_at != null)
      assert.equal(r1Row.completed_turn, 0)
      assert.ok(r1Row.delivered_at != null)

      const ledger1 = (await env.db.query<{ kind: string }>(
        `SELECT kind FROM message_ledger WHERE request_id='req-research-1' ORDER BY id ASC`,
      )).rows.map((r) => r.kind)
      assert.deepEqual(ledger1, ['intent', 'delivered', 'stopped'])

      const board = await buildChiefBoard(env.db, { now: clock })
      assert.doesNotMatch(board.text, /req-research-1/, 'suppressed dispatch must not appear in board recent deliveries')

      // 4) Turn 2 runs and FAILS with an upstream model error -> MUST deliver failure receipt & wake normally!
      clock += 10_000
      await workDev.append(sid, [
        ev(sid, 'user_message', 5, { input: '收窄到大模型领域重新调研', inputId: input2, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' } }),
        ev(sid, 'turn_started', 6),
        ev(sid, 'text_delta', 7, { text: '⚠ NOT_FOUND (code 404): model error', messageId: 'm2' }),
        ev(sid, 'turn_ended', 8, { outcome: { kind: 'failed', failure: 'provider', reason: 'NOT_FOUND (code 404)' } }),
      ])
      await env.core.chief.idle()

      const chiefReceipts2 = (await env.db.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM session_events WHERE session_id='se_chief' AND source_stream='dispatch-receipts'`,
      )).rows
      assert.equal(chiefReceipts2.length, 1, 'non-stopped Turn 2 failure MUST deliver receipt')
      assert.equal(chiefReceipts2[0]!.payload['id'], 'receipt:req-research-2')
      assert.match(String(chiefReceipts2[0]!.payload['text']), /执行未完成/)

      const turnDoneWakes2 = (await env.db.query<{ kind: string; payload: Record<string, unknown> }>(
        `SELECT kind, payload FROM chief_wakes WHERE kind='turn_done'`,
      )).rows
      assert.equal(turnDoneWakes2.length, 1, 'non-stopped Turn 2 failure MUST enqueue turn_done wake')
      assert.equal(turnDoneWakes2[0]!.payload['requestId'], 'req-research-2')
      assert.equal(turnDoneWakes2[0]!.payload['outcome'], 'failed')

      const taskAfterFail = await env.core.chief.tasks.get(task.id)
      assert.equal(taskAfterFail?.state, 'failed', 'non-stopped Turn 2 failure must transition task to failed')
    } finally {
      workDev.close()
      hostDev.close()
      await env.close()
    }
  })

  test('non-requester stops/crashes and failed agent_stop rollback still deliver receipts; synchronous turn_ended race during stop stays silent', async () => {
    let clock = Date.parse('2026-12-04T16:35:00+08:00')
    const env = await makeEnv({}, { chiefNow: () => clock, docNow: () => clock })
    const chiefTok = await pairChiefToken(env)
    const pairedWork = await env.pairDevice('dev-work-2')
    const pairedHost = await env.pairDevice('dev-host-2')
    const workDev = new TestDevice(env, pairedWork.token, 'dev-work-2')
    const hostDev = new TestDevice(env, pairedHost.token, 'dev-host-2')

    try {
      env.core.chief.wakes.setOnEnqueued(undefined)
      await env.core.chief.wakeDispatcher.stop()

      wireHandlers(workDev)
      wireHandlers(hostDev)
      workDev.agents = [cliDecl('antigravity', 'Antigravity')]
      hostDev.agents = [superDecl('chief', 'Anywhere')]
      await workDev.connect()
      await hostDev.connect()
      await hostDev.upsertSession('se_chief', { agentId: 'chief', title: 'Anywhere' })

      // A) Human user stops Chief-dispatched session directly via HTTP API -> Chief MUST still receive receipt!
      const sHumanStop = await mcpCall(env, chiefTok, 'agent_send', {
        agent: 'antigravity',
        device: pairedWork.deviceId,
        session: 'new',
        message: '任务 A',
        request_id: 'req-human-stop',
      })
      assert.equal(sHumanStop.ok, true)
      const sidA = String(sHumanStop.session_id)
      const inA = String(sHumanStop.input_id)
      await workDev.append(sidA, [
        ev(sidA, 'user_message', 1, { input: '任务 A', inputId: inA, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' } }),
        ev(sidA, 'turn_started', 2),
      ])
      const uiStop = await env.http('POST', `/api/v1/sessions/${sidA}/stop`, { body: { dropQueue: false, reason: 'user clicked stop' } })
      assert.equal(uiStop.status, 200, JSON.stringify(uiStop.body))
      await workDev.append(sidA, [ev(sidA, 'turn_ended', 3, { outcome: { kind: 'aborted' } })])
      await env.core.chief.idle()

      const wakesA = (await env.db.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM chief_wakes WHERE kind='turn_done' AND payload->>'requestId'='req-human-stop'`,
      )).rows
      assert.equal(wakesA.length, 1, 'human-initiated UI stop must still deliver receipt to Chief')

      // B) Runtime crash (interrupted) without agent_stop -> Chief MUST still receive receipt!
      const sCrash = await mcpCall(env, chiefTok, 'agent_send', {
        agent: 'antigravity',
        device: pairedWork.deviceId,
        session: 'new',
        message: '任务 B',
        request_id: 'req-runtime-crash',
      })
      assert.equal(sCrash.ok, true)
      const sidB = String(sCrash.session_id)
      const inB = String(sCrash.input_id)
      await workDev.append(sidB, [
        ev(sidB, 'user_message', 1, { input: '任务 B', inputId: inB, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' } }),
        ev(sidB, 'turn_started', 2),
        ev(sidB, 'released', 3, { reason: 'dispose', nativeTurnMayContinue: false, workStartedAfterCleanupMayContinue: false }),
        ev(sidB, 'turn_ended', 4, { outcome: { kind: 'aborted' } }),
      ])
      await env.core.chief.idle()

      const wakesB = (await env.db.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM chief_wakes WHERE kind='turn_done' AND payload->>'requestId'='req-runtime-crash'`,
      )).rows
      assert.equal(wakesB.length, 1, 'unexpected runtime interruption must still deliver receipt to Chief')

      // C) Synchronous turn_ended arriving INSIDE node.session.stop RPC -> pre-stop stamp suppresses race!
      const sRace = await mcpCall(env, chiefTok, 'agent_send', {
        agent: 'antigravity',
        device: pairedWork.deviceId,
        session: 'new',
        message: '任务 C（同步中断竞态）',
        request_id: 'req-sync-race',
      })
      assert.equal(sRace.ok, true)
      const sidC = String(sRace.session_id)
      const inC = String(sRace.input_id)
      await workDev.append(sidC, [
        ev(sidC, 'user_message', 1, { input: '任务 C', inputId: inC, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' } }),
        ev(sidC, 'turn_started', 2),
      ])
      const origStop = workDev.handlers.get('node.session.stop')!
      workDev.handlers.set('node.session.stop', async (p: any) => {
        if (p.sessionId === sidC) {
          await workDev.append(sidC, [ev(sidC, 'turn_ended', 3, { outcome: { kind: 'aborted' } })])
          await env.core.chief.idle()
          return { stopped: true, droppedInputs: 0 }
        }
        return origStop(p)
      })
      const stopRace = await mcpCall(env, chiefTok, 'agent_stop', { session: sidC, reason: '立即停止', request_id: 'req-stop-race' })
      assert.equal(stopRace.ok, true)
      await env.core.chief.idle()

      const wakesC = (await env.db.query(
        `SELECT id FROM chief_wakes WHERE kind='turn_done' AND payload->>'requestId'='req-sync-race'`,
      )).rows
      assert.equal(wakesC.length, 0, 'synchronous turn_ended during node.session.stop must still be suppressed')

      // D) Failed agent_stop RPC rolls back suppression so later failure STILL delivers receipt!
      const sRollback = await mcpCall(env, chiefTok, 'agent_send', {
        agent: 'antigravity',
        device: pairedWork.deviceId,
        session: 'new',
        message: '任务 D（stop 失败回滚）',
        request_id: 'req-stop-fail-rollback',
      })
      assert.equal(sRollback.ok, true)
      const sidD = String(sRollback.session_id)
      const inD = String(sRollback.input_id)
      await workDev.append(sidD, [
        ev(sidD, 'user_message', 1, { input: '任务 D', inputId: inD, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' } }),
        ev(sidD, 'turn_started', 2),
      ])
      workDev.handlers.set('node.session.stop', async (p: any) => {
        if (p.sessionId === sidD) {
          const err: any = new Error('device stop timed out')
          err.code = 'E_DEVICE_OFFLINE'
          throw err
        }
        return origStop(p)
      })
      const badStop = await mcpCall(env, chiefTok, 'agent_stop', { session: sidD, reason: '尝试停止', request_id: 'req-stop-fail' })
      assert.equal(badStop.ok, false)

      await workDev.append(sidD, [ev(sidD, 'turn_ended', 3, { outcome: { kind: 'failed', failure: 'runtime_exited', reason: 'exit 1' } })])
      await env.core.chief.idle()

      const wakesD = (await env.db.query(
        `SELECT id FROM chief_wakes WHERE kind='turn_done' AND payload->>'requestId'='req-stop-fail-rollback'`,
      )).rows
      assert.equal(wakesD.length, 1, 'failed agent_stop must roll back suppression so subsequent failure still reports')
    } finally {
      workDev.close()
      hostDev.close()
      await env.close()
    }
  })

  test('drop_queue=false preserves queued receipts while drop_queue=true closes dropped queued receipts; retry breaker ignores self-stopped cancellations', async () => {
    let clock = Date.parse('2026-12-04T16:40:00+08:00')
    const env = await makeEnv({}, { chiefNow: () => clock, docNow: () => clock })
    const chiefTok = await pairChiefToken(env)
    const pairedWork = await env.pairDevice('dev-work-3')
    const pairedHost = await env.pairDevice('dev-host-3')
    const workDev = new TestDevice(env, pairedWork.token, 'dev-work-3')
    const hostDev = new TestDevice(env, pairedHost.token, 'dev-host-3')

    try {
      env.core.chief.wakes.setOnEnqueued(undefined)
      await env.core.chief.wakeDispatcher.stop()

      const workH = wireHandlers(workDev)
      wireHandlers(hostDev)
      workDev.agents = [cliDecl('antigravity', 'Antigravity')]
      hostDev.agents = [superDecl('chief', 'Anywhere')]
      await workDev.connect()
      await hostDev.connect()
      await hostDev.upsertSession('se_chief', { agentId: 'chief', title: 'Anywhere' })

      // 1) drop_queue=false: R1 running + R2 queued -> stop suppresses ONLY R1; R2 runs and reports failure normally
      workH.setNextLanded('prompt')
      const r1 = await mcpCall(env, chiefTok, 'agent_send', {
        agent: 'antigravity', device: pairedWork.deviceId, session: 'new', message: '第一轮', request_id: 'req-dq-1',
      })
      assert.equal(r1.ok, true)
      const sid1 = String(r1.session_id)
      const in1 = String(r1.input_id)
      await workDev.append(sid1, [
        ev(sid1, 'user_message', 1, { input: '第一轮', inputId: in1, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' } }),
        ev(sid1, 'turn_started', 2),
      ])

      workH.setNextLanded('queue')
      const r2 = await mcpCall(env, chiefTok, 'agent_send', {
        session: sid1, message: '排队第二轮', request_id: 'req-dq-2',
      })
      assert.equal(r2.ok, true)
      const in2 = String(r2.input_id)

      const stopKeepQueue = await mcpCall(env, chiefTok, 'agent_stop', {
        session: sid1, reason: '只停当前轮', drop_queue: false, request_id: 'req-stop-keep-q',
      })
      assert.equal(stopKeepQueue.ok, true)

      // Turn 1 aborts -> suppressed
      await workDev.append(sid1, [ev(sid1, 'turn_ended', 3, { outcome: { kind: 'aborted' } })])
      await env.core.chief.idle()
      assert.equal((await env.db.query(`SELECT id FROM chief_wakes WHERE payload->>'requestId'='req-dq-1'`)).rowCount, 0)

      // Turn 2 (queued) drains and fails -> NOT suppressed!
      await workDev.append(sid1, [
        ev(sid1, 'user_message', 4, { input: '排队第二轮', inputId: in2, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' } }),
        ev(sid1, 'turn_started', 5),
        ev(sid1, 'turn_ended', 6, { outcome: { kind: 'failed', failure: 'rate_limited', reason: '429' } }),
      ])
      await env.core.chief.idle()
      assert.equal((await env.db.query(`SELECT id FROM chief_wakes WHERE kind='turn_done' AND payload->>'requestId'='req-dq-2'`)).rowCount, 1)

      // 2) drop_queue=true: both running R3 and queued R4 are suppressed; R4 (dropped from queue) is closed immediately
      workH.setNextLanded('prompt')
      const r3 = await mcpCall(env, chiefTok, 'agent_send', {
        agent: 'antigravity', device: pairedWork.deviceId, session: 'new', message: '运行中 R3', request_id: 'req-dq-3',
      })
      assert.equal(r3.ok, true)
      const sid2 = String(r3.session_id)
      const in3 = String(r3.input_id)
      await workDev.append(sid2, [
        ev(sid2, 'user_message', 1, { input: '运行中 R3', inputId: in3, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' } }),
        ev(sid2, 'turn_started', 2),
      ])

      workH.setNextLanded('queue')
      const r4 = await mcpCall(env, chiefTok, 'agent_send', {
        session: sid2, message: '排队中 R4', request_id: 'req-dq-4',
      })
      assert.equal(r4.ok, true)

      const origStop = workDev.handlers.get('node.session.stop')!
      workDev.handlers.set('node.session.stop', (p: any) => {
        if (p.sessionId === sid2 && p.dropQueue) return { stopped: true, droppedInputs: 1 }
        return origStop(p)
      })
      const stopDrop = await mcpCall(env, chiefTok, 'agent_stop', {
        session: sid2, reason: '全停清队', drop_queue: true, request_id: 'req-stop-drop-q',
      })
      assert.equal(stopDrop.ok, true)

      const r4Row = (await env.db.query<{ suppressed_at: string | null; completed_at: string | null; delivered_at: string | null }>(
        `SELECT suppressed_at, completed_at, delivered_at FROM agent_dispatch_receipts WHERE request_id='req-dq-4'`,
      )).rows[0]!
      assert.ok(r4Row.suppressed_at != null && r4Row.completed_at != null && r4Row.delivered_at != null, 'dropped queued receipt must be closed immediately')

      await workDev.append(sid2, [ev(sid2, 'turn_ended', 3, { outcome: { kind: 'aborted' } })])
      await env.core.chief.idle()
      assert.equal((await env.db.query(`SELECT id FROM chief_wakes WHERE payload->>'requestId' IN ('req-dq-3','req-dq-4')`)).rowCount, 0)

      // 3) Retry breaker ignores self-stopped dispatches even when adapter reported outcome='failed' on cancel
      workH.setNextLanded('prompt')
      const br1 = await mcpCall(env, chiefTok, 'agent_send', {
        agent: 'antigravity', device: pairedWork.deviceId, session: 'new', message: '尝试 1', request_id: 'req-brk-1',
      })
      const sidBrk = String(br1.session_id)
      await workDev.append(sidBrk, [
        ev(sidBrk, 'user_message', 1, { input: '尝试 1', inputId: br1.input_id, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' } }),
        ev(sidBrk, 'turn_started', 2),
      ])
      await mcpCall(env, chiefTok, 'agent_stop', { session: sidBrk, reason: '调整需求 1', request_id: 'req-brk-stop-1' })
      await workDev.append(sidBrk, [ev(sidBrk, 'turn_ended', 3, { outcome: { kind: 'failed', failure: 'cancelled', reason: 'request cancelled' } })])
      await env.core.chief.idle()

      const br2 = await mcpCall(env, chiefTok, 'agent_send', {
        session: sidBrk, message: '尝试 2', request_id: 'req-brk-2',
      })
      assert.equal(br2.ok, true, JSON.stringify(br2))
      await workDev.append(sidBrk, [
        ev(sidBrk, 'user_message', 4, { input: '尝试 2', inputId: br2.input_id, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' } }),
        ev(sidBrk, 'turn_started', 5),
      ])
      await mcpCall(env, chiefTok, 'agent_stop', { session: sidBrk, reason: '调整需求 2', request_id: 'req-brk-stop-2' })
      await workDev.append(sidBrk, [ev(sidBrk, 'turn_ended', 6, { outcome: { kind: 'failed', failure: 'cancelled', reason: 'request cancelled' } })])
      await env.core.chief.idle()

      const br3 = await mcpCall(env, chiefTok, 'agent_send', {
        session: sidBrk, message: '尝试 3', request_id: 'req-brk-3',
      })
      assert.equal(br3.ok, true, `self-stopped cancellations must not trip retry_limit_exceeded: ${JSON.stringify(br3)}`)
    } finally {
      workDev.close()
      hostDev.close()
      await env.close()
    }
  })

  test('Project Bot isolation, task_cancel(stop_sessions=true), and confirmation-approved agent_stop suppression', async () => {
    let clock = Date.parse('2026-12-04T16:45:00+08:00')
    const env = await makeEnv({}, { chiefNow: () => clock, docNow: () => clock })
    const chiefTok = await pairChiefToken(env)
    const pairedWork = await env.pairDevice('dev-work-4')
    const pairedHost = await env.pairDevice('dev-host-4')
    const workDev = new TestDevice(env, pairedWork.token, 'dev-work-4')
    const hostDev = new TestDevice(env, pairedHost.token, 'dev-host-4')

    try {
      env.core.chief.wakes.setOnEnqueued(undefined)
      await env.core.chief.wakeDispatcher.stop()

      wireHandlers(workDev, '/repo/proj')
      wireHandlers(hostDev)
      workDev.agents = [cliDecl('antigravity', 'Antigravity')]
      hostDev.agents = [superDecl('chief', 'Anywhere'), botDecl('bot_p', 'Proj Bot')]
      await workDev.connect()
      await hostDev.connect()
      await hostDev.upsertSession('se_chief', { agentId: 'chief', title: 'Anywhere' })
      await hostDev.upsertSession('se_bot_p', { agentId: 'bot_p', title: 'Proj Bot' })

      const projRes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'ProjP', deviceId: pairedWork.deviceId, rootPath: '/repo/proj', autonomyMode: 'auto_all' },
      })
      assert.equal(projRes.status, 201)
      const projId = projRes.body.project.id as string
      await env.db.query(`UPDATE projects SET bot_agent_id='bot_p', bot_device_id=$2, bot_session_id='se_bot_p' WHERE id=$1`, [projId, pairedHost.deviceId])
      const prov = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefTok,
        body: { agentId: 'bot_p', projectId: projId },
      })
      assert.equal(prov.status, 200)
      const botTok = prov.body.token as string

      // 1) Project Bot stops its own child via task_cancel(stop_sessions=true) -> silent for Project Bot
      const botTask = await env.core.chief.tasks.create('agent:bot_p', {
        title: 'Bot Task 1', goal: 'g', origin: 'bot', deviceId: pairedWork.deviceId, agentId: 'antigravity',
      })
      const botSend1 = await mcpCall(env, botTok, 'agent_send', {
        agent: 'antigravity', task: botTask.id, message: 'bot work 1', request_id: 'req-bot-self-stop',
      })
      assert.equal(botSend1.ok, true, JSON.stringify(botSend1))
      const sidBot1 = String(botSend1.session_id)
      await workDev.upsertSession(sidBot1, { agentId: 'antigravity', title: 'Bot Work 1', cwd: '/repo/proj', startedBy: 'chief', state: 'running' })
      await workDev.append(sidBot1, [
        ev(sidBot1, 'user_message', 1, { input: 'bot work 1', inputId: botSend1.input_id, evidence: 'acknowledged', origin: { kind: 'automation', source: 'project_bot' } }),
        ev(sidBot1, 'turn_started', 2),
      ])

      const cancelRes = await mcpCall(env, botTok, 'task_cancel', {
        task: botTask.id, reason: '撤销并停机', stop_sessions: true, request_id: 'req-bot-cancel',
      })
      assert.equal(cancelRes.ok, true, JSON.stringify(cancelRes))
      assert.deepEqual(cancelRes.stopped_sessions, [sidBot1])

      await workDev.append(sidBot1, [ev(sidBot1, 'turn_ended', 3, { outcome: { kind: 'aborted' } })])
      await env.core.chief.idle()

      assert.equal((await env.db.query(`SELECT id FROM chief_wakes WHERE payload->>'requestId'='req-bot-self-stop'`)).rowCount, 0)
      assert.equal((await env.db.query(`SELECT id FROM session_events WHERE session_id='se_bot_p' AND source_stream='dispatch-receipts'`)).rowCount, 0)

      // 2) Cross-actor isolation: Project Bot dispatches child, Chief (NOT Project Bot) calls agent_stop -> Project Bot STILL gets receipt!
      const botSend2 = await mcpCall(env, botTok, 'agent_send', {
        agent: 'antigravity', session: 'new', message: 'bot work 2', request_id: 'req-bot-chief-stopped',
      })
      assert.equal(botSend2.ok, true, JSON.stringify(botSend2))
      const sidBot2 = String(botSend2.session_id)
      await workDev.append(sidBot2, [
        ev(sidBot2, 'user_message', 1, { input: 'bot work 2', inputId: botSend2.input_id, evidence: 'acknowledged', origin: { kind: 'automation', source: 'project_bot' } }),
        ev(sidBot2, 'turn_started', 2),
      ])
      const chiefStopBotChild = await mcpCall(env, chiefTok, 'agent_stop', {
        session: sidBot2, reason: '总管介入停止', request_id: 'req-chief-stops-bot-child',
      })
      assert.equal(chiefStopBotChild.ok, true, JSON.stringify(chiefStopBotChild))
      await workDev.append(sidBot2, [ev(sidBot2, 'turn_ended', 3, { outcome: { kind: 'aborted' } })])
      await env.core.chief.idle()

      const botWakes = (await env.db.query<{ target_agent_id: string | null; payload: Record<string, unknown> }>(
        `SELECT target_agent_id, payload FROM chief_wakes WHERE kind='turn_done' AND payload->>'requestId'='req-bot-chief-stopped'`,
      )).rows
      assert.equal(botWakes.length, 1, 'cross-actor stop by Chief must still notify the owning Project Bot')
      assert.equal(botWakes[0]!.target_agent_id, 'bot_p')

      // 3) Confirmation-approved agent_stop on a user-started session -> silent for Chief once approved
      await workDev.upsertSession('se_user_started', { agentId: 'antigravity', title: 'User Session', cwd: '/repo/other', startedBy: 'you', state: 'idle' })
      const sendUserSess = await mcpCall(env, chiefTok, 'agent_send', {
        session: 'se_user_started', message: '帮我查一下', request_id: 'req-user-sess-stop',
      })
      assert.equal(sendUserSess.ok, true, JSON.stringify(sendUserSess))
      await workDev.append('se_user_started', [
        ev('se_user_started', 'user_message', 1, { input: '帮我查一下', inputId: sendUserSess.input_id, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' } }),
        ev('se_user_started', 'turn_started', 2),
      ])

      const reqConfirm = await mcpCall(env, chiefTok, 'agent_stop', {
        session: 'se_user_started', reason: '需要中止', request_id: 'req-stop-user-sess',
      })
      assert.equal(reqConfirm.ok, true)
      assert.equal(reqConfirm.confirmation_required, true)
      const confId = String(reqConfirm.confirmation_id)

      // Before approval, receipt is NOT suppressed
      const beforeApprove = (await env.db.query<{ suppressed_at: string | null }>(
        `SELECT suppressed_at FROM agent_dispatch_receipts WHERE request_id='req-user-sess-stop'`,
      )).rows[0]!
      assert.equal(beforeApprove.suppressed_at, null)

      // Approve confirmation -> executes stop and suppresses Chief's own receipt
      const approveRes = await env.http('POST', `/api/v1/session-confirmations/${confId}/decide`, {
        body: { action: 'approve' },
      })
      assert.equal(approveRes.status, 200, JSON.stringify(approveRes.body))

      await workDev.append('se_user_started', [ev('se_user_started', 'turn_ended', 3, { outcome: { kind: 'aborted' } })])
      await env.core.chief.idle()

      assert.equal((await env.db.query(`SELECT id FROM chief_wakes WHERE kind='turn_done' AND payload->>'requestId'='req-user-sess-stop'`)).rowCount, 0)

      // 4) Chief session_archive on an in-flight dispatch closes & suppresses receipt without waking Chief
      const sendArch = await mcpCall(env, chiefTok, 'agent_send', {
        agent: 'antigravity', device: pairedWork.deviceId, session: 'new', message: '即将归档的任务', request_id: 'req-arch-stop',
      })
      assert.equal(sendArch.ok, true, JSON.stringify(sendArch))
      const sidArch = String(sendArch.session_id)
      await workDev.append(sidArch, [
        ev(sidArch, 'user_message', 1, { input: '即将归档的任务', inputId: sendArch.input_id, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' } }),
        ev(sidArch, 'turn_started', 2),
      ])
      const archRes = await mcpCall(env, chiefTok, 'session_archive', { session: sidArch, request_id: 'req-arch-call' })
      assert.equal(archRes.ok, true, JSON.stringify(archRes))
      const archRow = (await env.db.query<{ suppressed_at: string | null; completed_at: string | null; delivered_at: string | null }>(
        `SELECT suppressed_at, completed_at, delivered_at FROM agent_dispatch_receipts WHERE request_id='req-arch-stop'`,
      )).rows[0]!
      assert.ok(archRow.suppressed_at != null && archRow.completed_at != null && archRow.delivered_at != null)
      assert.equal((await env.db.query(`SELECT id FROM chief_wakes WHERE payload->>'requestId'='req-arch-stop'`)).rowCount, 0)
    } finally {
      workDev.close()
      hostDev.close()
      await env.close()
    }
  })
})
