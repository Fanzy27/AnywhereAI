import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, TestDevice, ev, waitFor, type Env } from './helpers.ts'
import { SourcesService } from '../src/sources/service.ts'
import { buildWindows } from '../src/extract/windows.ts'
import { MONITOR_BOT_TOOLS } from '../src/extract/worker.ts'
import { promoteTimedOutDraftAcceptances } from '../src/proposals/service.ts'

let tmpDir: string
let env: Env

before(async () => {
  tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-iter3-worker-e2e-')))
  env = await makeEnv({
    AA_DATA_DIR: tmpDir,
    AA_MONITOR_MODE: 'bot',
    AA_MONITOR_AGENT_ID: 'ag_monitor',
    AA_MONITOR_WORKER_SESSIONS: 'true',
    AA_EXTRACT_SCREEN: 'false',
    AA_MONITOR_WORKER_ARCHIVE_MIN: '1',
    AA_CHIEF_DEFAULT_TIER: 'act',
  })
  await env.hub.proactivity!.update({ enabled: true, quietStart: '00:00', quietEnd: '00:00' })
})

after(async () => {
  await env.close()
  rmSync(tmpDir, { recursive: true, force: true })
})

test('Contract C: Real-protocol worker=true monitor session -> MCP candidate_write -> Chief wake -> proposal -> Device 2 execution -> acceptance -> archive tombstone', async () => {
  // Pair Chief runtime agent token
  const chiefCode = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', scope: 'read', agent: true })
  const chiefPair = await env.auth.pair({
    protocolVersions: ['1.0'],
    pairingCode: chiefCode.pairingCode,
    device: { id: 'chief-node', name: 'chief-node', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
    client: { kind: 'node', version: '0' },
  }, '127.0.0.1')
  const chiefToken = chiefPair.deviceToken

  const mcp = async (token: string, method: string, params: Record<string, unknown> = {}) => {
    const r = await env.http('POST', '/api/v1/mcp', {
      token,
      body: { jsonrpc: '2.0', id: 1, method, params },
    })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    return r.body.result
  }

  // Device 1: monitor-host (real TestDevice over WS, ZERO hub monkeypatching)
  const monPair = await env.pairDevice('monitor-host', 'device')
  const monDev = new TestDevice(env, monPair.token, 'monitor-host')
  monDev.agents = [
    { id: 'ag_monitor', name: '监控员', kind: 'server-bot', engine: { runtime: 'dsh', model: 'deepseek-v4.1-flash' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: false, durable: false }, withdraw: false, discover: false } },
  ]
  const openedOnMon: any[] = []
  const archivedOnMon: string[] = []
  let monitorToken = ''
  let candidateId = ''

  monDev.handlers.set('node.session.open', (p) => {
    assert.equal(p.worker, true, 'worker session must open with worker=true')
    assert.equal(p.writes, false, 'worker session must be read-only (writes=false)')
    assert.equal(p.permissionMode, 'read', 'worker session must have permissionMode=read')
    openedOnMon.push(p)
    return {
      session: {
        id: p.sessionId, agentId: p.agentId, title: p.title ?? 'worker', state: 'idle',
        startedBy: p.startedBy ?? 'chief', writes: false, permissionMode: 'read', worker: true,
      },
    }
  })

  monDev.handlers.set('node.session.send', (p) => {
    // Simulate monitor bot running asynchronously inside the worker session over real HTTP/MCP + WS
    setImmediate(async () => {
      try {
        const prov = await env.http('POST', '/api/v1/chief/monitor-bot', {
          token: chiefToken,
          body: { agentId: 'ag_monitor' },
        })
        assert.equal(prov.status, 200, JSON.stringify(prov.body))
        monitorToken = prov.body.token

        const toolsList = await mcp(monitorToken, 'tools/list')
        const names = toolsList.tools.map((t: any) => t.name).sort()
        assert.deepEqual(names, [...MONITOR_BOT_TOOLS].sort(), 'monitor bot must see exact 6 MONITOR_BOT_TOOLS')

        // Extract window id from prompt text
        const winMatch = /\b(win_[A-Za-z0-9_-]+)\b/.exec(String(p.text))
        assert.ok(winMatch, 'deliver prompt must include window id')
        const winId = winMatch![1]!

        const winCall = await mcp(monitorToken, 'tools/call', { name: 'source_window_get', arguments: { window: winId } })
        const winData = winCall.structuredContent
        assert.equal(winData.ok, true)
        assert.ok(winData.events.length >= 1)
        const ev0 = winData.events[0]

        const candCall = await mcp(monitorToken, 'tools/call', {
          name: 'candidate_write',
          arguments: {
            window: winId,
            candidates: [{
              kind: 'task',
              title: 'Run benchmark suite on API',
              confidence: 0.92,
              goal: 'Run the API benchmark suite and report p99 latency',
              doneWhen: ['Benchmark completes with p99 summary'],
              evidence: [{ externalId: ev0.id, quote: ev0.text }],
              why: 'Explicit team request in group chat',
            }],
          },
        })
        const candOut = candCall.structuredContent
        assert.equal(candOut.ok, true, JSON.stringify(candOut))
        assert.equal(candOut.accepted, 1)
        candidateId = candOut.candidates[0].id

        await monDev.append(p.sessionId, [
          ev(p.sessionId, 'turn_started', 1),
          ev(p.sessionId, 'text_delta', 2, { text: 'Processed window and emitted 1 task candidate.', messageId: 'm-mon-1' }),
          ev(p.sessionId, 'turn_ended', 3),
        ])
      } catch (err) {
        // Surface failure by leaving candidateId empty so assertion fails clearly
        console.error('Monitor worker simulation failed:', err)
      }
    })
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })

  monDev.handlers.set('node.session.archive', (p) => {
    archivedOnMon.push(p.sessionId)
    return { archived: true }
  })

  // Device 2: exec-host (real TestDevice over WS)
  const execPair = await env.pairDevice('exec-host', 'device')
  const execDev = new TestDevice(env, execPair.token, 'exec-host')
  execDev.agents = [
    { id: 'exec-agent', name: 'Exec Agent', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
  ]
  const execDelivered: any[] = []
  execDev.handlers.set('node.lease.acquire', (p) => ({ lease: { leaseId: 'lease-exec-1', deviceId: execPair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() } }))
  execDev.handlers.set('node.lease.release', () => ({ released: true }))
  execDev.handlers.set('node.session.open', (p) => ({
    session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? 'exec', state: 'idle', startedBy: 'chief', writes: p.writes, cwd: p.cwd },
  }))
  execDev.handlers.set('node.session.send', (p) => {
    execDelivered.push(p)
    setImmediate(async () => {
      await execDev.append(p.sessionId, [
        ev(p.sessionId, 'turn_started', 1),
        ev(p.sessionId, 'text_delta', 2, { text: 'Benchmark finished: p99 latency = 18ms across 1000 reqs.', messageId: 'm-exec-1' }),
        ev(p.sessionId, 'turn_ended', 3),
      ])
    })
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })

  await monDev.connect()
  await execDev.connect()

  try {
    // 1. Ingest event + buildWindows + monitor.runOnce()
    const srcSvc = new SourcesService(env.db)
    const { source } = await srcSvc.create({
      kind: 'wechat',
      name: 'Perf Team',
      cloudAnalysis: true,
      monitoring: { mode: 'selected', targets: [{ id: 'g1', kind: 'group', label: 'Perf', enabled: true, note: 'Track benchmarks' }] },
    })
    const t0 = Date.now() - 3_600_000
    await srcSvc.ingest(source.id, {
      events: [{
        externalId: 'ev-bench-1',
        occurredAt: new Date(t0).toISOString(),
        kind: 'message',
        actor: 'PM',
        conversation: 'Perf',
        text: 'Please run the benchmark suite on API today',
        subject: { id: 'g1', kind: 'group', label: 'Perf' },
      }],
    })
    await buildWindows(env.db, { idleMinutes: 10 }, t0 + 1_800_000)

    const runRes = await env.core.monitor.runOnce({ maxWindows: 1 })
    assert.equal(runRes.windows, 1)

    // Wait for monitor TestDevice to emit candidate_write & finish turn
    await waitFor(() => candidateId !== '', 5000)
    assert.equal(openedOnMon.length, 1)
    const workerSessionId: string = openedOnMon[0].sessionId

    // Worker session is hidden from GET /api/v1/sessions and recorded in source_windows
    const sessList = await env.http('GET', '/api/v1/sessions')
    assert.equal(sessList.status, 200)
    assert.ok(!sessList.body.sessions.some((s: any) => s.id === workerSessionId), 'worker session must be hidden from GET /sessions')
    const winRow = (await env.db.query<{ session_id: string | null; state: string }>(
      `SELECT session_id, state FROM source_windows WHERE source_id=$1`,
      [source.id],
    )).rows[0]
    assert.equal(winRow?.session_id, workerSessionId)
    assert.equal(winRow?.state, 'done')

    // 2. Chief claims task_candidate wake, calls candidates_pending + proposal_create via MCP, acks wake
    await waitFor(async () => {
      const w = await env.http('GET', '/api/v1/chief/wakes/next', { token: chiefToken })
      if (!w.body.wake) return false
      const wake = w.body.wake
      assert.equal(wake.kind, 'task_candidate')

      const pend = await mcp(chiefToken, 'tools/call', { name: 'candidates_pending', arguments: { kind: 'task' } })
      assert.ok(pend.structuredContent.candidates.some((c: any) => c.id === candidateId))

      const propCreate = await mcp(chiefToken, 'tools/call', {
        name: 'proposal_create',
        arguments: {
          candidate: candidateId,
          feasible: true,
          reason: 'Delegated to Exec Agent',
          target: { mode: 'new', agent: 'exec-agent', device: execPair.deviceId, cwd: '/w/api', permission: 'write' },
          message: 'Run the API benchmark suite and report p99 latency.',
          goal: 'Run benchmark suite',
          done_when: ['Benchmark completes with p99 summary'],
          risk: 'low',
        },
      })
      assert.equal(propCreate.structuredContent.ok, true, JSON.stringify(propCreate.structuredContent))

      const ack = await env.http('POST', `/api/v1/chief/wakes/${wake.id}/ack`, { token: chiefToken, body: { ok: true } })
      assert.equal(ack.status, 200)
      return true
    }, 5000)

    // Verify 0 task_candidate rows leaked into user_notifications
    const notifRes = await env.hub.notifications!.list({ limit: 50 })
    assert.equal(notifRes.notifications.filter((n) => n.kind === 'task_candidate').length, 0)

    // 3. User approves proposal (Gate 1) -> real WS open + deliver to Device 2 -> turn_ended -> acceptances row
    const inbox1 = await env.http('GET', '/api/v1/extraction/inbox')
    assert.equal(inbox1.status, 200)
    assert.equal(inbox1.body.proposals.length, 1)
    const propId: string = inbox1.body.proposals[0].id

    const approveRes = await env.http('POST', `/api/v1/proposals/${propId}/decide`, { body: { action: 'approve' } })
    assert.equal(approveRes.status, 200, JSON.stringify(approveRes.body))
    assert.equal(approveRes.body.ok, true)

    await waitFor(() => execDelivered.length === 1, 5000)
    await env.core.chief.idle()

    // Wait for Chief digest onEntry -> TaskService.onSessionTurn -> review -> sweepAcceptances (v4 A3 drafting -> 90s fallback)
    let acceptanceId = ''
    await waitFor(async () => {
      const inbox2 = await env.http('GET', '/api/v1/extraction/inbox')
      if (inbox2.body.draftingAcceptances.length === 0 && inbox2.body.acceptances.length === 0) return false
      if (inbox2.body.acceptances.length === 0) {
        await promoteTimedOutDraftAcceptances(env.db, {}, Date.now() + 95_000)
        const inboxPromoted = await env.http('GET', '/api/v1/extraction/inbox')
        if (inboxPromoted.body.acceptances.length === 0) return false
        acceptanceId = inboxPromoted.body.acceptances[0].id
        assert.match(inboxPromoted.body.acceptances[0].summary, /p99 latency = 18ms/)
        return true
      }
      acceptanceId = inbox2.body.acceptances[0].id
      assert.match(inbox2.body.acceptances[0].summary, /p99 latency = 18ms/)
      return true
    }, 5000)

    // 4. User accepts delivery (Gate 2) -> proposal done, task done, task_done Chief event emitted
    const accRes = await env.http('POST', `/api/v1/acceptances/${acceptanceId}/decide`, { body: { action: 'accept' } })
    assert.equal(accRes.status, 200)
    const propAfter = (await env.http('GET', `/api/v1/proposals/${propId}`)).body.proposal
    assert.equal(propAfter.status, 'done')
    const taskAfter = await env.core.chief.tasks.require(propAfter.taskId)
    assert.equal(taskAfter.state, 'done')
    assert.ok(env.core.chief.events.since(0).events.some((e) => e.kind === 'task_done' && e.taskId === propAfter.taskId))

    // 5. Archive sweep sends real WS node.session.archive to Device 1 -> tombstone rejects subsequent messages
    await env.core.monitor.runOnce({ maxWindows: 1 })
    await waitFor(() => archivedOnMon.includes(workerSessionId), 5000)
    const archivedRow = (await env.db.query<{ session_archived: boolean }>(
      `SELECT session_archived FROM source_windows WHERE session_id=$1`,
      [workerSessionId],
    )).rows[0]
    assert.equal(archivedRow?.session_archived, true)

    const msgAfterArchive = await env.http('POST', `/api/v1/sessions/${workerSessionId}/messages`, {
      body: { text: 'late message', when: 'now' },
    })
    assert.equal(msgAfterArchive.status, 409)
    assert.equal(msgAfterArchive.body.error.code, 'E_CONFLICT')
  } finally {
    monDev.close()
    execDev.close()
  }
})
