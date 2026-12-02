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
let devToken: string
let src = 0
const next = (): number => ++src

const deviceSessions = new Map<string, Record<string, unknown>>()
let agentCmdCalls: { agentId: string; cwd?: string }[] = []
let sessionCmdCalls: { sessionId: string }[] = []
let execCalls: any[] = []
let openCalls: any[] = []
let configureCalls: any[] = []

before(async () => {
  tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-cmd-test-')))
  env = await makeEnv({ AA_DATA_DIR: tmpDir })
  const p = await env.pairDevice('cmd-dev')
  deviceId = p.deviceId
  devToken = p.token
  dev = new TestDevice(env, devToken, 'cmd-dev')

  dev.handlers.set('node.agent.commands', (params: any) => {
    agentCmdCalls.push(params)
    return {
      agentId: params.agentId,
      commands: [
        { name: 'plan', description: 'Toggle plan mode', source: 'native', modeAction: 'plan' },
        ...(params.cwd ? [{ name: 'proj-review', description: 'Project review', source: 'skill', scope: 'project' }] : []),
      ],
      modes: [
        { id: 'code', label: 'Code' },
        { id: 'plan', label: 'Plan Mode' },
      ],
      source: 'runtime',
    }
  })

  dev.handlers.set('node.session.open', (params: any) => {
    openCalls.push(params)
    const meta = {
      id: params.sessionId,
      agentId: params.agentId,
      title: params.title ?? '',
      state: 'idle',
      startedBy: params.startedBy ?? 'you',
      writes: params.writes,
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.permissionMode ? { permissionMode: params.permissionMode } : {}),
      ...(typeof params.planMode === 'boolean' ? { planMode: params.planMode } : {}),
      ...(params.modeId ? { modeId: params.modeId } : {}),
    }
    deviceSessions.set(params.sessionId, meta)
    return { session: meta }
  })

  dev.handlers.set('node.session.list', (params: any) => ({
    sessions: [...deviceSessions.values()].filter((s) => s['agentId'] === params.agentId),
  }))

  dev.handlers.set('node.session.configure', (params: any) => {
    configureCalls.push(params)
    const cur = deviceSessions.get(params.sessionId)
    if (!cur) throw Object.assign(new Error('not found'), { code: 'E_SESSION_NOT_FOUND' })
    const updated: Record<string, unknown> = { ...cur }
    if (typeof params.planMode === 'boolean') updated['planMode'] = params.planMode
    else if (params.planMode === null) delete updated['planMode']
    if (typeof params.modeId === 'string') updated['modeId'] = params.modeId
    else if (params.modeId === null) delete updated['modeId']
    deviceSessions.set(params.sessionId, updated)
    return { session: updated }
  })

  dev.handlers.set('node.session.commands', (params: any) => {
    sessionCmdCalls.push(params)
    return {
      sessionId: params.sessionId,
      commands: [
        { name: 'plan', description: 'Toggle plan mode', source: 'native', modeAction: 'plan' },
        { name: 'compact', description: 'Compact context', source: 'native', modeAction: 'compact' },
      ],
      modes: [
        { id: 'code', label: 'Code' },
        { id: 'plan', label: 'Plan Mode' },
      ],
      planMode: true,
      modeId: 'plan',
    }
  })

  dev.handlers.set('node.session.command', (params: any) => {
    execCalls.push(params)
    return {
      ok: true,
      handled: true,
      output: `executed ${params.command}`,
      planMode: false,
      modeId: 'code',
    }
  })

  dev.handlers.set('node.session.archive', (params: any) => {
    deviceSessions.delete(params.sessionId)
    return { archived: true }
  })

  await dev.connect()
})

after(async () => {
  dev.close()
  await env.close()
  rmSync(tmpDir, { recursive: true, force: true })
})

