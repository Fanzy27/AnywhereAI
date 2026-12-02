/**
 * End-to-end Hub HTTP + SSE + device terminal + agent auth recheck test.
 * Verifies:
 *   1. `GET /api/v1/agents` exposes `state: 'needs_login'` and `loginHint`
 *   2. Device-level terminal routes (`/api/v1/devices/:id/terminals`) work without an existing session
 *   3. Completing login + `POST /api/v1/agents/:id/recheck` invalidates stale Hub catalog cache, pushes
 *      `core.node.update`, emits SSE `device_presence`, and immediately updates `GET /api/v1/agents` -> `ready`
 *   4. Older nodes without `node.agent.recheck` degrade gracefully via `node.agent.catalog`
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, nodeHello, waitFor, type Env } from './helpers.ts'

let env: Env
let dev: TestDevice
let deviceId: string
let deviceToken: string

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('remote-box-test')
  deviceId = p.deviceId
  deviceToken = p.token
  dev = new TestDevice(env, p.token, 'remote-box-test')
})

after(async () => {
  dev.close()
  await env.close()
})

test('full login lifecycle over Hub HTTP + SSE: needs_login -> device terminal login -> recheck -> ready & catalog unlocked', async () => {
  let signedIn = false
  let helloRev = 1
  const termCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  const meta = { capabilities: ['terminal'], transport: 'ssh-relay', sshHost: 'remote-box-mock' }

  const buildAgents = () => [
    {
      id: 'cursor',
      kind: 'cli',
      name: 'Cursor Agent',
      loginHint: 'Run `cursor-agent login` in terminal',
      engine: { runtime: 'acp:cursor', ...(signedIn ? { model: 'claude-4.5-opus' } : {}), version: '2026.12.01' },
      state: signedIn ? 'ready' : 'needs_login',
      capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false },
    },
  ]

  dev.agents = buildAgents()

  dev.handlers.set('node.agent.catalog', () => ({
    agentId: 'cursor',
    models: signedIn ? [{ id: 'claude-4.5-opus', name: 'Claude 4.5 Opus', efforts: [{ id: 'high' }], defaultEffort: 'high' }] : [],
    ...(signedIn ? { model: 'claude-4.5-opus', effort: 'high' } : {}),
    canSwitch: signedIn,
    source: signedIn ? 'runtime' : 'static',
  }))

  dev.handlers.set('node.agent.recheck', async () => {
    const prev = (dev.agents![0] as Record<string, unknown>)['state']
    dev.agents = buildAgents()
    const changed = (dev.agents[0] as Record<string, unknown>)['state'] !== prev
    if (changed) {
      helloRev++
      await dev.rpc('core.node.update', {
        node: {
          ...nodeHello('remote-box-test', helloRev, dev.agents),
          meta,
        },
      })
    }
    return { agents: dev.agents, changed }
  })

  dev.handlers.set('node.terminal.open', (p: any) => {
    termCalls.push({ method: 'open', params: p })
    return { terminalId: p.terminalId, sessionId: p.sessionId, cwd: '/home/dev', shell: 'ssh:remote-box-mock', pid: 1001, cols: p.cols, rows: p.rows }
  })
  dev.handlers.set('node.terminal.input', (p: any) => {
    termCalls.push({ method: 'input', params: p })
    if (String(p.data).includes('cursor-agent login')) signedIn = true
    return { accepted: true }
  })
  dev.handlers.set('node.terminal.read', (p: any) => {
    termCalls.push({ method: 'read', params: p })
    return { terminalId: p.terminalId, cursor: 1, truncated: false, chunks: p.after === 0 ? [{ seq: 1, data: 'Logged in!\r\n' }] : [], status: 'running', exitCode: null }
  })
  dev.handlers.set('node.terminal.close', (p: any) => {
    termCalls.push({ method: 'close', params: p })
    return { closed: true }
  })

  await dev.connect({ hello: false })
  await dev.rpc('core.hello', {
    protocolVersions: ['1.0'],
    deviceToken,
    client: { kind: 'node', version: '0' },
    node: { ...nodeHello('remote-box-test', helloRev, dev.agents), meta },
  })

  // 1. Initial GET /api/v1/agents exposes needs_login + loginHint, and catalog is empty (cached)
  const listBefore = await env.http('GET', '/api/v1/agents')
  assert.equal(listBefore.status, 200)
  const agBefore = listBefore.body.agents.find((a: any) => a.id === 'cursor' && a.deviceId === deviceId)
  assert.equal(agBefore.state, 'needs_login')
  assert.equal(agBefore.loginHint, 'Run `cursor-agent login` in terminal')
  const catBefore = await env.http('GET', `/api/v1/agents/cursor/catalog?deviceId=${encodeURIComponent(deviceId)}`)
  assert.equal(catBefore.status, 200)
  assert.equal(catBefore.body.catalog.models.length, 0)

  // 2. Recheck before login reports changed: false and stays needs_login
  const recheckBefore = await env.http('POST', `/api/v1/agents/cursor/recheck?deviceId=${encodeURIComponent(deviceId)}`)
  assert.equal(recheckBefore.status, 200)
  assert.equal(recheckBefore.body.changed, false)
  assert.equal(recheckBefore.body.agent.state, 'needs_login')

  // 3. Subscribe to global SSE fanout to verify live `device_presence` broadcast upon recovery
  const presenceEvents: Array<Record<string, unknown>> = []
  const offPresence = env.hub.fanout.attachAll((_sid, msg: any) => {
    if (msg.type === 'device_presence') presenceEvents.push(msg)
  })

  try {
    // 4. Open a device-level terminal (NO session exists!) and run login command
    const openTerm = await env.http('POST', `/api/v1/devices/${encodeURIComponent(deviceId)}/terminals`, { body: { cols: 90, rows: 24 } })
    assert.equal(openTerm.status, 200, JSON.stringify(openTerm.body))
    const termId = openTerm.body.terminalId as string
    assert.equal(openTerm.body.sessionId, '__device__')

    const sendCmd = await env.http('POST', `/api/v1/devices/${encodeURIComponent(deviceId)}/terminals/${encodeURIComponent(termId)}/input`, {
      body: { inputId: 'in_1', data: 'cursor-agent login\r' },
    })
    assert.equal(sendCmd.status, 200)
    assert.equal(signedIn, true)

    const readOut = await env.http('GET', `/api/v1/devices/${encodeURIComponent(deviceId)}/terminals/${encodeURIComponent(termId)}?after=0`)
    assert.equal(readOut.status, 200)
    assert.equal(readOut.body.chunks[0].data, 'Logged in!\r\n')

    const closeTerm = await env.http('DELETE', `/api/v1/devices/${encodeURIComponent(deviceId)}/terminals/${encodeURIComponent(termId)}`)
    assert.equal(closeTerm.status, 200)
    assert.ok(termCalls.some((c) => c.method === 'open' && c.params['sessionId'] === '__device__'))
    assert.ok(termCalls.some((c) => c.method === 'close' && c.params['terminalId'] === termId))

    // 5. Trigger recheck -> flips needs_login -> ready, pushes core.node.update -> SSE device_presence, clears catalog cache
    const recheckAfter = await env.http('POST', `/api/v1/agents/cursor/recheck?deviceId=${encodeURIComponent(deviceId)}`)
    assert.equal(recheckAfter.status, 200, JSON.stringify(recheckAfter.body))
    assert.equal(recheckAfter.body.changed, true)
    assert.equal(recheckAfter.body.agent.state, 'ready')

    const listAfter = await env.http('GET', '/api/v1/agents')
    const agAfter = listAfter.body.agents.find((a: any) => a.id === 'cursor' && a.deviceId === deviceId)
    assert.equal(agAfter.state, 'ready')
    assert.equal(agAfter.engine.model, 'claude-4.5-opus')

    await waitFor(() => presenceEvents.some((e) => e['deviceId'] === deviceId && e['online'] === true), 2000, 10)

    const catAfter = await env.http('GET', `/api/v1/agents/cursor/catalog?deviceId=${encodeURIComponent(deviceId)}`)
    assert.equal(catAfter.status, 200)
    assert.deepEqual(catAfter.body.catalog.models.map((m: any) => m.id), ['claude-4.5-opus'])
  } finally {
    offPresence()
  }
})

test('recheck degrades gracefully on older devices without node.agent.recheck', async () => {
  dev.handlers.delete('node.agent.recheck')
  const res = await env.http('POST', `/api/v1/agents/cursor/recheck?deviceId=${encodeURIComponent(deviceId)}`)
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.agentId, 'cursor')
  assert.equal(res.body.agent.state, 'ready')
})
