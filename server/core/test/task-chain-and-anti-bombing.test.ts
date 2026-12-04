/**
 * End-to-end Core regression suite for the P0 / P1 / P2 task-chain & anti-message-bombing fixes:
 *   - P0-1/P0-2: todoLaunchCall atomic rollback (openSession & deliver failures leave 0 orphan tasks),
 *                duplicate-launch guard (E_ALREADY_LAUNCHED), unbound queued task reuse, and Project Bot origin/receipt ownership.
 *   - P0-3:      task_cancel MCP tool (Chief & scoped Project Bot, batch cancel, stop_sessions, cross-project E_FORBIDDEN, terminal E_TODO_CLOSED).
 *   - P0-4:      TaskService.cleanupOrphanQueued() & buildChiefBoard honest unbound-queued labeling.
 *   - P1-2..6:   project_dispatch(reply_to='none'), project_escalate priority & 5-min dedupe, same-turn turn_done suppression in deliverReceipts,
 *                WakeDispatcher Chief coordination coalescing + [防刷屏提示], and SessionStore [NO_REPLY] last_preview suppression.
 *   - P2-1:      Channel/auth/gateway fault classification, healthy_alternatives hint, and short-window circuit breaker.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, nodeHello, TestDevice, ev, stopShared, ADMIN, type Env } from './helpers.ts'
import { buildChiefBoard } from '../src/chief/board.ts'
import { deliverReceipts } from '../src/chief/receipts.ts'
import { WakeDispatcher } from '../src/chief/wake-dispatcher.ts'
import { commit, SYSTEM_SESSION } from '../src/docs/commit.ts'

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

function wireStandardHandlers(device: TestDevice, opts: { defaultCwd?: string } = {}) {
  const opens: any[] = []
  const sends: any[] = []
  const stops: any[] = []
  const archives: any[] = []
  const sessions = new Map<string, Record<string, unknown>>()

  device.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: 'dev', cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  device.handlers.set('node.session.open', (p: any) => {
    opens.push(p)
    const meta = {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      state: 'idle',
      startedBy: p.startedBy ?? 'you',
      writes: p.writes,
      ...(p.cwd ? { cwd: p.cwd } : opts.defaultCwd ? { cwd: opts.defaultCwd } : {}),
    }
    sessions.set(p.sessionId, meta)
    return { session: meta }
  })
  device.handlers.set('node.session.send', (p: any) => {
    sends.push(p)
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  device.handlers.set('node.session.stop', (p: any) => {
    stops.push(p)
    return { stopped: true, droppedInputs: 0 }
  })
  device.handlers.set('node.session.archive', (p: any) => {
    archives.push(p)
    return { archived: true }
  })
  device.handlers.set('node.bot.create', (p: any) => ({ agent: botDecl('bot_prj_' + Math.random().toString(36).slice(2, 6), p.name) }))
  device.handlers.set('node.bot.delete', () => ({ deleted: true }))
  return { opens, sends, stops, archives, sessions }
}

describe('P0 / P1 / P2 task-chain integrity, channel breaker, and anti-message-bombing', () => {
  test('P0-1/2 + P2-1: todoLaunch rollback on openSession/deliver failure, channel fault breaker, dedupe, reuse, and Project Bot origin/receipt', async () => {
    let clock = Date.parse('2026-12-04T12:00:00+08:00')
    const env = await makeEnv({}, { chiefNow: () => clock, docNow: () => clock })
    const chiefTok = await pairChiefToken(env)
    const pairedDev = await env.pairDevice('dev-work')
    const pairedHost = await env.pairDevice('dev-host')
    const workDev = new TestDevice(env, pairedDev.token, 'dev-work')
    const hostDev = new TestDevice(env, pairedHost.token, 'dev-host')

    try {
      const workH = wireStandardHandlers(workDev, { defaultCwd: '/repo/anywhere' })
      wireStandardHandlers(hostDev)
      workDev.agents = [cliDecl('antigravity', 'Antigravity'), cliDecl('claude', 'Claude Code')]
      hostDev.agents = [superDecl('chief', 'Anywhere'), botDecl('bot_prj_a', 'AnywhereAI 项目总管')]
      await workDev.connect()
      await hostDev.connect()
      await hostDev.upsertSession('se_chief', { agentId: 'chief', title: 'Anywhere' })
      await hostDev.upsertSession('se_bot_a', { agentId: 'bot_prj_a', title: 'AnywhereAI 项目总管' })

      // Create managed project bound to workDev + bot_prj_a
      const projRes = await env.http('POST', '/api/v1/projects', {
        body: {
          name: 'AnywhereAI',
          deviceId: pairedDev.deviceId,
          rootPath: '/repo/anywhere',
          docPath: 'projects/anywhere/README',
          defaultAgentId: 'antigravity',
          defaultPermission: 'full',
          autonomyMode: 'auto_all',
        },
      })
      assert.equal(projRes.status, 201, JSON.stringify(projRes.body))
      const projId = projRes.body.project.id as string
      await env.db.query(
        `UPDATE projects SET bot_agent_id='bot_prj_a', bot_device_id=$2, bot_session_id='se_bot_a' WHERE id=$1`,
        [projId, pairedHost.deviceId],
      )
      const provRes = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefTok,
        body: { agentId: 'bot_prj_a', projectId: projId },
      })
      assert.equal(provRes.status, 200, JSON.stringify(provRes.body))
      const botTok = provRes.body.token as string

      // Seed project doc with two open todos
      const c = await commit(
        {
          session: SYSTEM_SESSION,
          lang: 'zh',
          source: 'human',
          writes: [{
            path: 'projects/anywhere/README',
            body: [
              '---',
              'type: project',
              'created: 2026-12-04',
              '---',
              '# AnywhereAI',
              '',
              '## 目标',
              '验证任务链完整性与防消息轰炸机制。',
              '',
              '## 下一步',
              '- 核实配额异常并清理残留任务',
              '',
              '## 待办',
              '- [ ] 核实配额异常 <!-- todo:td_quota_1 -->',
              '- [ ] 清理历史残留任务 <!-- todo:td_reuse_1 -->',
              '',
              '## 近期日志',
              '- 2026-12-04: 初始化测试项目文档',
              '',
            ].join('\n'),
            base_revision: 0,
          }],
        },
        { db: env.db, now: () => clock },
      )
      assert.equal(c.ok, true)

      // 1) Simulate Antigravity failing at openSession with auth/ACP error twice
      let openFailureCount = 0
      const origOpen = workDev.handlers.get('node.session.open')!
      workDev.handlers.set('node.session.open', (p: any) => {
        if (p.agentId === 'antigravity') {
          openFailureCount++
          const err: any = new Error(openFailureCount === 1 ? 'ACP connection closed' : 'Authentication required')
          err.code = 'E_AGENT_UNAVAILABLE'
          throw err
        }
        return origOpen(p)
      })

      const fail1 = await mcpCall(env, botTok, 'agent_send', {
        todo_id: 'td_quota_1',
        doc_path: 'projects/anywhere/README',
        agent: 'antigravity',
        request_id: 'req-ag-fail-1',
      })
      assert.equal(fail1.ok, false)
      assert.equal(fail1.code, 'E_AGENT_UNAVAILABLE')
      assert.equal(fail1.details?.fault_class, 'channel_unavailable')
      assert.equal(fail1.details?.retryable_with_new_task, false)
      assert.deepEqual(fail1.details?.healthy_alternatives, ['claude'])

      // ZERO orphan tasks created on openSession failure!
      assert.equal((await env.db.query(`SELECT id FROM tasks`)).rowCount, 0, 'openSession failure must leave 0 orphan tasks')

      clock += 10_000
      const fail2 = await mcpCall(env, botTok, 'agent_send', {
        todo_id: 'td_quota_1',
        doc_path: 'projects/anywhere/README',
        agent: 'antigravity',
        request_id: 'req-ag-fail-2',
      })
      assert.equal(fail2.ok, false)
      assert.equal(fail2.code, 'E_AGENT_UNAVAILABLE')
      assert.equal(fail2.details?.fault_class, 'auth_required')
      assert.equal((await env.db.query(`SELECT id FROM tasks`)).rowCount, 0)

      // 2) 3rd attempt within 2 min hits short-window circuit breaker BEFORE calling node.session.open!
      clock += 5_000
      const opensBeforeBreaker = openFailureCount
      const fail3 = await mcpCall(env, botTok, 'agent_send', {
        todo_id: 'td_quota_1',
        doc_path: 'projects/anywhere/README',
        agent: 'antigravity',
        request_id: 'req-ag-fail-3',
      })
      assert.equal(fail3.ok, false)
      assert.equal(fail3.code, 'E_AGENT_UNAVAILABLE')
      assert.equal(fail3.details?.reason, 'channel_circuit_open')
      assert.equal(fail3.details?.retryable_with_new_task, false)
      assert.deepEqual(fail3.details?.healthy_alternatives, ['claude'])
      assert.equal(openFailureCount, opensBeforeBreaker, 'circuit breaker must fail fast without calling device openSession')

      // 3) Simulate deliver failure on Claude (501 gateway error) AFTER openSession succeeds:
      //    must roll back newly created task -> cancelled AND archive the empty session!
      const origSend = workDev.handlers.get('node.session.send')!
      let failClaudeSendOnce = true
      workDev.handlers.set('node.session.send', (p: any) => {
        if (failClaudeSendOnce) {
          failClaudeSendOnce = false
          const err: any = new Error('upstream inference gateway 501 bad gateway')
          err.code = 'E_AGENT_UNAVAILABLE'
          throw err
        }
        return origSend(p)
      })

      const deliverFail = await mcpCall(env, botTok, 'agent_send', {
        todo_id: 'td_quota_1',
        doc_path: 'projects/anywhere/README',
        agent: 'claude',
        request_id: 'req-claude-deliver-fail',
      })
      assert.equal(deliverFail.ok, false)
      assert.equal(deliverFail.code, 'E_AGENT_UNAVAILABLE')
      assert.equal(deliverFail.details?.fault_class, 'gateway_error')
      assert.equal(deliverFail.details?.task_rolled_back, true)
      assert.equal(workH.archives.length, 1, 'empty session opened before failed deliver must be archived on rollback')
      const rolledTasks = (await env.db.query<{ state: string }>(`SELECT state FROM tasks`)).rows
      assert.equal(rolledTasks.length, 1)
      assert.equal(rolledTasks[0]!.state, 'cancelled', 'task created before deliver failure must be rolled back to cancelled')
      assert.equal((await env.db.query(`SELECT request_id FROM agent_dispatch_receipts`)).rowCount, 0, 'uncommitted receipt must be deleted on rollback')

      // 4) Switch to healthy Claude -> succeeds, creates 1 running task, origin='bot', reply_to='bot' receipt
      clock += 5_000
      const okLaunch = await mcpCall(env, botTok, 'agent_send', {
        todo_id: 'td_quota_1',
        doc_path: 'projects/anywhere/README',
        agent: 'claude',
        request_id: 'req-claude-ok',
      })
      assert.equal(okLaunch.ok, true, JSON.stringify(okLaunch))
      assert.ok(okLaunch.task_id)
      assert.ok(okLaunch.session_id)
      const taskRow = (await env.db.query<{ state: string; origin: string; created_by: string }>(`SELECT state, origin, created_by FROM tasks WHERE id=$1`, [okLaunch.task_id])).rows[0]!
      assert.equal(taskRow.state, 'running')
      assert.equal(taskRow.origin, 'bot')
      const receiptRow = (await env.db.query<{ reply_to: string; task_id: string }>(`SELECT reply_to, task_id FROM agent_dispatch_receipts WHERE request_id='req-claude-ok'`)).rows[0]!
      assert.equal(receiptRow.reply_to, 'bot')
      assert.equal(receiptRow.task_id, okLaunch.task_id)

      // 5) Retrying todoLaunch on the same active todo_id is rejected with E_ALREADY_LAUNCHED (no duplicate task)
      const dupLaunch = await mcpCall(env, botTok, 'agent_send', {
        todo_id: 'td_quota_1',
        doc_path: 'projects/anywhere/README',
        agent: 'claude',
        request_id: 'req-claude-dup',
      })
      assert.equal(dupLaunch.ok, false)
      assert.equal(dupLaunch.code, 'E_ALREADY_LAUNCHED')

      // 6) Unbound queued task reuse: pre-existing unbound queued task on td_reuse_1 is REUSED (task_reused: true)
      const preQueued = await env.core.chief.tasks.create('agent:bot_prj_a', {
        title: '清理历史残留任务',
        goal: '清理历史残留任务',
        origin: 'bot',
        deviceId: pairedDev.deviceId,
        agentId: 'antigravity',
      })
      // Launch referencing that unbound queued task explicitly via `task`
      const reuseLaunch = await mcpCall(env, botTok, 'agent_send', {
        todo_id: 'td_reuse_1',
        doc_path: 'projects/anywhere/README',
        task: preQueued.id,
        agent: 'claude',
        request_id: 'req-reuse-ok',
      })
      assert.equal(reuseLaunch.ok, true, JSON.stringify(reuseLaunch))
      assert.equal(reuseLaunch.task_id, preQueued.id)
      assert.equal(reuseLaunch.task_reused, true)

      // Suppress unused warning on chiefTok while confirming Chief can also inspect
      const boardRes = await mcpCall(env, chiefTok, 'chief_board', {})
      assert.equal(boardRes.ok, true)
    } finally {
      workDev.close()
      hostDev.close()
      await env.close()
    }
  })

  test('P0-3 & P0-4: task_cancel (single/batch/stop_sessions/scope/terminal), cleanupOrphanQueued, and honest board labels', async () => {
    let clock = Date.parse('2026-12-04T12:10:00+08:00')
    const env = await makeEnv({}, { chiefNow: () => clock, docNow: () => clock })
    const chiefTok = await pairChiefToken(env)
    const pairedDevA = await env.pairDevice('dev-a')
    const pairedDevB = await env.pairDevice('dev-b')
    const pairedHost = await env.pairDevice('dev-host-2')
    const devA = new TestDevice(env, pairedDevA.token, 'dev-a')
    const devB = new TestDevice(env, pairedDevB.token, 'dev-b')
    const hostDev = new TestDevice(env, pairedHost.token, 'dev-host-2')

    try {
      const hA = wireStandardHandlers(devA, { defaultCwd: '/repo/a' })
      wireStandardHandlers(devB, { defaultCwd: '/repo/b' })
      wireStandardHandlers(hostDev)
      devA.agents = [cliDecl('claude', 'Claude')]
      devB.agents = [cliDecl('claude', 'Claude')]
      hostDev.agents = [superDecl('chief', 'Anywhere'), botDecl('bot_a', 'ProjA Bot')]
      await devA.connect()
      await devB.connect()
      await hostDev.connect()
      await hostDev.upsertSession('se_chief', { agentId: 'chief', title: 'Anywhere' })
      await hostDev.upsertSession('se_bot_a', { agentId: 'bot_a', title: 'ProjA Bot' })

      const projARes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'ProjA', deviceId: pairedDevA.deviceId, rootPath: '/repo/a', autonomyMode: 'auto_all' },
      })
      assert.equal(projARes.status, 201, JSON.stringify(projARes.body))
      const projAId = projARes.body.project.id as string
      await env.db.query(`UPDATE projects SET bot_agent_id='bot_a', bot_device_id=$2, bot_session_id='se_bot_a' WHERE id=$1`, [projAId, pairedHost.deviceId])
      const provARes = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefTok,
        body: { agentId: 'bot_a', projectId: projAId },
      })
      assert.equal(provARes.status, 200, JSON.stringify(provARes.body))
      const botATok = provARes.body.token as string

      // Create tasks:
      //  - tOrphanA1, tOrphanA2: unbound queued tasks on ProjA's device
      //  - tOrphanB: unbound queued task on foreign device B
      //  - tProposal: proposal-gated queued task (must NOT be auto-cleaned)
      //  - tRunningA: running task with live session on devA
      //  - tDone: completed task (cannot be cancelled)
      const tOrphanA1 = await env.core.chief.tasks.create('agent:bot_a', { title: 'Orphan A1', goal: 'g', origin: 'bot', deviceId: pairedDevA.deviceId, agentId: 'claude' })
      const tOrphanA2 = await env.core.chief.tasks.create('agent:bot_a', { title: 'Orphan A2', goal: 'g', origin: 'bot', deviceId: pairedDevA.deviceId, agentId: 'claude' })
      const tOrphanB = await env.core.chief.tasks.create('chief', { title: 'Foreign B', goal: 'g', origin: 'chief', deviceId: pairedDevB.deviceId, agentId: 'claude' })
      const tProposal = await env.core.chief.tasks.create('chief', { title: 'Awaiting Approval', goal: 'g', origin: 'chief', deviceId: pairedDevA.deviceId, agentId: 'claude' })
      await env.db.query(`UPDATE tasks SET proposal_id='prp_wait_1' WHERE id=$1`, [tProposal.id])
      const tRunningA = await env.core.chief.tasks.create('agent:bot_a', { title: 'Running A', goal: 'g', origin: 'bot', deviceId: pairedDevA.deviceId, agentId: 'claude' })
      await devA.upsertSession('se_run_a', { agentId: 'claude', title: 'Run A', cwd: '/repo/a', startedBy: 'chief', state: 'running' })
      await devA.append('se_run_a', [ev('se_run_a', 'turn_started', 1)])
      await env.db.query(`UPDATE sessions SET task_id=$1 WHERE id='se_run_a'`, [tRunningA.id])
      await env.core.chief.tasks.bindSession(tRunningA.id, 'se_run_a')
      const tDone = await env.core.chief.tasks.create('chief', { title: 'Already Done', goal: 'g', origin: 'chief', deviceId: pairedDevA.deviceId, agentId: 'claude' })
      await env.core.chief.tasks.accept(tDone.id, ['ok'], 'finished')

      // 1) Board honestly labels unbound queued vs proposal-gated queued tasks
      const board = await buildChiefBoard(env.db, { now: clock })
      assert.match(board.text, /unbound\(no-session; not auto-running, use task_cancel\) "Orphan A1"/)
      assert.match(board.text, /queued\(awaiting-approval\) "Awaiting Approval"/)

      // 2) Project Bot A CANNOT cancel Foreign B's unbound task -> E_FORBIDDEN
      const forbidRes = await mcpCall(env, botATok, 'task_cancel', { task: tOrphanB.id, reason: 'cross-project probe' })
      assert.equal(forbidRes.ok, false)
      assert.equal(forbidRes.code, 'E_FORBIDDEN')

      // 3) Project Bot A CAN batch-cancel its own orphan tasks + running task with stop_sessions=true
      const cancelA = await mcpCall(env, botATok, 'task_cancel', {
        tasks: [tOrphanA1.id, tRunningA.id],
        reason: 'cleanup duplicates',
        stop_sessions: true,
        request_id: 'req-cancel-a',
      })
      assert.equal(cancelA.ok, true, JSON.stringify(cancelA))
      assert.equal(cancelA.cancelled_count, 2)
      assert.deepEqual(cancelA.stopped_sessions, ['se_run_a'])
      assert.equal(hA.stops.length, 1)

      // 4) Idempotent re-cancel on already cancelled task succeeds with already_cancelled=true
      const cancelAgain = await mcpCall(env, chiefTok, 'task_cancel', { task: tOrphanA1.id })
      assert.equal(cancelAgain.ok, true)
      assert.equal(cancelAgain.cancelled[0].already_cancelled, true)

      // 5) Refuses cancelling a done task -> E_TODO_CLOSED
      const cancelDone = await mcpCall(env, chiefTok, 'task_cancel', { task: tDone.id })
      assert.equal(cancelDone.ok, false)
      assert.equal(cancelDone.code, 'E_TODO_CLOSED')

      // 6) cleanupOrphanQueued: does NOT clean fresh orphans (< 5 min); DOES clean stale orphans (> 5 min)
      //    while keeping proposal-gated tProposal untouched!
      const cleanedEarly = await env.core.chief.tasks.cleanupOrphanQueued({ minAgeMs: 5 * 60_000, now: clock + 60_000 })
      assert.equal(cleanedEarly, 0)

      const cleanedLate = await env.core.chief.tasks.cleanupOrphanQueued({ minAgeMs: 5 * 60_000, now: clock + 6 * 60_000 })
      assert.equal(cleanedLate, 2)
      assert.equal((await env.core.chief.tasks.get(tOrphanA2.id))?.state, 'cancelled')
      assert.equal((await env.core.chief.tasks.get(tOrphanB.id))?.state, 'cancelled')
      assert.equal((await env.core.chief.tasks.get(tProposal.id))?.state, 'queued', 'proposal-gated task must not be cleaned as orphan')
    } finally {
      devA.close()
      devB.close()
      hostDev.close()
      await env.close()
    }
  })

  test('P1-2..6: project_dispatch(reply_to=none), escalation priority/dedupe, same-turn turn_done suppression, WakeDispatcher coalescing, and [NO_REPLY] preview suppression', async () => {
    let clock = Date.parse('2026-12-04T12:20:00+08:00')
    const env = await makeEnv({}, { chiefNow: () => clock, docNow: () => clock })
    const chiefTok = await pairChiefToken(env)
    const pairedDev = await env.pairDevice('dev-p1')
    const pairedHost = await env.pairDevice('dev-host-p1')
    const workDev = new TestDevice(env, pairedDev.token, 'dev-p1')
    const hostDev = new TestDevice(env, pairedHost.token, 'dev-host-p1')

    try {
      // Pause background auto-drain so we control exact WakeDispatcher drain boundaries for coalescing assertions
      env.core.chief.wakes.setOnEnqueued(undefined)
      await env.core.chief.wakeDispatcher.stop()

      wireStandardHandlers(workDev, { defaultCwd: '/repo/p1' })
      const hostH = wireStandardHandlers(hostDev)
      workDev.agents = [cliDecl('claude', 'Claude')]
      hostDev.agents = [superDecl('chief', 'Anywhere'), botDecl('bot_p1', 'AnywhereAI 项目总管')]
      await workDev.connect()
      await hostDev.connect()
      await hostDev.upsertSession('se_chief', { agentId: 'chief', title: 'Anywhere' })
      await env.db.query(`UPDATE sessions SET last_at=$1 WHERE id='se_chief'`, [clock - 300_000])
      await hostDev.upsertSession('se_bot_p1', { agentId: 'bot_p1', title: 'AnywhereAI 项目总管' })
      await env.core.chief.proactivity.update({ enabled: true, timezone: 'Asia/Shanghai', quietStart: '23:00', quietEnd: '07:30', quietMinPriority: 80 })

      const projRes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'AnywhereAI', deviceId: pairedDev.deviceId, rootPath: '/repo/p1', autonomyMode: 'auto_all' },
      })
      assert.equal(projRes.status, 201, JSON.stringify(projRes.body))
      const projId = projRes.body.project.id as string
      await env.db.query(`UPDATE projects SET bot_agent_id='bot_p1', bot_device_id=$2, bot_session_id='se_bot_p1' WHERE id=$1`, [projId, pairedHost.deviceId])
      const provRes = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefTok,
        body: { agentId: 'bot_p1', projectId: projId },
      })
      assert.equal(provRes.status, 200, JSON.stringify(provRes.body))
      const botTok = provRes.body.token as string

      // 1) project_dispatch(reply_to='none'): creates ZERO receipts and frames message with [单向同步 · 无需回复总管]
      const fyiRes = await mcpCall(env, chiefTok, 'project_dispatch', {
        project: projId,
        goal: '已知悉 4 条任务，无需回复确认',
        done_when: ['记录规则即可'],
        reply_to: 'none',
        request_id: 'req-fyi-none',
      })
      assert.equal(fyiRes.ok, true, JSON.stringify(fyiRes))
      assert.equal((await env.db.query(`SELECT request_id FROM agent_dispatch_receipts WHERE request_id='req-fyi-none'`)).rowCount, 0)
      assert.match(String(hostH.sends.at(-1)?.text ?? ''), /\[单向同步 · 无需回复总管\]/)

      // 2) project_dispatch(reply_to='chief') + same-turn project_escalate:
      //    includes [回执提示], links inFlightDispatchRequestId, and deliverReceipts suppresses redundant turn_done wake!
      const dispChief = await mcpCall(env, chiefTok, 'project_dispatch', {
        project: projId,
        goal: '核查重复任务成因',
        done_when: ['给出成因'],
        reply_to: 'chief',
        request_id: 'req-disp-chief',
      })
      assert.equal(dispChief.ok, true, JSON.stringify(dispChief))
      const dispInputId = String(hostH.sends.at(-1)?.inputId ?? '')
      assert.ok(dispInputId)
      assert.match(String(hostH.sends.at(-1)?.text ?? ''), /\[回执提示\]/)

      // Project Bot calls project_escalate(kind='blocker') during this turn (routine blocker -> priority 75, NOT 82!)
      const esc1 = await mcpCall(env, botTok, 'project_escalate', {
        kind: 'blocker',
        subject: '请撤销 4 条重复任务',
        summary: '工具侧已定位成因',
        request_id: 'req-esc-1',
      })
      assert.equal(esc1.ok, true, JSON.stringify(esc1))
      assert.equal(esc1.wake_enqueued, true, JSON.stringify(esc1))
      const esc1Row = (await env.db.query<{ priority: number; payload: Record<string, unknown> }>(
        `SELECT priority, payload FROM chief_wakes WHERE id=$1`,
        [esc1.wake_id],
      )).rows[0]!
      assert.equal(esc1Row.priority, 75, 'routine blocker without urgency=urgent must use priority 75 (respects cooldown)')
      assert.equal(esc1Row.payload.inFlightDispatchRequestId, 'req-disp-chief')

      // Duplicate subject (even with extra whitespace) within 5 min -> deduplicated!
      clock += 10_000
      const escDup = await mcpCall(env, botTok, 'project_escalate', {
        kind: 'blocker',
        subject: '  请撤销   4 条重复任务 ',
        summary: '再次重复上抛',
        request_id: 'req-esc-dup',
      })
      assert.equal(escDup.ok, true)
      assert.equal(escDup.deduplicated, true)
      assert.equal(escDup.wake_enqueued, false)
      assert.equal(escDup.wake_skipped_reason, 'duplicate')

      // Different subject routine blocker within 60s -> hits per-project 60s cooldown!
      const escCooldown = await mcpCall(env, botTok, 'project_escalate', {
        kind: 'blocker',
        subject: '另一条常规阻塞',
        summary: '测试冷却',
        request_id: 'req-esc-cool',
      })
      assert.equal(escCooldown.ok, true)
      assert.equal(escCooldown.wake_enqueued, false)
      assert.equal(escCooldown.wake_skipped_reason, 'cooldown')

      // Explicit urgency='urgent' gets priority 82 and pierces 60s cooldown!
      const escUrgent = await mcpCall(env, botTok, 'project_escalate', {
        kind: 'blocker',
        urgency: 'urgent',
        subject: 'SEV-1 线上事故',
        summary: '立即介入',
        request_id: 'req-esc-urg',
      })
      assert.equal(escUrgent.ok, true)
      assert.equal(escUrgent.wake_enqueued, true)
      const escUrgRow = (await env.db.query<{ priority: number }>(`SELECT priority FROM chief_wakes WHERE id=$1`, [escUrgent.wake_id])).rows[0]!
      assert.equal(escUrgRow.priority, 82)

      // Now finish the Project Bot's turn for `req-disp-chief`: deliverReceipts MUST suppress redundant turn_done wake!
      await hostDev.append('se_bot_p1', [
        ev('se_bot_p1', 'user_message', 1, { input: '核查重复任务成因', inputId: dispInputId, evidence: 'acknowledged' }),
        ev('se_bot_p1', 'turn_started', 2),
        ev('se_bot_p1', 'text_delta', 3, { text: '已经上抛给总管处理。', messageId: 'm_p1' }),
        ev('se_bot_p1', 'turn_ended', 4, { outcome: { kind: 'completed' } }),
      ])
      await deliverReceipts(env.hub, env.core.chief.events)
      const turnDoneWakes = (await env.db.query(`SELECT id FROM chief_wakes WHERE kind='turn_done' AND target_agent_id IS NULL`)).rows
      assert.equal(turnDoneWakes.length, 0, 'redundant turn_done wake must be suppressed when project_escalation already fired in the same turn')

      // 3) WakeDispatcher coalescing: enqueue a 3rd Chief coordination wake so 3 ready Chief wakes exist,
      //    then drain -> MUST deliver ONE combined message `[后台协作汇总（共 3 条）]` + `[防刷屏提示]` + ONE notification!
      await env.core.chief.wakes.enqueue({
        kind: 'bot_notice',
        priority: 72,
        text: '文献助理同步：已完成初筛',
        targetAgentId: null,
        dedupeKey: 'coalesce-notice-1',
      })
      const chiefSendsBefore = hostH.sends.filter((s) => s.sessionId === 'se_chief').length
      const notifsBefore = (await env.db.query(`SELECT id FROM user_notifications`)).rowCount ?? 0

      const dispatcher = new WakeDispatcher({ hub: env.hub, wakes: env.core.chief.wakes, log: env.hub.log })
      dispatcher.kick()
      await dispatcher.idle()

      const chiefSendsAfter = hostH.sends.filter((s) => s.sessionId === 'se_chief')
      assert.equal(chiefSendsAfter.length - chiefSendsBefore, 1, '3 simultaneous Chief coordination wakes must coalesce into 1 single delivery')
      const batchText = String(chiefSendsAfter.at(-1)?.text ?? '')
      assert.match(batchText, /\[后台协作汇总（共 3 条）\]/)
      assert.match(batchText, /\[防刷屏提示\]/)
      assert.match(batchText, /\[NO_REPLY\]/)
      const notifsAfter = (await env.db.query<{ title: string }>(`SELECT title FROM user_notifications ORDER BY id DESC`)).rows
      assert.equal(notifsAfter.length - notifsBefore, 1, 'coalesced batch must emit at most 1 consolidated notification')
      assert.match(notifsAfter[0]!.title, /后台协作汇总/)

      // 4) Single Chief coordination wake gets [防刷屏提示] appended
      await env.core.chief.wakes.enqueue({
        kind: 'bot_notice',
        priority: 70,
        text: '单条后台通知',
        targetAgentId: null,
        dedupeKey: 'single-notice-1',
      })
      dispatcher.kick()
      await dispatcher.idle()
      const singleText = String(hostH.sends.filter((s) => s.sessionId === 'se_chief').at(-1)?.text ?? '')
      assert.match(singleText, /单条后台通知/)
      assert.match(singleText, /\[防刷屏提示\]/)

      // 5) SessionStore ignores [NO_REPLY] / `[PASS]` when updating sessions.last_preview
      await hostDev.append('se_chief', [
        ev('se_chief', 'turn_started', 10),
        ev('se_chief', 'text_delta', 11, { text: '这是一条有价值的回复', messageId: 'm_real_1' }),
        ev('se_chief', 'turn_ended', 12, { outcome: { kind: 'completed' } }),
      ])
      assert.equal((await env.db.query<{ last_preview: string }>(`SELECT last_preview FROM sessions WHERE id='se_chief'`)).rows[0]?.last_preview, '这是一条有价值的回复')

      await hostDev.append('se_chief', [
        ev('se_chief', 'turn_started', 13),
        ev('se_chief', 'text_delta', 14, { text: '[NO_REPLY]', messageId: 'm_silent_1' }),
        ev('se_chief', 'turn_ended', 15, { outcome: { kind: 'completed' } }),
      ])
      assert.equal(
        (await env.db.query<{ last_preview: string }>(`SELECT last_preview FROM sessions WHERE id='se_chief'`)).rows[0]?.last_preview,
        '这是一条有价值的回复',
        '[NO_REPLY] must not overwrite sessions.last_preview',
      )

      await hostDev.append('se_chief', [
        ev('se_chief', 'turn_started', 16),
        ev('se_chief', 'text_delta', 17, { text: '`[PASS]`', messageId: 'm_silent_2' }),
        ev('se_chief', 'turn_ended', 18, { outcome: { kind: 'completed' } }),
      ])
      assert.equal(
        (await env.db.query<{ last_preview: string }>(`SELECT last_preview FROM sessions WHERE id='se_chief'`)).rows[0]?.last_preview,
        '这是一条有价值的回复',
        '`[PASS]` must not overwrite sessions.last_preview',
      )
    } finally {
      workDev.close()
      hostDev.close()
      await env.close()
    }
  })
})