test('GET /api/v1/agents/:id/commands: forwards cwd, caches 60s per (device, agent, cwd), disambiguates & handles offline', async () => {
  agentCmdCalls = []

  const r1 = await env.http('GET', '/api/v1/agents/agent-1/commands')
  assert.equal(r1.status, 200, JSON.stringify(r1.body))
  assert.equal(r1.body.commands.length, 1)
  assert.equal(r1.body.modes.length, 2)
  assert.equal(agentCmdCalls.length, 1)

  // Same key -> cache hit
  const r2 = await env.http('GET', '/api/v1/agents/agent-1/commands')
  assert.equal(r2.status, 200)
  assert.equal(agentCmdCalls.length, 1)

  // Different cwd -> distinct cache key
  const rCwd = await env.http('GET', '/api/v1/agents/agent-1/commands', { query: { cwd: '/tmp/proj-a' } })
  assert.equal(rCwd.status, 200)
  assert.equal(rCwd.body.commands.length, 2)
  assert.equal(agentCmdCalls.length, 2)
  assert.equal(agentCmdCalls[1]?.cwd, '/tmp/proj-a')

  // Cache expires after 60s
  await env.hub.agentCommands('agent-1', {}, Date.now() + 61_000)
  assert.equal(agentCmdCalls.length, 3)

  // Unknown agent -> 404
  assert.equal((await env.http('GET', '/api/v1/agents/unknown-agent/commands')).status, 404)

  // Second device with same agentId -> 409 ambiguous without deviceId, 200 with ?deviceId=
  const p2 = await env.pairDevice('cmd-dev-2')
  const dev2 = new TestDevice(env, p2.token, 'cmd-dev-2')
  dev2.handlers.set('node.agent.commands', () => ({ commands: [{ name: 'custom2', description: 'Dev2', source: 'custom' }] }))
  await dev2.connect()
  try {
    const amb = await env.http('GET', '/api/v1/agents/agent-1/commands')
    assert.equal(amb.status, 409)
    assert.equal(amb.body.error.code, 'E_DEVICE_AMBIGUOUS')

    const d2 = await env.http('GET', '/api/v1/agents/agent-1/commands', { query: { deviceId: p2.deviceId } })
    assert.equal(d2.status, 200)
    assert.equal(d2.body.commands[0].name, 'custom2')
  } finally {
    dev2.close()
    await waitFor(() => !env.hub.isOnline(p2.deviceId))
    await env.auth.revokeDevice({ kind: 'admin' }, p2.deviceId)
  }

  // Offline -> 503
  dev.close()
  await waitFor(() => !env.hub.isOnline(deviceId))
  try {
    const off = await env.http('GET', '/api/v1/agents/agent-1/commands')
    assert.equal(off.status, 503)
    assert.equal(off.body.error.code, 'E_DEVICE_OFFLINE')
  } finally {
    await dev.connect()
  }
})

test('Session open, patch (including null clear), ensureDeviceSession, and explicit planMode=false persistence', async () => {
  openCalls = []
  configureCalls = []

  const opened = await env.http('POST', '/api/v1/sessions', {
    body: { deviceId, agentId: 'agent-1', mode: 'new', writes: false, planMode: true, modeId: 'plan' },
  })
  assert.equal(opened.status, 201, JSON.stringify(opened.body))
  const sid = opened.body.session.id as string
  assert.equal(opened.body.session.planMode, true)
  assert.equal(opened.body.session.modeId, 'plan')
  assert.equal(openCalls[0].planMode, true)
  assert.equal(openCalls[0].modeId, 'plan')

  // PATCH to explicit false & new modeId
  const patched = await env.http('PATCH', `/api/v1/sessions/${sid}`, {
    body: { planMode: false, modeId: 'code' },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.equal(patched.body.session.planMode, false)
  assert.equal(patched.body.session.modeId, 'code')
  assert.equal(configureCalls.at(-1).planMode, false)
  assert.equal(configureCalls.at(-1).modeId, 'code')

  // Subsequent device upsert without planMode must preserve explicit false
  await dev.upsertSession(sid, { title: 'Keep false' })
  const afterUpsert = await env.http('GET', `/api/v1/sessions/${sid}`)
  assert.equal(afterUpsert.body.session.planMode, false)
  assert.equal(afterUpsert.body.session.modeId, 'code')

  // ensureDeviceSession re-opens lost session with persisted planMode/modeId
  deviceSessions.delete(sid)
  openCalls = []
  await env.hub.ensureDeviceSession(sid)
  assert.equal(openCalls.length, 1)
  assert.equal(openCalls[0].planMode, false)
  assert.equal(openCalls[0].modeId, 'code')

  // PATCH with null clears planMode & modeId
  const cleared = await env.http('PATCH', `/api/v1/sessions/${sid}`, {
    body: { planMode: null, modeId: null },
  })
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body))
  assert.equal(cleared.body.session.planMode, undefined)
  assert.equal(cleared.body.session.modeId, undefined)
})

