import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { applyEvent, deriveState, type DerivedState } from '../src/store/derive.ts'
import { TurnFold } from '../src/digest/capture.ts'
import { buildChiefBoard } from '../src/chief/board.ts'
import { ADMIN, makeEnv, nodeHello, openSse, stopShared, TestDevice, waitFor } from './helpers.ts'

after(async () => { await stopShared() })

describe('server/core background monitoring & turn_yielded', () => {
  it('derive.ts folds turn_yielded, background tasks, wakeup pulses, and persistent monitors cleanly', () => {
    const ds: DerivedState = { turnActive: false, turnCount: 0, pending: [], workingMode: null, backgroundTasks: [] }
    applyEvent(ds, { kind: 'turn_started', agentPath: [], receivedAt: 100 })
    assert.equal(deriveState('idle', ds, 0), 'running')
    assert.equal(ds.workingMode, null)

    applyEvent(ds, {
      kind: 'task_started', agentPath: [], receivedAt: 150,
      taskId: 'mon_1', taskType: 'tool', nativeType: 'monitor', background: true, stoppable: true, description: 'Watch CI',
    })
    assert.equal(ds.backgroundTasks?.length, 1)
    assert.equal(ds.backgroundTasks?.[0]?.taskId, 'mon_1')

    applyEvent(ds, { kind: 'turn_yielded', agentPath: [], receivedAt: 200, mode: 'monitoring' })
    assert.equal(ds.turnActive, true)
    assert.equal(ds.turnCount, 0)
    assert.equal(ds.workingMode, 'monitoring')
    assert.equal(deriveState('running', ds, 0), 'running')

    // Wakeup pulse clears monitoring while foreground model responds
    applyEvent(ds, { kind: 'turn_active', agentPath: [], receivedAt: 500 })
    assert.equal(ds.turnActive, true)
    assert.equal(ds.workingMode, null)

    // Yield back to monitoring
    applyEvent(ds, { kind: 'turn_yielded', agentPath: [], receivedAt: 600, mode: 'monitoring' })
    assert.equal(ds.workingMode, 'monitoring')

    // Task finishes and turn closes cleanly
    applyEvent(ds, { kind: 'task_ended', agentPath: [], receivedAt: 900, taskId: 'mon_1', status: 'completed' })
    assert.equal(ds.backgroundTasks?.length, 0)
    applyEvent(ds, { kind: 'turn_ended', agentPath: [], receivedAt: 950, outcome: { kind: 'completed' } })
    assert.equal(ds.turnActive, false)
    assert.equal(ds.turnCount, 1)
    assert.equal(ds.workingMode, null)
    assert.equal(deriveState('running', ds, 0), 'idle')

    // Persistent monitor survives turn_ended and preserves monitoring sub-mode on idle session
    applyEvent(ds, { kind: 'turn_started', agentPath: [], receivedAt: 1000 })
    applyEvent(ds, {
      kind: 'task_started', agentPath: [], receivedAt: 1050,
      taskId: 'pm_1', taskType: 'tool', nativeType: 'monitor', background: true, persistent: true, description: 'Persistent watcher',
    })
    applyEvent(ds, { kind: 'turn_ended', agentPath: [], receivedAt: 1100, outcome: { kind: 'completed' } })
    assert.equal(ds.turnActive, false)
    assert.equal(ds.workingMode, 'monitoring')
    assert.equal(ds.backgroundTasks?.length, 1)

    // Ending persistent monitor clears monitoring mode even while idle
    applyEvent(ds, { kind: 'task_ended', agentPath: [], receivedAt: 1200, taskId: 'pm_1', status: 'stopped' })
    assert.equal(ds.workingMode, null)
    assert.equal(ds.backgroundTasks?.length, 0)

    // state_changed to running without workingMode:'monitoring' clears stale monitoring mode
    applyEvent(ds, { kind: 'turn_started', agentPath: [], receivedAt: 1300 })
    applyEvent(ds, { kind: 'turn_yielded', agentPath: [], receivedAt: 1350, mode: 'monitoring' })
    assert.equal(ds.workingMode, 'monitoring')
    applyEvent(ds, { kind: 'state_changed', agentPath: [], receivedAt: 1400, state: 'running' })
    assert.equal(ds.workingMode, null)

    // Failed/aborted turn leaving behind a FINITE (non-persistent) background task must NOT set workingMode='monitoring'
    applyEvent(ds, {
      kind: 'task_started', agentPath: [], receivedAt: 1450,
      taskId: 'fin_leftover_1', taskType: 'shell', nativeType: 'local_bash', background: true, description: 'Leftover shell',
    })
    applyEvent(ds, { kind: 'turn_ended', agentPath: [], receivedAt: 1500, outcome: { kind: 'failed', failure: 'provider', reason: '404' } })
    assert.equal(ds.turnActive, false)
    assert.equal(ds.workingMode, null, 'finite leftover after failed turn must not disguise closed session as monitoring')
    assert.equal(ds.backgroundTasks?.length, 1)
    applyEvent(ds, { kind: 'state_changed', agentPath: [], receivedAt: 1510, state: 'idle' })
    assert.equal(ds.workingMode, null)
    applyEvent(ds, { kind: 'task_ended', agentPath: [], receivedAt: 1520, taskId: 'fin_leftover_1', status: 'stopped' })
    assert.equal(ds.backgroundTasks?.length, 0)
  })

  it('TurnFold accumulates across turn_yielded and attributes task_notification triggers', () => {
    const f1 = new TurnFold()
    f1.feed({ seq: 1, kind: 'user_message', payload: { input: 'Watch deploy' }, agentPath: [], receivedAt: 100 })
    f1.feed({ seq: 2, kind: 'turn_started', payload: { trigger: 'user' }, agentPath: [], receivedAt: 110 })
    f1.feed({ seq: 3, kind: 'text_delta', payload: { text: 'Started monitor' }, agentPath: [], receivedAt: 120 })
    f1.feed({ seq: 4, kind: 'turn_yielded', payload: { mode: 'monitoring' }, agentPath: [], receivedAt: 130 })
    f1.feed({ seq: 5, kind: 'turn_active', payload: {}, agentPath: [], receivedAt: 500 })
    f1.feed({ seq: 6, kind: 'text_delta', payload: { text: 'Deploy succeeded!' }, agentPath: [], receivedAt: 510 })
    f1.feed({ seq: 7, kind: 'turn_ended', payload: { outcome: { kind: 'completed' } }, agentPath: [], receivedAt: 520 })
    const facts1 = f1.result()!
    assert.equal(facts1.queryOrigin, 'you')
    assert.equal(facts1.reply?.text, 'Deploy succeeded!')
    assert.equal(facts1.outcome, 'done')

    const f2 = new TurnFold()
    f2.feed({ seq: 8, kind: 'turn_started', payload: { trigger: 'task_notification' }, agentPath: [], receivedAt: 900 })
    f2.feed({ seq: 9, kind: 'text_delta', payload: { text: 'Alert: error spike' }, agentPath: [], receivedAt: 910 })
    f2.feed({ seq: 10, kind: 'turn_ended', payload: { outcome: { kind: 'completed' } }, agentPath: [], receivedAt: 920 })
    const facts2 = f2.result()!
    assert.equal(facts2.queryOrigin, 'notification')
    assert.equal(facts2.reply?.text, 'Alert: error spike')
  })

  it('persists working_mode & background_tasks in Postgres, skips monitoring in Chief scanStuck, keeps alive in reconcile, and stops a task via HTTP', async () => {
    const env = await makeEnv()
    try {
      const { deviceId, token } = await env.pairDevice('mon-mac')
      const dev = new TestDevice(env, token, 'mon-mac')
      const stopTaskCalls: Array<{ sessionId: string; taskId: string }> = []
      dev.handlers.set('node.sessions.status', async (params: any) => ({
        statuses: (params.sessions ?? []).map((s: any) => ({
          sessionId: s.sessionId,
          state: 'running',
          source: 'runtime',
          workingMode: 'monitoring',
          activeTasks: 1,
        })),
      }))
      dev.handlers.set('node.session.stop_task', async (params: any) => {
        stopTaskCalls.push({ sessionId: params.sessionId, taskId: params.taskId })
        return { stopped: true, supported: true }
      })
      await dev.connect({ hello: false })
      await dev.rpc('core.hello', {
        protocolVersions: ['1.0'],
        deviceToken: token,
        client: { kind: 'node', version: '0' },
        node: nodeHello('mon-mac', 1),
      })

      const sid = 'ses_bg_mon_1'
      const tOld = Date.now() - 45 * 60_000
      await env.store.upsertSession(deviceId, { id: sid, agentId: 'agent-1', title: 'Monitor deploy', state: 'idle', startedBy: 'you', writes: false })

      const metaEvents: Array<{ workingMode?: string; bgCount: number }> = []
      const unsub = env.store.addListener({
        onMeta(m) {
          if (m.id === sid) metaEvents.push({ workingMode: m.workingMode, bgCount: m.backgroundTasks?.length ?? 0 })
        },
      })

      await env.store.append(deviceId, sid, [
        { sessionId: sid, agentPath: [], kind: 'user_message', input: 'Monitor prod build', evidence: 'acknowledged', receivedAt: tOld },
        { sessionId: sid, agentPath: [], kind: 'turn_started', trigger: 'user', receivedAt: tOld + 10 },
        {
          sessionId: sid, agentPath: [], kind: 'task_started',
          taskId: 'task_ci_1', taskType: 'tool', nativeType: 'monitor', background: true, stoppable: true,
          description: 'Watch GitHub Actions', receivedAt: tOld + 20,
        },
        { sessionId: sid, agentPath: [], kind: 'turn_yielded', mode: 'monitoring', activeTasks: 1, receivedAt: tOld + 30 },
      ] as never)
      unsub()

      // Snapshot exposes workingMode + backgroundTasks
      const snap = await env.store.snapshot(sid)
      assert.equal(snap.session.state, 'running')
      assert.equal(snap.session.workingMode, 'monitoring')
      assert.equal(snap.session.backgroundTasks?.length, 1)
      assert.equal(snap.session.backgroundTasks?.[0]?.taskId, 'task_ci_1')
      assert.equal(metaEvents[metaEvents.length - 1]?.workingMode, 'monitoring')

      // Reconcile must keep the live monitoring session running!
      const fixed = await env.hub.reconcileRunningSessionsForDevice(deviceId, { trigger: 'test', sessionIds: [sid] })
      assert.equal(fixed, 0)
      assert.equal((await env.store.getRow(sid))?.state, 'running')

      // Chief board shows (monitoring) and scanStuck skips monitoring sessions!
      await env.db.query(`UPDATE sessions SET last_at=$2 WHERE id=$1`, [sid, tOld])
      const board = await buildChiefBoard(env.db, { isOnline: () => true })
      assert.match(board.text, /running\(monitoring\)/)

      // Test HTTP POST /api/v1/sessions/:id/tasks/:taskId/stop
      const stopRes = await env.hub.stopSessionTask(sid, 'task_ci_1')
      assert.equal(stopRes.stopped, true)
      assert.equal(stopRes.supported, true)
      assert.deepEqual(stopTaskCalls, [{ sessionId: sid, taskId: 'task_ci_1' }])

      // Archiving clears workingMode and backgroundTasks
      const archived = await env.store.archive(sid)
      assert.equal(archived.workingMode, undefined)
      assert.equal(archived.backgroundTasks, undefined)

      dev.close()
    } finally {
      await env.close()
    }
  })

  it('HTTP endpoints (auth/404/success), stopBackgroundTasks, SSE meta clearing, snapshot, resetSession, and crash/reconcile cleanup', async () => {
    const env = await makeEnv()
    try {
      const { deviceId, token } = await env.pairDevice('http-mon-mac')
      const { token: readToken } = await env.pairDevice('readonly-client', 'client', 'read')
      const dev = new TestDevice(env, token, 'http-mon-mac')
      const stopTaskCalls: Array<{ sessionId: string; taskId: string }> = []
      const stopCalls: Array<{ sessionId: string; dropQueue: boolean; stopBackgroundTasks?: boolean }> = []
      let deviceReportsIdle = false

      dev.handlers.set('node.session.stop_task', async (params: any) => {
        stopTaskCalls.push({ sessionId: params.sessionId, taskId: params.taskId })
        return { stopped: true, supported: true }
      })
      dev.handlers.set('node.session.stop', async (params: any) => {
        stopCalls.push({ sessionId: params.sessionId, dropQueue: params.dropQueue, stopBackgroundTasks: params.stopBackgroundTasks })
        return { stopped: true, droppedInputs: 0 }
      })
      dev.handlers.set('node.sessions.status', async (params: any) => ({
        statuses: (params.sessions ?? []).map((s: any) => (
          deviceReportsIdle
            ? { sessionId: s.sessionId, state: 'idle', source: 'runtime' }
            : { sessionId: s.sessionId, state: 'running', source: 'runtime', workingMode: 'monitoring', activeTasks: 1 }
        )),
      }))
      await dev.connect({ hello: false })
      await dev.rpc('core.hello', {
        protocolVersions: ['1.0'],
        deviceToken: token,
        client: { kind: 'node', version: '0' },
        node: nodeHello('http-mon-mac', 1),
      })

      const sid = 'ses_http_mon_1'
      await env.store.upsertSession(deviceId, { id: sid, agentId: 'agent-1', title: 'HTTP Monitor', state: 'idle', startedBy: 'you', writes: false })

      // 1) Auth & 404 guards on POST /api/v1/sessions/:id/tasks/:taskId/stop
      const noAuth = await env.http('POST', `/api/v1/sessions/${sid}/tasks/t1/stop`, { token: null })
      assert.equal(noAuth.status, 401)

      const roAuth = await env.http('POST', `/api/v1/sessions/${sid}/tasks/t1/stop`, { token: readToken })
      assert.equal(roAuth.status, 403)

      const notFound = await env.http('POST', '/api/v1/sessions/ses_does_not_exist/tasks/t1/stop')
      assert.equal(notFound.status, 404)

      // 2) Open per-session SSE stream to capture live `meta` updates setting & clearing workingMode/backgroundTasks
      const sse = await openSse(`${env.base}/api/v1/sessions/${sid}/stream`, ADMIN)
      assert.equal(sse.status, 200)
      const t0 = Date.now()
      let evSeq = 0
      const src = () => ({ streamId: 'http-mon', seq: ++evSeq, index: 0 })
      try {
        await dev.rpc('core.events.append', {
          sessionId: sid,
          events: [
            { sessionId: sid, agentPath: [], kind: 'user_message', input: 'Monitor prod', evidence: 'acknowledged', receivedAt: t0, source: src() },
            { sessionId: sid, agentPath: [], kind: 'turn_started', trigger: 'user', receivedAt: t0 + 10, source: src() },
            { sessionId: sid, agentPath: [], kind: 'task_started', taskId: 'mon_http_1', taskType: 'tool', nativeType: 'monitor', background: true, stoppable: true, description: 'Prod monitor', receivedAt: t0 + 20, source: src() },
            { sessionId: sid, agentPath: [], kind: 'turn_yielded', mode: 'monitoring', activeTasks: 1, receivedAt: t0 + 30, source: src() },
          ],
        })

        // Snapshot via HTTP exposes workingMode + backgroundTasks
        const snapMon = await env.http('GET', `/api/v1/sessions/${sid}/snapshot`)
        assert.equal(snapMon.status, 200)
        assert.equal(snapMon.body.session.state, 'running')
        assert.equal(snapMon.body.session.workingMode, 'monitoring')
        assert.equal(snapMon.body.session.backgroundTasks.length, 1)
        assert.equal(snapMon.body.session.backgroundTasks[0].taskId, 'mon_http_1')

        // Authorized POST /api/v1/sessions/:id/tasks/:taskId/stop succeeds
        const stopTaskHttp = await env.http('POST', `/api/v1/sessions/${sid}/tasks/mon_http_1/stop`)
        assert.equal(stopTaskHttp.status, 200)
        assert.deepEqual(stopTaskHttp.body, { stopped: true, supported: true })
        assert.deepEqual(stopTaskCalls, [{ sessionId: sid, taskId: 'mon_http_1' }])

        // POST /api/v1/sessions/:id/stop forwards stopBackgroundTasks: true
        const stopSessHttp = await env.http('POST', `/api/v1/sessions/${sid}/stop`, { body: { dropQueue: false, stopBackgroundTasks: true } })
        assert.equal(stopSessHttp.status, 200)
        assert.equal(stopCalls[0]?.stopBackgroundTasks, true)

        // End task + turn -> verify SSE meta clears workingMode & backgroundTasks
        await dev.rpc('core.events.append', {
          sessionId: sid,
          events: [
            { sessionId: sid, agentPath: [], kind: 'task_ended', taskId: 'mon_http_1', status: 'stopped', receivedAt: t0 + 50, source: src() },
            { sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: t0 + 60, source: src() },
          ],
        })

        await waitFor(() => {
          const metas = sse.msgs.filter((m: any) => m.type === 'meta').map((m: any) => m.session)
          return metas.some((s: any) => s.workingMode === 'monitoring') && metas[metas.length - 1]?.state === 'idle'
        }, 3000)

        const metaFrames = sse.msgs.filter((m: any) => m.type === 'meta').map((m: any) => m.session)
        assert.ok(metaFrames.some((m: any) => m.workingMode === 'monitoring' && m.backgroundTasks?.length === 1), 'SSE meta must broadcast monitoring state')
        const lastMeta = metaFrames[metaFrames.length - 1]
        assert.equal(lastMeta?.state, 'idle')
        assert.equal(lastMeta?.workingMode, undefined)
        assert.equal(lastMeta?.backgroundTasks, undefined)
      } finally {
        sse.abort()
      }

      // 3) resetSession clears working_mode and background_tasks cleanly
      await env.store.append(deviceId, sid, [
        { sessionId: sid, agentPath: [], kind: 'turn_started', trigger: 'user', receivedAt: t0 + 100 },
        { sessionId: sid, agentPath: [], kind: 'task_started', taskId: 'pm_reset', taskType: 'tool', nativeType: 'monitor', background: true, persistent: true, receivedAt: t0 + 110 },
        { sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: t0 + 120 },
      ] as never)
      assert.equal((await env.store.getRow(sid))?.working_mode, 'monitoring')
      await env.store.resetSession(sid)
      const afterReset = await env.store.getRow(sid)
      assert.equal(afterReset?.working_mode, null)
      assert.deepEqual(afterReset?.background_tasks, [])

      // 4) finalizeInterruptedSessions clears BOTH running monitored turns AND idle persistent-monitor rows without zombie tasks!
      const sidRunningMon = 'ses_crash_running_mon'
      const sidIdlePersist = 'ses_crash_idle_persist'
      await env.store.upsertSession(deviceId, { id: sidRunningMon, agentId: 'agent-1', title: 'Crash Running Mon', state: 'idle', startedBy: 'you', writes: false })
      await env.store.upsertSession(deviceId, { id: sidIdlePersist, agentId: 'agent-1', title: 'Crash Idle Persist', state: 'idle', startedBy: 'you', writes: false })
      await env.store.append(deviceId, sidRunningMon, [
        { sessionId: sidRunningMon, agentPath: [], kind: 'turn_started', trigger: 'user', receivedAt: t0 + 200 },
        { sessionId: sidRunningMon, agentPath: [], kind: 'task_started', taskId: 'mon_crash_1', taskType: 'tool', nativeType: 'monitor', background: true, receivedAt: t0 + 210 },
        { sessionId: sidRunningMon, agentPath: [], kind: 'turn_yielded', mode: 'monitoring', activeTasks: 1, receivedAt: t0 + 220 },
      ] as never)
      await env.store.append(deviceId, sidIdlePersist, [
        { sessionId: sidIdlePersist, agentPath: [], kind: 'turn_started', trigger: 'user', receivedAt: t0 + 200 },
        { sessionId: sidIdlePersist, agentPath: [], kind: 'task_started', taskId: 'pm_crash_1', taskType: 'tool', nativeType: 'monitor', background: true, persistent: true, receivedAt: t0 + 210 },
        { sessionId: sidIdlePersist, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: t0 + 220 },
      ] as never)
      assert.equal((await env.store.getRow(sidIdlePersist))?.state, 'idle')
      assert.equal((await env.store.getRow(sidIdlePersist))?.working_mode, 'monitoring')

      const finCount = await env.hub.finalizeInterruptedSessions(deviceId, 'runtime_restarted')
      assert.equal(finCount, 2)
      const rowRunAfter = await env.store.getRow(sidRunningMon)
      assert.equal(rowRunAfter?.state, 'idle')
      assert.equal(rowRunAfter?.working_mode, null)
      assert.deepEqual(rowRunAfter?.background_tasks, [])
      const rowIdleAfter = await env.store.getRow(sidIdlePersist)
      assert.equal(rowIdleAfter?.state, 'idle')
      assert.equal(rowIdleAfter?.working_mode, null)
      assert.deepEqual(rowIdleAfter?.background_tasks, [])
      assert.equal(rowIdleAfter?.turn_count, 1, 'idle persistent monitor cleanup must NOT fabricate an extra turn_ended')

      // 5) Reconcile cleans up idle persistent-monitor row when device reports idle with no activeTasks
      const sidStalePersist = 'ses_reconcile_idle_persist'
      await env.store.upsertSession(deviceId, { id: sidStalePersist, agentId: 'agent-1', title: 'Stale Persist', state: 'idle', startedBy: 'you', writes: false })
      await env.store.append(deviceId, sidStalePersist, [
        { sessionId: sidStalePersist, agentPath: [], kind: 'turn_started', trigger: 'user', receivedAt: t0 + 300 },
        { sessionId: sidStalePersist, agentPath: [], kind: 'task_started', taskId: 'pm_stale_1', taskType: 'tool', nativeType: 'monitor', background: true, persistent: true, receivedAt: t0 + 310 },
        { sessionId: sidStalePersist, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: t0 + 320 },
      ] as never)
      deviceReportsIdle = true
      const recCount = await env.hub.reconcileRunningSessionsForDevice(deviceId, { trigger: 'test_idle_persist', sessionIds: [sidStalePersist] })
      assert.equal(recCount, 1)
      const rowRecAfter = await env.store.getRow(sidStalePersist)
      assert.equal(rowRecAfter?.working_mode, null)
      assert.deepEqual(rowRecAfter?.background_tasks, [])

      dev.close()
    } finally {
      await env.close()
    }
  })
})
