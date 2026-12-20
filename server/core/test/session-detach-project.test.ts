/**
 * Regression suite for BUG 2: detaching a session from a project (`PATCH /api/v1/sessions/:id/project`
 * with `{ projectId: null, pin: 'detached' }`) must:
 *  1. Clear `project_id`, pin `project_pin = 'detached'`, set `no_project = true`, sync `session_digest_head`,
 *     cancel stale project `user_turn_report` wakes and `human_lease_wait_queue` entries, and reset the session's
 *     working directory back to the device default workspace when it still sits inside the previous project.
 *  2. Prevent re-absorption back into the original project across next turns, `core.session.upsert`,
 *     `core.sessions.sync`, `POST /projects/:id/sessions/collect`, manual `PATCH cwd`, reconnect reconciliation,
 *     and `discoverExternalSessions`.
 *  3. Defer the workspace reset cleanly (`workspaceReset: 'deferred'`) while a turn is running or the device
 *     is offline, flush automatically once idle/reconnected, and cancel the deferred reset if re-attached.
 *  4. Preserve detached status when forking a detached session even when its `cwd` sits inside a project.
 */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { ev, makeEnv, nodeHello, openSse, stopShared, TestDevice, waitFor } from './helpers.ts'

const cliDecl = (id: string, name = id, fork: 'none' | 'native' = 'native') => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'cli',
  name,
  capabilities: {
    fork,
    ask: ['digest'],
    steer: true,
    queue: { supported: true, durable: false },
    withdraw: true,
    discover: true,
  },
})