test('GET/POST /api/v1/sessions/:id/commands: auth, attachments pinning, persistence, E_UNSUPPORTED_METHOD fallback, audit & archived check', async () => {
  const clientRead = await env.pairDevice('cmd-cread', 'client', 'read')
  const clientWrite = await env.pairDevice('cmd-cwrite', 'client', 'write')
  sessionCmdCalls = []
  execCalls = []

  const opened = await env.http('POST', '/api/v1/sessions', {
    body: { deviceId, agentId: 'agent-1', mode: 'new', writes: false },
  })
  assert.equal(opened.status, 201)
  const sid = opened.body.session.id as string

  const sse = await openSse(`${env.base}/api/v1/sessions/${sid}/stream`, clientRead.token)
  assert.equal(sse.status, 200)
  try {
    await waitFor(() => sse.msgs.some((m) => m.type === 'subscribed'))

  // GET /sessions/:id/commands queries device & persists commands/modes/planMode/modeId + emits meta
  const cmdsRes = await env.http('GET', `/api/v1/sessions/${sid}/commands`, { token: clientRead.token })
  assert.equal(cmdsRes.status, 200, JSON.stringify(cmdsRes.body))
  assert.equal(cmdsRes.body.commands.length, 2)
  assert.equal(cmdsRes.body.planMode, true)
  assert.equal(cmdsRes.body.modeId, 'plan')
  assert.equal(sessionCmdCalls.length, 1)

  const meta1 = await env.http('GET', `/api/v1/sessions/${sid}`)
  assert.equal(meta1.body.session.planMode, true)
  assert.equal(meta1.body.session.modeId, 'plan')
  assert.equal(meta1.body.session.commands.length, 2)
  assert.equal(meta1.body.session.availableModes.length, 2)
  await waitFor(() => sse.msgs.some((m) => m.type === 'meta' && m.session.planMode === true))

  // Older node returning E_UNSUPPORTED_METHOD falls back to persisted DB state
  const origHandler = dev.handlers.get('node.session.commands')!
  dev.handlers.delete('node.session.commands')
  const fallbackRes = await env.http('GET', `/api/v1/sessions/${sid}/commands`)
  assert.equal(fallbackRes.status, 200, JSON.stringify(fallbackRes.body))
  assert.equal(fallbackRes.body.commands.length, 2)
  assert.equal(fallbackRes.body.planMode, true)
  assert.equal(fallbackRes.body.modeId, 'plan')
  dev.handlers.set('node.session.commands', origHandler)

  // Read token cannot execute commands -> 403
  const forbidden = await env.http('POST', `/api/v1/sessions/${sid}/commands`, {
    token: clientRead.token,
    body: { command: 'plan', args: 'off' },
  })
  assert.equal(forbidden.status, 403)

  // Upload attachment and execute command with attachment -> pins attachment & updates planMode=false + emits meta + writes audit
  const up = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: { authorization: `Bearer ${clientWrite.token}`, 'content-type': 'text/plain', 'x-attachment-name': 'spec.txt' },
    body: Buffer.from('spec content', 'utf8'),
  })
  assert.equal(up.status, 201)
  const att = ((await up.json()) as { attachment: any }).attachment

  const execRes = await env.http('POST', `/api/v1/sessions/${sid}/commands`, {
    token: clientWrite.token,
    body: {
      command: 'plan',
      args: 'off',
      attachments: [{ id: att.id, name: att.name, kind: att.kind, mediaType: att.mediaType, size: att.size, ref: att.ref }],
    },
  })
  assert.equal(execRes.status, 200, JSON.stringify(execRes.body))
  assert.equal(execRes.body.ok, true)
  assert.equal(execRes.body.planMode, false)
  assert.equal(execRes.body.modeId, 'code')
  assert.equal(execCalls.length, 1)
  assert.equal(execCalls[0].attachments[0].ref, att.ref)

  // Attachment is associated with the session and follows the unified 3-day retention policy
  const attRow = (await env.db.query<{ created_at: string | number; expires_at: string | number | null; session_id: string | null }>(
    `SELECT created_at, expires_at, session_id FROM attachments WHERE id=$1`,
    [att.id],
  )).rows[0]
  assert.equal(attRow?.session_id, sid)
  assert.equal(Number(attRow?.expires_at), Number(attRow?.created_at) + 3 * 86_400_000)

    // Audit log entry recorded
    const auditRow = (await env.db.query<{ action: string; details: any }>(`SELECT action, details FROM audit_log WHERE action='session.command' AND target_id=$1`, [sid])).rows[0]
    assert.equal(auditRow?.action, 'session.command')
    assert.equal(auditRow?.details?.command, 'plan')
    assert.equal(auditRow?.details?.ok, true)

  // SessionMeta updated & SSE meta emitted
  await waitFor(() => sse.msgs.some((m) => m.type === 'meta' && m.session.planMode === false && m.session.modeId === 'code'))

  // Offline device rejects GET /commands and POST /commands with 503 E_DEVICE_OFFLINE
  dev.close()
  await waitFor(() => !env.hub.isOnline(deviceId))
  try {
    const offGet = await env.http('GET', `/api/v1/sessions/${sid}/commands`, { token: clientRead.token })
    assert.equal(offGet.status, 503)
    assert.equal(offGet.body.error.code, 'E_DEVICE_OFFLINE')

    const offPost = await env.http('POST', `/api/v1/sessions/${sid}/commands`, {
      token: clientWrite.token,
      body: { command: 'plan' },
    })
    assert.equal(offPost.status, 503)
    assert.equal(offPost.body.error.code, 'E_DEVICE_OFFLINE')
  } finally {
    await dev.connect()
  }

  // Archived session rejects command execution with 409 E_CONFLICT
  const arch = await env.http('POST', `/api/v1/sessions/${sid}/archive`)
  assert.equal(arch.status, 200)
  const afterArch = await env.http('POST', `/api/v1/sessions/${sid}/commands`, {
    token: clientWrite.token,
    body: { command: 'plan' },
  })
  assert.equal(afterArch.status, 409)
  assert.equal(afterArch.body.error.code, 'E_CONFLICT')
  } finally {
    sse.abort()
  }
})

