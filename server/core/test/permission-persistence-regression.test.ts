/**
 * Core Hub regression tests for permission-revert bugs (`td_UNI5pUOaiuM8vCug`):
 *  1. `applyDeviceConfigureLocked` persists device-authoritative `result.session.modeId` / `permissionMode`
 *     instead of blindly writing a rejected/clamped `patch.modeId` (which later snapped back on `/commands`).
 *  2. `ensureDeviceSession` infers `'full'` from `s.mode_id` (`turbo`, `bypassPermissions`, `danger-full-access`, `yolo`)
 *     when `s.permission_mode` is `NULL` (imported `started_by='device'` or legacy `v0.2.0-dev.3` rows).
 *  3. In-flight `GET /api/v1/sessions/:id/commands` racing `PATCH /api/v1/sessions/:id` (`default` -> `turbo`)
 *     never overwrites Postgres `mode_id` back to `'default'` and returns the updated `'turbo'` mode.
 *  4. `POST /api/v1/sessions/:id/stop` releases writes mirror without clobbering `permission_mode = 'full'` or
 *     `mode_id = 'turbo'`, and subsequent `ensureDeviceSession` reopens with `permissionMode: 'full', writes: true, modeId: 'turbo'`.
 */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, nodeHello, stopShared, TestDevice } from './helpers.ts'

after(async () => { await stopShared() })

const makeDecl = (id: string, runtime: string, name: string, dialect?: string) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'cli',
  name,
  engine: { runtime, model: 'test-model' },
  capabilities: {
    ...(nodeHello().agents[0] as any).capabilities,
    ...(runtime === 'acp' ? { transport: 'acp', dialect } : {}),
  },
})