function wireDetachTestDevice(device: TestDevice, defaultCwd = '/tmp/w') {
  const sessions = new Map<string, Record<string, unknown>>()
  const configures: any[] = []
  const sends: any[] = []
  let forkSeq = 0

  device.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: 'dev', cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  device.handlers.set('node.session.open', (p: any) => {
    const meta = {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      state: 'idle',
      startedBy: p.startedBy ?? 'you',
      writes: p.writes,
      cwd: p.cwd ?? defaultCwd,
      ...(p.engineRef ? { engineRef: p.engineRef } : { engineRef: `eng_${p.sessionId}` }),
      ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
      ...(p.noProject !== undefined ? { noProject: p.noProject } : {}),
    }
    sessions.set(p.sessionId, meta)
    return { session: meta }
  })
  device.handlers.set('node.session.list', (p: any) => ({
    sessions: [...sessions.values()].filter((s) => s['agentId'] === p.agentId),
  }))
  device.handlers.set('node.session.configure', (p: any) => {
    configures.push(p)
    const cur = sessions.get(p.sessionId) ?? {
      id: p.sessionId,
      agentId: 'claude',
      title: 't',
      state: 'idle',
      startedBy: 'you',
      writes: true,
      cwd: defaultCwd,
    }
    const nextCwd = p.cwd === null ? defaultCwd : p.cwd !== undefined ? p.cwd : cur['cwd']
    const next = {
      ...cur,
      cwd: nextCwd,
      ...(p.noProject !== undefined ? { noProject: p.noProject } : {}),
      ...(p.permissionMode !== undefined ? { permissionMode: p.permissionMode } : {}),
    }
    sessions.set(p.sessionId, next)
    return { session: next }
  })
  device.handlers.set('node.session.send', (p: any) => {
    sends.push(p)
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  device.handlers.set('node.session.fork', () => ({
    forkRef: `fork_ref_${++forkSeq}`,
  }))
  device.handlers.set('node.session.discover', () => ({
    sessions: [...sessions.values()].map((s) => ({
      agentId: String(s['agentId']),
      engine: String(s['agentId']),
      engineRef: String(s['engineRef'] ?? `eng_${String(s['id'])}`),
      title: String(s['title'] ?? ''),
      cwd: String(s['cwd'] ?? defaultCwd),
      importedSessionId: String(s['id']),
      canImportHistory: false,
      lastAt: Date.now(),
    })),
  }))
  return { sessions, configures, sends }
}

describe('session project detach (BUG 2 regression)', () => {
  after(async () => {
    await stopShared()
  })

  test('detaching an idle project session resets workspace to default, clears old project wakes/wait-queue, and resists re-absorption across turns/sync/collect/discover', async () => {
    const env = await makeEnv()
    try {
      const pair = await env.pairDevice('dev-detach-1')
      const dev = new TestDevice(env, pair.token, 'dev-detach-1')
      dev.agents = [cliDecl('claude', 'Claude')]
      const wired = wireDetachTestDevice(dev, '/tmp/w')
      await dev.connect()

      const projRes = await env.http('POST', '/api/v1/projects', {
        body: {
          name: 'SecretProj',
          deviceId: pair.deviceId,
          rootPath: '/work/secret-proj',
          enableBot: false,
          collectExisting: false,
        },
      })
      assert.equal(projRes.status, 201, JSON.stringify(projRes.body))
      const projectId = projRes.body.project.id as string

      // Open a session inside SecretProj
      const openRes = await env.http('POST', '/api/v1/sessions', {
        body: {
          deviceId: pair.deviceId,
          agentId: 'claude',
          projectId,
          mode: 'new',
          title: 'AnywhereAI BUG',
          permissionMode: 'full',
        },
      })
      assert.equal(openRes.status, 201, JSON.stringify(openRes.body))
      const sid = openRes.body.session.id as string
      assert.equal(openRes.body.session.projectId, projectId)
      assert.equal(openRes.body.session.cwd, '/work/secret-proj')

      // Seed stale project-scoped artifacts that must be cancelled when the session leaves the project
      const now = Date.now()
      await env.db.query(
        `INSERT INTO session_digest_head (session_id, agent_id, device_id, cwd, title, started_by, project_id, privacy, state, turn_count)
         VALUES ($1, 'claude', $2, '/work/secret-proj', 'AnywhereAI BUG', 'you', $3, 'normal', 'idle', 0)
         ON CONFLICT (session_id) DO UPDATE SET project_id = EXCLUDED.project_id`,
        [sid, pair.deviceId, projectId],
      )
      await env.db.query(
        `INSERT INTO chief_wakes (kind, dedupe_key, target_agent_id, text, payload, status, available_at, created_at)
         VALUES ('user_turn_report', $1, NULL, 'stale report', $2::jsonb, 'pending', $3, $3)`,
        [`utr:${sid}:0`, JSON.stringify({ sessionId: sid, projectId }), now + 60_000],
      )
      await env.db.query(
        `INSERT INTO human_lease_wait_queue (id, session_id, project_id, actor, request_id, title, message, status, created_at, updated_at)
         VALUES ($1, $2, $3, 'bot', $4, 'queued work', 'do project work', 'waiting_human_lease', $5, $5)`,
        ['hlw_detach_1', sid, projectId, 'req_detach_1', now],
      )

      const sse = await openSse(`${env.base}/api/v1/client/events`, 'admin-token-for-tests-0123456789abcdef')
      assert.equal(sse.status, 200)

      // Detach session from SecretProj
      const detachRes = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(sid)}/project`, {
        body: { projectId: null, pin: 'detached' },
      })
      assert.equal(detachRes.status, 200, JSON.stringify(detachRes.body))
      assert.equal(detachRes.body.workspaceReset, 'applied')
      assert.equal(detachRes.body.session.projectId, null)
      assert.equal(detachRes.body.session.projectPin, 'detached')
      assert.equal(detachRes.body.session.noProject, true)
      assert.equal(detachRes.body.session.cwd, '/tmp/w')

      // Device received node.session.configure moving cwd back to default workspace
      assert.equal(wired.configures.length, 1)
      assert.equal(wired.configures[0].sessionId, sid)
      assert.equal(wired.configures[0].cwd, '/tmp/w')
      assert.equal(wired.configures[0].noProject, true)

      // DB + digest head + stale wakes/wait-queue + project board all reflect detached standalone session
      const digestHead = (await env.db.query<{ project_id: string | null }>(
        `SELECT project_id FROM session_digest_head WHERE session_id=$1`,
        [sid],
      )).rows[0]
      assert.equal(digestHead?.project_id, null)

      const staleWake = (await env.db.query<{ status: string; payload: Record<string, unknown> }>(
        `SELECT status, payload FROM chief_wakes WHERE dedupe_key=$1`,
        [`utr:${sid}:0`],
      )).rows[0]
      assert.equal(staleWake?.status, 'acked')
      assert.equal(staleWake?.payload?.['cancelledByProjectChange'], true)

      const staleQueue = (await env.db.query<{ status: string }>(
        `SELECT status FROM human_lease_wait_queue WHERE id='hlw_detach_1'`,
      )).rows[0]
      assert.equal(staleQueue?.status, 'cancelled')

      const boardRes = await env.http('GET', `/api/v1/projects/${encodeURIComponent(projectId)}/board`)
      assert.equal(boardRes.status, 200)
      assert.equal(boardRes.body.sessions.some((s: any) => s.id === sid), false)

      await waitFor(
        () => sse.msgs.some((m) => m.type === 'meta' && m.session?.id === sid && m.session?.projectId === null && m.session?.cwd === '/tmp/w'),
        4_000,
      )
      await waitFor(
        () => sse.msgs.some((m) => m.type === 'project_updated' && m.projectId === projectId),
        4_000,
      )

      // Next user turn runs cleanly without re-binding to SecretProj
      const sendRes = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(sid)}/messages`, {
        body: { text: 'follow-up after detach', when: 'now', clientMessageId: randomUUID(), origin: { kind: 'user' } },
      })
      assert.equal(sendRes.status, 202, JSON.stringify(sendRes.body))
      await dev.append(sid, [
        ev(sid, 'user_message', 1, { input: 'follow-up after detach', evidence: 'acknowledged' }),
        ev(sid, 'turn_started', 2, { turn: 0 }),
        ev(sid, 'text_delta', 3, { text: 'standalone reply' }),
        ev(sid, 'turn_ended', 4, { turn: 0, outcome: { kind: 'completed' } }),
      ])
      const afterTurn = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sid)}`)
      assert.equal(afterTurn.status, 200)
      assert.equal(afterTurn.body.session.projectId, null)
      assert.equal(afterTurn.body.session.projectPin, 'detached')
      assert.equal(afterTurn.body.session.noProject, true)

      // Stale device sync / upsert reporting the old project cwd & noProject: false must NEVER re-absorb it
      await dev.rpc('core.session.upsert', {
        session: {
          id: sid,
          agentId: 'claude',
          title: 'AnywhereAI BUG',
          cwd: '/work/secret-proj',
          noProject: false,
          state: 'idle',
          startedBy: 'you',
          writes: true,
        },
      })
      await dev.rpc('core.sessions.sync', {
        agentId: 'claude',
        complete: false,
        sessions: [
          {
            id: sid,
            agentId: 'claude',
            deviceId: pair.deviceId,
            title: 'AnywhereAI BUG',
            cwd: '/work/secret-proj',
            noProject: false,
            state: 'idle',
            startedBy: 'you',
            writes: true,
            createdAt: now,
            lastAt: now + 500,
          },
        ],
      })
      const afterSync = await env.store.getMeta(sid)
      assert.equal(afterSync?.projectId, null)
      assert.equal(afterSync?.projectPin, 'detached')
      assert.equal(afterSync?.noProject, true, 'device sync must not clear Hub-owned no_project on a detached session')

      // Manual collectSessions must NOT re-absorb detached session even when cwd is inside SecretProj
      const collectRes = await env.http('POST', `/api/v1/projects/${encodeURIComponent(projectId)}/sessions/collect`, { body: {} })
      assert.equal(collectRes.status, 200)
      assert.equal(collectRes.body.collected, 0)
      assert.equal((await env.store.getMeta(sid))?.projectId, null)

      // Explicit PATCH cwd into project subdir + discoverExternalSessions must NOT re-attribute detached session
      const cwdPatch = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(sid)}`, {
        body: { cwd: '/work/secret-proj/packages', noProject: true },
      })
      assert.equal(cwdPatch.status, 200)
      assert.equal(cwdPatch.body.session.projectId, null)
      assert.equal(cwdPatch.body.session.projectPin, 'detached')

      await env.hub.reconcileExternalSessionsOnConnect(pair.deviceId)
      assert.equal((await env.store.getMeta(sid))?.projectId, null)

      const disc = await env.hub.discoverExternalSessions(pair.deviceId)
      const discEntry = disc.sessions.find((s) => s.importedSessionId === sid)
      assert.ok(discEntry, 'session should appear in discover list')
      assert.equal(discEntry.matchedProjectId, undefined, 'detached session must not report old matchedProjectId in discover')

      sse.abort()
      dev.close()
    } finally {
      await env.close()
    }
  })

  test('detaching an active/multi-turn session preserves cwd by default (no context loss), while explicit resetWorkspace:true defers until idle and re-attach/auto cancels only detach resets', async () => {
    const env = await makeEnv()
    try {
      const pair = await env.pairDevice('dev-detach-2')
      const dev = new TestDevice(env, pair.token, 'dev-detach-2')
      dev.agents = [cliDecl('claude', 'Claude')]
      const wired = wireDetachTestDevice(dev, '/tmp/w')
      await dev.connect()

      const projRes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'RunProj', deviceId: pair.deviceId, rootPath: '/work/run-proj', enableBot: false, collectExisting: false },
      })
      assert.equal(projRes.status, 201)
      const projectId = projRes.body.project.id as string

      // Session 0: session with an active or completed turn -> default detach (resetWorkspace omitted) preserves cwd & engine context!
      const open0 = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', projectId, mode: 'new', title: 'PreserveCtxDetach' },
      })
      const sid0 = open0.body.session.id as string
      await dev.append(sid0, [
        ev(sid0, 'user_message', 1, { input: 'work inside project', evidence: 'acknowledged' }),
        ev(sid0, 'turn_started', 2, { turn: 0 }),
        ev(sid0, 'text_delta', 3, { text: 'done' }),
        ev(sid0, 'turn_ended', 4, { turn: 0, outcome: { kind: 'completed' } }),
      ])
      const detach0 = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(sid0)}/project`, {
        body: { projectId: null, pin: 'detached' },
      })
      assert.equal(detach0.status, 200)
      assert.equal(detach0.body.workspaceReset, undefined, 'sessions with conversation history must NOT auto-reset cwd on detach')
      assert.equal(detach0.body.session.projectId, null)
      assert.equal(detach0.body.session.projectPin, 'detached')
      assert.equal(detach0.body.session.noProject, true)
      assert.equal(detach0.body.session.cwd, '/work/run-proj', 'existing cwd & Claude/ACP resume context stay intact')
      assert.equal(wired.configures.length, 0)

      // Session 1: explicit resetWorkspace:true while running -> deferred -> flushes automatically on turn_ended
      const open1 = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', projectId, mode: 'new', title: 'BusyDetach' },
      })
      const sid1 = open1.body.session.id as string
      await dev.append(sid1, [ev(sid1, 'turn_started', 1, { turn: 0 })])
      assert.equal((await env.store.getMeta(sid1))?.state, 'running')

      const detach1 = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(sid1)}/project`, {
        body: { projectId: null, pin: 'detached', resetWorkspace: true },
      })
      assert.equal(detach1.status, 200)
      assert.equal(detach1.body.workspaceReset, 'deferred')
      assert.equal(detach1.body.session.projectId, null)
      assert.equal(detach1.body.session.projectPin, 'detached')
      assert.equal(detach1.body.session.noProject, true)
      assert.deepEqual(env.hub.getPendingSessionConfig(sid1), { cwd: '/tmp/w', noProject: true })
      assert.equal(wired.configures.length, 0, 'must not interrupt active turn with configure')

      // Turn ends -> Hub automatically flushes the deferred workspace reset
      await dev.append(sid1, [ev(sid1, 'turn_ended', 2, { turn: 0, outcome: { kind: 'completed' } })])
      await waitFor(async () => (await env.store.getMeta(sid1))?.cwd === '/tmp/w', 5_000)
      const settled1 = await env.store.getMeta(sid1)
      assert.equal(settled1?.projectId, null)
      assert.equal(settled1?.projectPin, 'detached')
      assert.equal(settled1?.noProject, true)
      assert.equal(wired.configures.length, 1)

      // Session 2: detach with resetWorkspace:true while running alongside a user-queued model change,
      // then re-attach to project before turn ends -> ONLY detach workspace reset is cleared, model stays queued!
      const open2 = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', projectId, mode: 'new', title: 'BusyReattach' },
      })
      const sid2 = open2.body.session.id as string
      await dev.append(sid2, [ev(sid2, 'turn_started', 1, { turn: 0 })])

      const detach2 = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(sid2)}/project`, {
        body: { projectId: null, pin: 'detached', resetWorkspace: true },
      })
      assert.equal(detach2.body.workspaceReset, 'deferred')
      assert.ok(env.hub.getPendingSessionConfig(sid2))

      // Queue an unrelated user model switch while still busy
      const modelPatch = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(sid2)}`, {
        body: { model: 'claude-opus-4-6', whenIdle: true },
      })
      assert.equal(modelPatch.status, 200)
      assert.equal(modelPatch.body.deferred, true)

      const reattach2 = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(sid2)}/project`, {
        body: { projectId, pin: 'manual' },
      })
      assert.equal(reattach2.status, 200)
      assert.equal(reattach2.body.session.projectId, projectId)
      assert.equal(reattach2.body.session.noProject, false)
      assert.deepEqual(env.hub.getPendingSessionConfig(sid2), { model: 'claude-opus-4-6' }, 're-attaching clears detach reset while keeping unrelated queued settings')

      // Stale device upsert reporting `noProject: true` after switching back to `pin: 'auto'` must NEVER unbind the project!
      const autoRes = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(sid2)}/project`, {
        body: { projectId: null, pin: 'auto' },
      })
      assert.equal(autoRes.status, 200)
      assert.equal(autoRes.body.session.projectId, projectId)
      assert.equal(autoRes.body.session.projectPin, 'auto')
      assert.equal(autoRes.body.session.noProject, false)

      await dev.rpc('core.session.upsert', {
        session: {
          id: sid2,
          agentId: 'claude',
          title: 'BusyReattach',
          cwd: '/work/run-proj',
          noProject: true,
          state: 'running',
          startedBy: 'you',
          writes: true,
        },
      })
      const afterStaleTrueSync = await env.store.getMeta(sid2)
      assert.equal(afterStaleTrueSync?.noProject, false, 'stale device noProject:true must not overwrite Hub no_project=false')
      assert.equal(afterStaleTrueSync?.projectId, projectId, 'auto-pinned project session must not be unbound by stale device sync')

      await dev.append(sid2, [ev(sid2, 'turn_ended', 2, { turn: 0, outcome: { kind: 'completed' } })])
      await new Promise((r) => setTimeout(r, 150))
      assert.equal((await env.store.getMeta(sid2))?.cwd, '/work/run-proj', 'cwd must stay in project after re-attach')

      dev.close()
    } finally {
      await env.close()
    }
  })

  test('forking a detached session whose cwd is still inside a project keeps the fork detached', async () => {
    const env = await makeEnv()
    try {
      const pair = await env.pairDevice('dev-detach-fork')
      const dev = new TestDevice(env, pair.token, 'dev-detach-fork')
      dev.agents = [cliDecl('claude', 'Claude', 'native')]
      wireDetachTestDevice(dev, '/tmp/w')
      await dev.connect()

      const projRes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'ForkProj', deviceId: pair.deviceId, rootPath: '/work/fork-proj', enableBot: false, collectExisting: false },
      })
      const projectId = projRes.body.project.id as string

      const openRes = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', projectId, mode: 'new', title: 'DetachedForkSrc' },
      })
      const sid = openRes.body.session.id as string

      await dev.append(sid, [
        ev(sid, 'user_message', 1, { input: 'hello', evidence: 'acknowledged' }),
        ev(sid, 'turn_started', 2, { turn: 0 }),
        ev(sid, 'text_delta', 3, { text: 'hi' }),
        ev(sid, 'turn_ended', 4, { turn: 0, outcome: { kind: 'completed' } }),
      ])

      // Detach while keeping cwd inside /work/fork-proj (resetWorkspace: false)
      const detachRes = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(sid)}/project`, {
        body: { projectId: null, pin: 'detached', resetWorkspace: false },
      })
      assert.equal(detachRes.status, 200)
      assert.equal(detachRes.body.session.cwd, '/work/fork-proj')
      assert.equal(detachRes.body.session.projectId, null)
      assert.equal(detachRes.body.session.projectPin, 'detached')

      const forkRes = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(sid)}/fork`, { body: {} })
      assert.equal(forkRes.status, 201, JSON.stringify(forkRes.body))
      assert.equal(forkRes.body.session.projectId, null, 'fork of detached session must not be auto-absorbed into old project')
      assert.equal(forkRes.body.session.projectPin, 'detached')
      assert.equal(forkRes.body.session.noProject, true, 'fork of detached session must preserve noProject:true alongside cwd')
      assert.equal(forkRes.body.session.cwd, '/work/fork-proj')

      dev.close()
    } finally {
      await env.close()
    }
  })

  test('detaching while device is offline succeeds (200 OK) and flushes workspace reset on reconnect', async () => {
    const env = await makeEnv()
    try {
      const pair = await env.pairDevice('dev-detach-offline')
      const dev = new TestDevice(env, pair.token, 'dev-detach-offline')
      dev.agents = [cliDecl('claude', 'Claude')]
      const wired = wireDetachTestDevice(dev, '/tmp/w')
      await dev.connect()

      const projRes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'OffProj', deviceId: pair.deviceId, rootPath: '/work/off-proj', enableBot: false, collectExisting: false },
      })
      const projectId = projRes.body.project.id as string

      const openRes = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', projectId, mode: 'new', title: 'OfflineDetach' },
      })
      const sid = openRes.body.session.id as string

      // Take device offline
      dev.close()
      await waitFor(() => !env.hub.isOnline(pair.deviceId), 5_000)

      const detachRes = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(sid)}/project`, {
        body: { projectId: null, pin: 'detached' },
      })
      assert.equal(detachRes.status, 200, JSON.stringify(detachRes.body))
      assert.equal(detachRes.body.workspaceReset, 'deferred')
      assert.equal(detachRes.body.session.projectId, null)
      assert.equal(detachRes.body.session.projectPin, 'detached')
      assert.equal(detachRes.body.session.noProject, true)

      // Reconnect device -> deferred workspace reset automatically flushes
      await dev.connect()
      await waitFor(async () => (await env.store.getMeta(sid))?.cwd === '/tmp/w', 5_000)
      assert.equal((await env.store.getMeta(sid))?.projectId, null)
      assert.equal((await env.store.getMeta(sid))?.projectPin, 'detached')
      assert.ok(wired.configures.some((c) => c.sessionId === sid && c.cwd === '/tmp/w' && c.noProject === true))

      dev.close()
    } finally {
      await env.close()
    }
  })
})