test('SSE & DB projection for commands_updated, mode_changed, command_result (per-session, client-events, replay)', async () => {
  const clientRead = await env.pairDevice('cmd-sse-read', 'client', 'read')
  const opened = await env.http('POST', '/api/v1/sessions', {
    body: { deviceId, agentId: 'agent-1', mode: 'new', writes: false },
  })
  assert.equal(opened.status, 201)
  const sid = opened.body.session.id as string

  const sessSse = await openSse(`${env.base}/api/v1/sessions/${sid}/stream`, clientRead.token)
  const clientSse = await openSse(`${env.base}/api/v1/client/events`, clientRead.token)
  let replaySse: Awaited<ReturnType<typeof openSse>> | undefined
  assert.equal(sessSse.status, 200)
  assert.equal(clientSse.status, 200)
  try {
    await waitFor(() => sessSse.msgs.some((m) => m.type === 'subscribed'))

    const initialMeta = (await env.http('GET', `/api/v1/sessions/${sid}`)).body.session
    assert.equal(initialMeta.planMode, undefined)

    await dev.append(sid, [
      ev(sid, 'commands_updated', next(), {
        commands: [{ name: 'review', description: 'Review changes', source: 'native', modeAction: 'review' }],
        modes: [{ id: 'architect', label: 'Architect' }],
      }),
      ev(sid, 'mode_changed', next(), {
        planMode: true,
        modeId: 'architect',
        permissionMode: 'full',
        reason: 'runtime switch',
      }),
      ev(sid, 'command_result', next(), {
        command: 'review',
        args: '--all',
        ok: true,
        output: 'No issues found',
      }),
    ])

    // Wait for per-session SSE events + meta frame
    await waitFor(() =>
      sessSse.msgs.some((m) => m.type === 'event' && m.event.kind === 'commands_updated')
      && sessSse.msgs.some((m) => m.type === 'event' && m.event.kind === 'mode_changed')
      && sessSse.msgs.some((m) => m.type === 'event' && m.event.kind === 'command_result')
      && sessSse.msgs.some((m) => m.type === 'meta' && m.session.planMode === true && m.session.modeId === 'architect'),
    )

    // Wait for whole-shell /api/v1/client/events forwarding
    await waitFor(() =>
      clientSse.msgs.some((m) => m.type === 'event' && m.event.sessionId === sid && m.event.kind === 'commands_updated')
      && clientSse.msgs.some((m) => m.type === 'event' && m.event.sessionId === sid && m.event.kind === 'mode_changed')
      && clientSse.msgs.some((m) => m.type === 'event' && m.event.sessionId === sid && m.event.kind === 'command_result')
      && clientSse.msgs.some((m) => m.type === 'meta' && m.session.id === sid && m.session.planMode === true),
    )

    // Verify DB projection on SessionMeta
    const metaAfter = (await env.http('GET', `/api/v1/sessions/${sid}`)).body.session
    assert.equal(metaAfter.planMode, true)
    assert.equal(metaAfter.modeId, 'architect')
    assert.equal(metaAfter.permissionMode, 'full')
    assert.equal(metaAfter.commands[0].name, 'review')
    assert.equal(metaAfter.availableModes[0].id, 'architect')

    // Verify SseReplayStore catch-up from after=0
    replaySse = await openSse(`${env.base}/api/v1/client/events?after=0`, clientRead.token)
    assert.equal(replaySse.status, 200)
    await waitFor(() =>
      replaySse!.msgs.some((m) => m.type === 'event' && m.event.sessionId === sid && m.event.kind === 'command_result'),
    )
  } finally {
    sessSse.abort()
    clientSse.abort()
    replaySse?.abort()
  }
})

