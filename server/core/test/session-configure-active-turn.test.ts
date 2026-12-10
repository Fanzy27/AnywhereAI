/**
 * Issue #29: Hub active-turn session configure parity + deferred auto-apply (`whenIdle`).
 * Covers:
 *  - Unified structured `E_CONFLICT` (`{ reason: 'turn_active', field }`) on both
 *    `PATCH /api/v1/sessions/:id` and `POST /api/v1/sessions/:id/permissions`
 *  - Non-disruptive title-only PATCH during active turns
 *  - Deferred apply (`whenIdle: true`) merging multiple mid-turn changes, flushing cleanly
 *    once the session settles to `idle` (with SSE `meta` + `SESSION_CONFIG_APPLIED` notice + prefs)
 *  - Waiting-for-user (`pending_requests`) gate, device-side race fallback, permanent failure notice,
 *    and cleanup on session archive.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, TestDevice, ev, openSse, waitFor, type Env } from './helpers.ts'

let tmpDir: string
let env: Env
let dev: TestDevice
let deviceId: string
let src = 0
const next = (): number => ++src

const deviceSessions = new Map<string, Record<string, unknown>>()
let configureCalls: Array<Record<string, unknown>> = []

before(async () => {
  tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-cfg-active-hub-')))
  env = await makeEnv({ AA_DATA_DIR: tmpDir })
  const p = await env.pairDevice('cfg-active-dev')
  deviceId = p.deviceId
  dev = new TestDevice(env, p.token, 'cfg-active-dev')

  dev.handlers.set('node.session.open', (params: any) => {
    const meta: Record<string, unknown> = {
      id: params.sessionId,
      agentId: params.agentId,
      title: params.title ?? '',
      state: 'idle',
      startedBy: params.startedBy ?? 'you',
      writes: params.writes,
      cwd: params.cwd ?? '/work',
      permissionMode: params.permissionMode ?? (params.writes ? 'write' : 'read'),
      ...(params.model ? { model: params.model } : {}),
      ...(params.effort ? { effort: params.effort } : {}),
      ...(typeof params.planMode === 'boolean' ? { planMode: params.planMode } : {}),
      ...(params.modeId ? { modeId: params.modeId } : {}),
    }
    deviceSessions.set(params.sessionId, meta)
    return { session: meta }
  })

  dev.handlers.set('node.session.configure', (params: Record<string, unknown>) => {
    configureCalls.push({ ...params })
    const cur = deviceSessions.get(String(params['sessionId']))
    if (!cur) throw Object.assign(new Error('not found'), { code: 'E_SESSION_NOT_FOUND' })
    const updated: Record<string, unknown> = { ...cur }
    if (params['permissionMode'] !== undefined) {
      updated['permissionMode'] = params['permissionMode']
      updated['writes'] = params['permissionMode'] !== 'read'
    }
    if (params['model'] === null) delete updated['model']
    else if (typeof params['model'] === 'string') updated['model'] = params['model']
    if (params['effort'] === null) delete updated['effort']
    else if (typeof params['effort'] === 'string') updated['effort'] = params['effort']
    if (params['cwd'] === null) updated['cwd'] = '/work'
    else if (typeof params['cwd'] === 'string') updated['cwd'] = params['cwd']
    if (typeof params['planMode'] === 'boolean') updated['planMode'] = params['planMode']
    else if (params['planMode'] === null) delete updated['planMode']
    if (typeof params['modeId'] === 'string') updated['modeId'] = params['modeId']
    else if (params['modeId'] === null) delete updated['modeId']
    deviceSessions.set(String(params['sessionId']), updated)
    return { session: updated }
  })

  dev.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: `ls_${p.sessionId}`, deviceId, cwd: p.cwd ?? '/work', sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  dev.handlers.set('node.lease.release', () => ({ released: true }))

  dev.handlers.set('node.session.archive', (params: any) => {
    const cur = deviceSessions.get(params.sessionId)
    if (cur) cur['state'] = 'archived'
    return { archived: true }
  })

  await dev.connect()
})

after(async () => {
  dev.close()
  await env.close()
  rmSync(tmpDir, { recursive: true, force: true })
})

test('PATCH /sessions/:id and POST /sessions/:id/permissions share identical structured E_CONFLICT(reason=turn_active, field) during active turn', async () => {
  configureCalls = []
  const opened = await env.http('POST', '/api/v1/sessions', {
    body: { deviceId, agentId: 'agent-1', mode: 'new', writes: true, permissionMode: 'write', model: 'm1' },
  })
  assert.equal(opened.status, 201)
  const sid = opened.body.session.id as string

  // Start a running turn
  await dev.append(sid, [ev(sid, 'turn_started', next())])
  await waitFor(async () => (await env.hub.store.require(sid)).state === 'running')

  // 1. POST /permissions without whenIdle -> 409 E_CONFLICT with reason='turn_active', field='permissionMode'
  const permConflict = await env.http('POST', `/api/v1/sessions/${sid}/permissions`, {
    body: { permissionMode: 'read' },
  })
  assert.equal(permConflict.status, 409)
  assert.equal(permConflict.body.error.code, 'E_CONFLICT')
  assert.equal(permConflict.body.error.details?.reason, 'turn_active')
  assert.equal(permConflict.body.error.details?.field, 'permissionMode')

  // 2. PATCH /sessions/:id without whenIdle -> 409 E_CONFLICT with reason='turn_active' and exact field
  const patchCases: Array<{ body: Record<string, unknown>; field: string }> = [
    { body: { permissionMode: 'full' }, field: 'permissionMode' },
    { body: { model: 'm2' }, field: 'model' },
    { body: { effort: 'high' }, field: 'effort' },
    { body: { modeId: 'ask', planMode: false }, field: 'modeId' },
    { body: { planMode: true }, field: 'planMode' },
    { body: { cwd: '/work/sub' }, field: 'cwd' },
  ]
  for (const c of patchCases) {
    const res = await env.http('PATCH', `/api/v1/sessions/${sid}`, { body: c.body })
    assert.equal(res.status, 409, JSON.stringify(res.body))
    assert.equal(res.body.error.code, 'E_CONFLICT')
    assert.equal(res.body.error.details?.reason, 'turn_active')
    assert.equal(res.body.error.details?.field, c.field)
  }
  assert.equal(configureCalls.length, 0, 'hub must reject busy non-deferred changes without spamming device')

  // 3. Title-only PATCH still succeeds mid-turn
  const renamed = await env.http('PATCH', `/api/v1/sessions/${sid}`, {
    body: { title: 'Mid-turn title' },
  })
  assert.equal(renamed.status, 200)
  assert.equal(renamed.body.session.title, 'Mid-turn title')

  // End turn cleanly
  await dev.append(sid, [ev(sid, 'turn_ended', next())])
  await waitFor(async () => (await env.hub.store.require(sid)).state === 'idle')
})

test('whenIdle queues and merges multiple mid-turn changes across PATCH & /permissions and auto-applies when idle', async () => {
  configureCalls = []
  const clientRead = await env.pairDevice('cfg-sse-reader', 'client', 'read')
  const opened = await env.http('POST', '/api/v1/sessions', {
    body: { deviceId, agentId: 'agent-1', mode: 'new', writes: true, permissionMode: 'write', model: 'm1' },
  })
  assert.equal(opened.status, 201)
  const sid = opened.body.session.id as string

  const sse = await openSse(`${env.base}/api/v1/sessions/${sid}/stream`, clientRead.token)
  assert.equal(sse.status, 200)
  try {
    await waitFor(() => sse.msgs.some((m) => m.type === 'subscribed'))

    // Start turn + raise an approval request so session visits running & waiting_user
    await dev.append(sid, [
      ev(sid, 'turn_started', next()),
      ev(sid, 'app_request', next(), {
        requestId: 'req-wait-1',
        type: 'session/request_permission',
        requestKind: 'approval',
        action: 'Run command',
        options: [{ id: 'allow', kind: 'allow_once', name: 'Allow' }],
      }),
    ])
    await waitFor(async () => (await env.hub.store.require(sid)).state === 'waiting_user')

    // 1. Queue permissionMode='read' via POST /permissions with whenIdle: true
    const d1 = await env.http('POST', `/api/v1/sessions/${sid}/permissions`, {
      body: { permissionMode: 'read', whenIdle: true },
    })
    assert.equal(d1.status, 200, JSON.stringify(d1.body))
    assert.equal(d1.body.deferred, true)
    assert.deepEqual(d1.body.pendingConfig, { permissionMode: 'read' })
    assert.equal(d1.body.session.permissionMode, 'write', 'session meta stays truthful until applied')

    // 2. Queue model='m2' + effort='high' via PATCH /sessions/:id with whenIdle: true
    const d2 = await env.http('PATCH', `/api/v1/sessions/${sid}`, {
      body: { model: 'm2', effort: 'high', whenIdle: true },
    })
    assert.equal(d2.status, 200, JSON.stringify(d2.body))
    assert.equal(d2.body.deferred, true)
    assert.deepEqual(d2.body.pendingConfig, { permissionMode: 'read', model: 'm2', effort: 'high' })

    // 3. Override permissionMode to 'full' -> latest value wins while keeping model & effort
    const d3 = await env.http('POST', `/api/v1/sessions/${sid}/permissions`, {
      body: { permissionMode: 'full', whenIdle: true },
    })
    assert.equal(d3.status, 200)
    assert.equal(d3.body.deferred, true)
    assert.deepEqual(d3.body.pendingConfig, { permissionMode: 'full', model: 'm2', effort: 'high' })
    assert.equal(configureCalls.length, 0, 'no device configure RPC while turn/request active')

    // Turn ends while approval request is still pending -> MUST NOT flush yet!
    await dev.append(sid, [ev(sid, 'turn_ended', next())])
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(configureCalls.length, 0, 'must wait until pending_requests is empty too')

    // Resolve the pending request -> session settles to idle -> hub auto-applies merged config!
    await dev.append(sid, [ev(sid, 'app_request_cancelled', next(), { requestId: 'req-wait-1' })])
    await waitFor(() => configureCalls.length === 1, 5000)

    assert.equal(configureCalls[0]!['sessionId'], sid)
    assert.equal(configureCalls[0]!['permissionMode'], 'full')
    assert.equal(configureCalls[0]!['model'], 'm2')
    assert.equal(configureCalls[0]!['effort'], 'high')

    // Session meta updated & SSE meta frame pushed + notice event emitted
    await waitFor(async () => {
      const m = await env.hub.store.getMeta(sid)
      return m?.permissionMode === 'full' && m?.model === 'm2' && m?.effort === 'high'
    }, 5000)
    assert.equal(env.hub.getPendingSessionConfig(sid), undefined, 'pending config cleared after apply')

    await waitFor(() =>
      sse.msgs.some((m) => m.type === 'meta' && m.session?.permissionMode === 'full' && m.session?.model === 'm2'),
    5000)
    await waitFor(() =>
      sse.msgs.some((m) => m.type === 'event' && m.event?.kind === 'notice' && m.event?.code === 'SESSION_CONFIG_APPLIED'),
    5000)

    // Agent preferences were persisted from the deferred apply
    const pref = await env.hub.agentPreferences.get(deviceId, 'agent-1')
    assert.equal(pref?.permissionMode, 'full')
    assert.equal(pref?.model, 'm2')
    assert.equal(pref?.effort, 'high')
  } finally {
    sse.abort()
  }
})

test('deferred config handles device-side turn_active race, permanent failure warning notice, and archive cleanup', async () => {
  configureCalls = []
  const opened = await env.http('POST', '/api/v1/sessions', {
    body: { deviceId, agentId: 'agent-1', mode: 'new', writes: true, permissionMode: 'write', model: 'm1' },
  })
  assert.equal(opened.status, 201)
  const sid = opened.body.session.id as string

  const origConfigure = dev.handlers.get('node.session.configure')!
  try {
    // 1. Device-side race: hub thinks idle, device rejects once with legacy E_CONFLICT({ field: 'model' }) (no reason).
    let rejectOnce = true
    dev.handlers.set('node.session.configure', (params: Record<string, unknown>) => {
      if (rejectOnce) {
        rejectOnce = false
        throw Object.assign(
          new Error('finish the active turn before changing model, effort, permissions, mode or directory'),
          { code: 'E_CONFLICT', details: { field: 'model' } },
        )
      }
      return origConfigure(params)
    })

    // Without whenIdle: hub normalizes legacy device error to include reason='turn_active'
    const strictRace = await env.http('PATCH', `/api/v1/sessions/${sid}`, { body: { model: 'm2' } })
    assert.equal(strictRace.status, 409)
    assert.equal(strictRace.body.error.code, 'E_CONFLICT')
    assert.equal(strictRace.body.error.details?.reason, 'turn_active')
    assert.equal(strictRace.body.error.details?.field, 'model')

    // With whenIdle: hub catches device turn_active race, queues it, and safety-net flushes once device accepts
    rejectOnce = true
    const deferredRace = await env.http('PATCH', `/api/v1/sessions/${sid}`, {
      body: { model: 'm3', whenIdle: true },
    })
    assert.equal(deferredRace.status, 200)
    assert.equal(deferredRace.body.deferred, true)
    assert.deepEqual(deferredRace.body.pendingConfig, { model: 'm3' })
    await waitFor(async () => (await env.hub.store.getMeta(sid))?.model === 'm3', 5000)

    // 2. Permanent failure during deferred flush emits E_DEFERRED_CONFIG_FAILED warn notice and clears queue
    await dev.append(sid, [ev(sid, 'turn_started', next())])
    await waitFor(async () => (await env.hub.store.require(sid)).state === 'running')
    const queuedFail = await env.http('PATCH', `/api/v1/sessions/${sid}`, {
      body: { model: 'forbidden-model', whenIdle: true },
    })
    assert.equal(queuedFail.status, 200)
    assert.equal(queuedFail.body.deferred, true)

    dev.handlers.set('node.session.configure', () => {
      throw Object.assign(new Error('model forbidden by policy'), { code: 'E_FORBIDDEN' })
    })
    await dev.append(sid, [ev(sid, 'turn_ended', next())])
    await waitFor(async () => {
      const snap = await env.hub.store.snapshot(sid)
      return snap.events.some((e: any) => e.kind === 'notice' && e.code === 'E_DEFERRED_CONFIG_FAILED' && e.tone === 'warn')
    }, 5000)
    assert.equal(env.hub.getPendingSessionConfig(sid), undefined, 'failed deferred config must not stay queued')

    // 3. Archiving a session clears any queued deferred config without calling device configure
    dev.handlers.set('node.session.configure', origConfigure)
    configureCalls = []
    await dev.append(sid, [ev(sid, 'turn_started', next())])
    await waitFor(async () => (await env.hub.store.require(sid)).state === 'running')
    const queuedArch = await env.http('PATCH', `/api/v1/sessions/${sid}`, {
      body: { permissionMode: 'read', whenIdle: true },
    })
    assert.equal(queuedArch.status, 200)
    assert.ok(env.hub.getPendingSessionConfig(sid))

    const arch = await env.http('POST', `/api/v1/sessions/${sid}/archive`, {})
    assert.equal(arch.status, 200)
    assert.equal(env.hub.getPendingSessionConfig(sid), undefined, 'archive clears queued deferred config')
    assert.equal(configureCalls.length, 0)
  } finally {
    dev.handlers.set('node.session.configure', origConfigure)
  }
})