describe('Core permission persistence & anti-revert regressions', () => {
  test('PATCH /sessions/:id persists device-authoritative modeId when device clamps/rejects requested mode', async () => {
    const env = await makeEnv()
    const pair = await env.pairDevice('mac-auth-mode')
    const dev = new TestDevice(env, pair.token, 'mac-auth-mode')
    dev.agents = [makeDecl('antigravity', 'acp', 'Antigravity', 'antigravity')]

    const sessions = new Map<string, Record<string, unknown>>()
    dev.handlers.set('node.lease.acquire', (p: any) => ({
      lease: { leaseId: 'l_' + p.sessionId, deviceId: pair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
    }))
    dev.handlers.set('node.lease.release', () => ({ released: true }))
    dev.handlers.set('node.session.open', (p: any) => {
      const m = {
        id: p.sessionId,
        agentId: p.agentId,
        title: p.title ?? '',
        state: 'idle',
        startedBy: p.startedBy ?? 'you',
        writes: p.writes,
        cwd: p.cwd ?? '/tmp/work',
        permissionMode: p.permissionMode ?? 'read',
        modeId: p.modeId ?? 'default',
        planMode: p.planMode ?? false,
      }
      sessions.set(p.sessionId, m)
      return { session: m }
    })
    dev.handlers.set('node.session.list', () => ({ sessions: [...sessions.values()] }))
    // Device refuses/clamps escalation to 'turbo' and honestly returns modeId='default', permissionMode='read'
    dev.handlers.set('node.session.configure', (p: any) => {
      const cur = sessions.get(p.sessionId)!
      return { session: { ...cur, modeId: 'default', permissionMode: 'read', writes: false, planMode: false } }
    })
    await dev.connect()

    try {
      const created = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'antigravity', mode: 'new', permissionMode: 'read', modeId: 'default' },
      })
      assert.equal(created.status, 201)
      const sid = created.body.session.id

      const patched = await env.http('PATCH', `/api/v1/sessions/${sid}`, {
        body: { modeId: 'turbo', planMode: false },
      })
      assert.equal(patched.status, 200)
      assert.equal(patched.body.session.modeId, 'default', 'Core must persist device-authoritative modeId, not rejected patch.modeId')
      assert.equal(patched.body.session.permissionMode, 'read')

      const fetched = await env.http('GET', `/api/v1/sessions/${sid}`)
      assert.equal(fetched.body.session.modeId, 'default')
    } finally {
      await dev.close()
      await env.close()
    }
  })

  test('ensureDeviceSession promotes legacy write permission_mode to full when mode_id is a max-tier native mode across all 4 engines', async () => {
    const env = await makeEnv()
    const pair = await env.pairDevice('mac-infer-tier')
    const dev = new TestDevice(env, pair.token, 'mac-infer-tier')
    dev.agents = [
      makeDecl('antigravity', 'acp', 'Antigravity', 'antigravity'),
      makeDecl('claude', 'claude', 'Claude Code'),
      makeDecl('codex', 'codex', 'Codex'),
      makeDecl('cursor', 'acp', 'Cursor', 'cursor'),
    ]

    const opens: any[] = []
    dev.handlers.set('node.lease.acquire', (p: any) => ({
      lease: { leaseId: 'l_' + p.sessionId, deviceId: pair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
    }))
    dev.handlers.set('node.lease.release', () => ({ released: true }))
    dev.handlers.set('node.session.list', () => ({ sessions: [] }))
    dev.handlers.set('node.session.open', (p: any) => {
      opens.push(p)
      return {
        session: {
          id: p.sessionId,
          agentId: p.agentId,
          title: p.title ?? '',
          state: 'idle',
          startedBy: 'device',
          writes: p.writes,
          cwd: p.cwd ?? '/tmp/work',
          permissionMode: p.permissionMode,
          modeId: p.modeId,
        },
      }
    })
    await dev.connect()

    try {
      const cases = [
        { sid: 'ses_null_agy', agentId: 'antigravity', modeId: 'turbo' },
        { sid: 'ses_null_claude', agentId: 'claude', modeId: 'bypassPermissions' },
        { sid: 'ses_null_codex', agentId: 'codex', modeId: 'danger-full-access' },
        { sid: 'ses_null_cursor', agentId: 'cursor', modeId: 'yolo' },
      ] as const

      for (const c of cases) {
        await env.db.query(
          `INSERT INTO sessions(id, agent_id, device_id, title, title_source, cwd, engine_ref, state, started_by, writes, permission_mode, mode_id, created_at, last_at)
           VALUES ($1, $2, $3, $4, 'engine', '/tmp/work', $5, 'idle', 'device', true, 'write', $6, $7, $7)`,
          [c.sid, c.agentId, pair.deviceId, c.agentId, `eng_${c.sid}`, c.modeId, Date.now()],
        )
        await env.hub.ensureDeviceSession(c.sid, { forceOpen: true })
        const call = opens.find((o) => o.sessionId === c.sid)
        assert.ok(call, `expected node.session.open for ${c.sid}`)
        assert.equal(call.permissionMode, 'full', `${c.agentId} with legacy permission_mode='write' and mode_id=${c.modeId} must reopen as full, not write`)
        assert.equal(call.writes, true)
        assert.equal(call.modeId, c.modeId)
      }
    } finally {
      await dev.close()
      await env.close()
    }
  })

  test('in-flight GET /sessions/:id/commands racing PATCH /sessions/:id never reverts mode_id back to default', async () => {
    const env = await makeEnv()
    const pair = await env.pairDevice('mac-cmd-race')
    const dev = new TestDevice(env, pair.token, 'mac-cmd-race')
    dev.agents = [makeDecl('antigravity', 'acp', 'Antigravity', 'antigravity')]

    const sessions = new Map<string, Record<string, unknown>>()
    let releaseCommands!: () => void
    const commandsStarted = new Promise<void>((resolve) => {
      dev.handlers.set('node.session.commands', async (p: any) => {
        resolve()
        await new Promise<void>((r) => { releaseCommands = r })
        // Stale snapshot captured before PATCH committed 'turbo'
        return {
          sessionId: p.sessionId,
          commands: [{ name: 'plan', description: 'Plan', source: 'native', scope: 'builtin' }],
          modes: [
            { id: 'default', label: 'Default' },
            { id: 'turbo', label: 'Turbo' },
          ],
          modeId: 'default',
          planMode: false,
        }
      })
    })
    dev.handlers.set('node.lease.acquire', (p: any) => ({
      lease: { leaseId: 'l_' + p.sessionId, deviceId: pair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
    }))
    dev.handlers.set('node.lease.release', () => ({ released: true }))
    dev.handlers.set('node.session.list', () => ({ sessions: [...sessions.values()] }))
    dev.handlers.set('node.session.open', (p: any) => {
      const m = {
        id: p.sessionId, agentId: p.agentId, title: '', state: 'idle', startedBy: 'you',
        writes: p.writes, cwd: p.cwd ?? '/tmp/work', permissionMode: p.permissionMode ?? 'read',
        modeId: p.modeId ?? 'default', planMode: false,
      }
      sessions.set(p.sessionId, m)
      return { session: m }
    })
    dev.handlers.set('node.session.configure', (p: any) => {
      const cur = sessions.get(p.sessionId)!
      const next = { ...cur, modeId: p.modeId ?? cur.modeId, permissionMode: 'full', writes: true, planMode: false }
      sessions.set(p.sessionId, next)
      return { session: next }
    })
    await dev.connect()

    try {
      const created = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'antigravity', mode: 'new', permissionMode: 'read', modeId: 'default' },
      })
      const sid = created.body.session.id

      // Start slow GET /commands
      const cmdReq = env.http('GET', `/api/v1/sessions/${sid}/commands`)
      await commandsStarted

      // User switches session to turbo while /commands is in flight
      const patchRes = await env.http('PATCH', `/api/v1/sessions/${sid}`, {
        body: { modeId: 'turbo', planMode: false },
      })
      assert.equal(patchRes.status, 200)
      assert.equal(patchRes.body.session.modeId, 'turbo')
      assert.equal(patchRes.body.session.permissionMode, 'full')

      // Now release the stale /commands response carrying modeId: 'default'
      releaseCommands()
      const cmdRes = await cmdReq
      assert.equal(cmdRes.status, 200)
      assert.equal(cmdRes.body.modeId, 'turbo', 'stale /commands response must return updated DB modeId turbo, not default')

      // Postgres row must still be turbo / full (not reverted to default!)
      const after = await env.http('GET', `/api/v1/sessions/${sid}`)
      assert.equal(after.body.session.modeId, 'turbo')
      assert.equal(after.body.session.permissionMode, 'full')
    } finally {
      await dev.close()
      await env.close()
    }
  })

  test('stopSession releases writes mirror while keeping permission_mode=full and mode_id=turbo intact for reopen', async () => {
    const env = await makeEnv()
    const pair = await env.pairDevice('mac-stop-reopen')
    const dev = new TestDevice(env, pair.token, 'mac-stop-reopen')
    dev.agents = [makeDecl('antigravity', 'acp', 'Antigravity', 'antigravity')]

    const opens: any[] = []
    dev.handlers.set('node.lease.acquire', (p: any) => ({
      lease: { leaseId: 'l_' + p.sessionId, deviceId: pair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
    }))
    dev.handlers.set('node.lease.release', () => ({ released: true }))
    dev.handlers.set('node.session.list', () => ({ sessions: [] }))
    dev.handlers.set('node.session.open', (p: any) => {
      opens.push(p)
      return {
        session: {
          id: p.sessionId, agentId: p.agentId, title: '', state: 'idle', startedBy: 'you',
          writes: p.writes, cwd: p.cwd ?? '/tmp/work', permissionMode: p.permissionMode, modeId: p.modeId, planMode: false,
        },
      }
    })
    dev.handlers.set('node.session.stop', () => ({ stopped: true, droppedInputs: 0, leaseReleased: true }))
    await dev.connect()

    try {
      const created = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'antigravity', mode: 'new', permissionMode: 'full', modeId: 'turbo' },
      })
      assert.equal(created.status, 201)
      const sid = created.body.session.id

      const stopped = await env.http('POST', `/api/v1/sessions/${sid}/stop`, { body: { dropQueue: true } })
      assert.equal(stopped.status, 200)

      const afterStop = await env.http('GET', `/api/v1/sessions/${sid}`)
      assert.equal(afterStop.body.session.writes, false)
      assert.equal(afterStop.body.session.permissionMode, 'full')
      assert.equal(afterStop.body.session.modeId, 'turbo')

      opens.length = 0
      await env.hub.ensureDeviceSession(sid, { forceOpen: true })
      assert.equal(opens.length, 1)
      assert.equal(opens[0].permissionMode, 'full')
      assert.equal(opens[0].writes, true)
      assert.equal(opens[0].modeId, 'turbo')
    } finally {
      await dev.close()
      await env.close()
    }
  })

  test('explicit read-only session with dirty mode_id=turbo never escalates, and downgrading full->write clears stale turbo mode_id', async () => {
    const env = await makeEnv()
    const pair = await env.pairDevice('mac-ro-guard')
    const dev = new TestDevice(env, pair.token, 'mac-ro-guard')
    dev.agents = [makeDecl('antigravity', 'acp', 'Antigravity', 'antigravity')]

    const opens: any[] = []
    dev.handlers.set('node.lease.acquire', (p: any) => ({
      lease: { leaseId: 'l_' + p.sessionId, deviceId: pair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
    }))
    dev.handlers.set('node.lease.release', () => ({ released: true }))
    dev.handlers.set('node.session.list', () => ({ sessions: [] }))
    dev.handlers.set('node.session.open', (p: any) => {
      opens.push(p)
      return {
        session: {
          id: p.sessionId, agentId: p.agentId, title: '', state: 'idle', startedBy: 'you',
          writes: p.writes, cwd: p.cwd ?? '/tmp/work', permissionMode: p.permissionMode,
          ...(p.modeId ? { modeId: p.modeId } : {}),
        },
      }
    })
    // Device accepts downgrade to permissionMode='write' but omits `modeId` in reply
    dev.handlers.set('node.session.configure', (p: any) => ({
      session: {
        id: p.sessionId, agentId: 'antigravity', title: '', state: 'idle', startedBy: 'you',
        writes: p.permissionMode !== 'read', cwd: '/tmp/work', permissionMode: p.permissionMode ?? 'write',
      },
    }))
    await dev.connect()

    try {
      // 1. Explicit permission_mode='read' with dirty mode_id='turbo' MUST stay read-only and omit turbo
      await env.db.query(
        `INSERT INTO sessions(id, agent_id, device_id, title, title_source, cwd, engine_ref, state, started_by, writes, permission_mode, mode_id, created_at, last_at)
         VALUES ('ses_ro_dirty', 'antigravity', $1, 'RO Dirty', 'user', '/tmp/work', 'eng_ro_1', 'idle', 'you', false, 'read', 'turbo', $2, $2)`,
        [pair.deviceId, Date.now()],
      )
      await env.hub.ensureDeviceSession('ses_ro_dirty', { forceOpen: true })
      const roOpen = opens.find((o) => o.sessionId === 'ses_ro_dirty')
      assert.ok(roOpen)
      assert.equal(roOpen.permissionMode, 'read', 'explicit read session with dirty turbo must never escalate')
      assert.equal(roOpen.writes, false)
      assert.equal(roOpen.modeId, undefined, 'dirty higher-tier mode_id must not be forwarded for a read session')

      // 2. Explicit downgrade full/turbo -> PATCH { permissionMode: 'write' } (device omits modeId)
      //    must clear stale mode_id='turbo' so subsequent ensureDeviceSession stays 'write' (never re-promotes to 'full')!
      const created = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'antigravity', mode: 'new', permissionMode: 'full', modeId: 'turbo' },
      })
      assert.equal(created.status, 201)
      const sid = created.body.session.id
      const downgraded = await env.http('PATCH', `/api/v1/sessions/${sid}`, { body: { permissionMode: 'write' } })
      assert.equal(downgraded.status, 200)
      assert.equal(downgraded.body.session.permissionMode, 'write')
      assert.equal(downgraded.body.session.modeId, undefined, 'stale higher-tier turbo mode_id must be cleared on downgrade')

      opens.length = 0
      await env.hub.ensureDeviceSession(sid, { forceOpen: true })
      assert.equal(opens[0]?.permissionMode, 'write', 'reopen after explicit full->write downgrade must stay write, not re-promote to full')
    } finally {
      await dev.close()
      await env.close()
    }
  })
})