test('Subagent mode_changed / commands_updated / command_result stream via SSE without mutating root SessionMeta', async () => {
  const clientRead = await env.pairDevice('cmd-sub-read', 'client', 'read')
  const opened = await env.http('POST', '/api/v1/sessions', {
    body: { deviceId, agentId: 'agent-1', mode: 'new', writes: false, planMode: false, modeId: 'code' },
  })
  assert.equal(opened.status, 201)
  const sid = opened.body.session.id as string

  const sessSse = await openSse(`${env.base}/api/v1/sessions/${sid}/stream`, clientRead.token)
  assert.equal(sessSse.status, 200)
  try {
    await waitFor(() => sessSse.msgs.some((m) => m.type === 'subscribed'))
    const metaCountBefore = sessSse.msgs.filter((m) => m.type === 'meta').length

    await dev.append(sid, [
      {
        ...ev(sid, 'commands_updated', next(), {
          commands: [{ name: 'sub-only', description: 'Subagent command', source: 'custom' }],
          modes: [{ id: 'sub-mode', label: 'Sub Mode' }],
        }),
        agentPath: ['child-1'],
      },
      {
        ...ev(sid, 'mode_changed', next(), {
          planMode: true,
          modeId: 'sub-plan',
          permissionMode: 'full',
          reason: 'subagent switch',
        }),
        agentPath: ['child-1'],
      },
      {
        ...ev(sid, 'command_result', next(), {
          command: 'sub-only',
          ok: true,
          planMode: true,
          modeId: 'sub-plan',
        }),
        agentPath: ['child-1'],
      },
    ])

    await waitFor(() =>
      sessSse.msgs.some((m) => m.type === 'event' && m.event.kind === 'commands_updated' && m.event.agentPath?.[0] === 'child-1')
      && sessSse.msgs.some((m) => m.type === 'event' && m.event.kind === 'mode_changed' && m.event.agentPath?.[0] === 'child-1')
      && sessSse.msgs.some((m) => m.type === 'event' && m.event.kind === 'command_result' && m.event.agentPath?.[0] === 'child-1'),
    )

    // Root SessionMeta and DB columns must remain unchanged and no root `meta` SSE frame should be emitted
    const metaAfter = (await env.http('GET', `/api/v1/sessions/${sid}`)).body.session
    assert.equal(metaAfter.planMode, false)
    assert.equal(metaAfter.modeId, 'code')
    assert.equal(metaAfter.permissionMode, 'read')
    assert.equal(metaAfter.commands, undefined)
    assert.equal(metaAfter.availableModes, undefined)
    assert.equal(sessSse.msgs.filter((m) => m.type === 'meta').length, metaCountBefore)

    // Child events are persisted in session_events and returned in snapshot
    const snap = (await env.http('GET', `/api/v1/sessions/${sid}/snapshot`)).body
    assert.equal(snap.events.filter((e: any) => Array.isArray(e.agentPath) && e.agentPath[0] === 'child-1').length, 3)
  } finally {
    sessSse.abort()
  }
})

test('PATCH with null clears emits a single accurate SSE meta frame', async () => {
  const clientRead = await env.pairDevice('cmd-patch-sse-read', 'client', 'read')
  const opened = await env.http('POST', '/api/v1/sessions', {
    body: { deviceId, agentId: 'agent-1', mode: 'new', writes: false, planMode: true, modeId: 'plan' },
  })
  assert.equal(opened.status, 201)
  const sid = opened.body.session.id as string

  // Simulate an older/partial device configure response that still echoes stale planMode/modeId before hub clears nulls
  const origConfigure = dev.handlers.get('node.session.configure')!
  dev.handlers.set('node.session.configure', (params: any) => {
    const cur = deviceSessions.get(params.sessionId)
    if (!cur) throw Object.assign(new Error('not found'), { code: 'E_SESSION_NOT_FOUND' })
    return { session: { ...cur } }
  })

  const sessSse = await openSse(`${env.base}/api/v1/sessions/${sid}/stream`, clientRead.token)
  assert.equal(sessSse.status, 200)
  try {
    await waitFor(() => sessSse.msgs.some((m) => m.type === 'subscribed'))
    const initialMetaCount = sessSse.msgs.filter((m) => m.type === 'meta').length

    const cleared = await env.http('PATCH', `/api/v1/sessions/${sid}`, {
      body: { planMode: null, modeId: null },
    })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.session.planMode, undefined)
    assert.equal(cleared.body.session.modeId, undefined)

    await waitFor(() => sessSse.msgs.filter((m) => m.type === 'meta').length >= initialMetaCount + 1)
    // Allow a brief tick to verify no second stale/duplicate meta frame arrives
    await new Promise((r) => setTimeout(r, 50))
    const newMetas = sessSse.msgs.filter((m) => m.type === 'meta').slice(initialMetaCount)
    assert.equal(newMetas.length, 1, `expected 1 meta frame, got ${newMetas.length}: ${JSON.stringify(newMetas)}`)
    assert.equal(newMetas[0]!.session.planMode, undefined)
    assert.equal(newMetas[0]!.session.modeId, undefined)
  } finally {
    dev.handlers.set('node.session.configure', origConfigure)
    sessSse.abort()
  }
})

test('Combined PATCH title + device fields is atomic (single meta SSE frame, no offline/error title leak)', async () => {
  const clientRead = await env.pairDevice('cmd-patch-combined-read', 'client', 'read')
  const opened = await env.http('POST', '/api/v1/sessions', {
    body: { deviceId, agentId: 'agent-1', mode: 'new', writes: false, title: 'initial', planMode: false, modeId: 'code' },
  })
  assert.equal(opened.status, 201)
  const sid = opened.body.session.id as string

  const sessSse = await openSse(`${env.base}/api/v1/sessions/${sid}/stream`, clientRead.token)
  assert.equal(sessSse.status, 200)
  try {
    await waitFor(() => sessSse.msgs.some((m) => m.type === 'subscribed'))
    const initialMetaCount = sessSse.msgs.filter((m) => m.type === 'meta').length
    const notifyBefore = dev.notifications.length

    // 1. Online combined PATCH { title: 'x', planMode: true } -> 200 and exactly 1 meta SSE frame with both fields
    const patched = await env.http('PATCH', `/api/v1/sessions/${sid}`, {
      body: { title: 'x', planMode: true },
    })
    assert.equal(patched.status, 200, JSON.stringify(patched.body))
    assert.equal(patched.body.session.title, 'x')
    assert.equal(patched.body.session.titleSource, 'user')
    assert.equal(patched.body.session.planMode, true)

    await waitFor(() => sessSse.msgs.filter((m) => m.type === 'meta').length >= initialMetaCount + 1)
    await new Promise((r) => setTimeout(r, 50))
    const combinedMetas = sessSse.msgs.filter((m) => m.type === 'meta').slice(initialMetaCount)
    assert.equal(combinedMetas.length, 1, `expected 1 meta frame, got ${combinedMetas.length}: ${JSON.stringify(combinedMetas)}`)
    assert.equal(combinedMetas[0]!.session.title, 'x')
    assert.equal(combinedMetas[0]!.session.titleSource, 'user')
    assert.equal(combinedMetas[0]!.session.planMode, true)

    await waitFor(() =>
      dev.notifications.slice(notifyBefore).some((n) => n.method === 'node.session.title_sync' && n.params?.sessionId === sid && n.params?.title === 'x'),
    )

    // Subsequent engine upsert must not overwrite user title set via combined PATCH
    await dev.upsertSession(sid, { title: 'Engine attempt', titleSource: 'engine' })
    const afterUpsert = (await env.http('GET', `/api/v1/sessions/${sid}`)).body.session
    assert.equal(afterUpsert.title, 'x')
    assert.equal(afterUpsert.titleSource, 'user')

    // 2. Rejected configure on combined PATCH leaves title unchanged and emits 0 meta frames
    const origConfigure = dev.handlers.get('node.session.configure')!
    const beforeRejectMetaCount = sessSse.msgs.filter((m) => m.type === 'meta').length
    dev.handlers.set('node.session.configure', () => {
      throw Object.assign(new Error('configure rejected'), { code: 'E_CONFLICT' })
    })
    try {
      const rejected = await env.http('PATCH', `/api/v1/sessions/${sid}`, {
        body: { title: 'reject-leak', planMode: false },
      })
      assert.equal(rejected.status, 409)
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(sessSse.msgs.filter((m) => m.type === 'meta').length, beforeRejectMetaCount)
      const afterReject = (await env.http('GET', `/api/v1/sessions/${sid}`)).body.session
      assert.equal(afterReject.title, 'x')
      assert.equal(afterReject.planMode, true)
    } finally {
      dev.handlers.set('node.session.configure', origConfigure)
    }

    // 3. Offline device on combined PATCH returns 503 E_DEVICE_OFFLINE, leaves title unchanged, and emits 0 meta frames
    const beforeOfflineMetaCount = sessSse.msgs.filter((m) => m.type === 'meta').length
    dev.close()
    await waitFor(() => !env.hub.isOnline(deviceId))
    try {
      const offlinePatch = await env.http('PATCH', `/api/v1/sessions/${sid}`, {
        body: { title: 'offline-leak', planMode: false },
      })
      assert.equal(offlinePatch.status, 503, JSON.stringify(offlinePatch.body))
      assert.equal(offlinePatch.body.error.code, 'E_DEVICE_OFFLINE')
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(sessSse.msgs.filter((m) => m.type === 'meta').length, beforeOfflineMetaCount)
      const afterOffline = (await env.http('GET', `/api/v1/sessions/${sid}`)).body.session
      assert.equal(afterOffline.title, 'x')
      assert.equal(afterOffline.titleSource, 'user')
      assert.equal(afterOffline.planMode, true)
    } finally {
      await dev.connect()
    }
  } finally {
    sessSse.abort()
  }
})
