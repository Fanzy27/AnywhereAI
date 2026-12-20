/**
 * Regression test for BUG 1 (Core Hub -> HTTP REST & Chief tool error passthrough):
 * Ensures `E_MODEL_UNSUPPORTED` and `E_EFFORT_UNSUPPORTED` raised by a DeviceNode during
 * `node.session.open` or `node.session.configure` propagate intact as HTTP 422 with exact error codes
 * and structured details instead of being overwritten into HTTP 503 `E_AGENT_UNAVAILABLE`.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { ProtocolError } from '@anywhereai/protocol'
import { makeEnv, stopShared, TestDevice, nodeHello } from './helpers.ts'
import { toToolError } from '../src/chief/errors.ts'

after(async () => {
  await stopShared()
})

test('Hub HTTP POST /api/v1/sessions and PATCH /api/v1/sessions/:id preserve E_MODEL_UNSUPPORTED and E_EFFORT_UNSUPPORTED as HTTP 422', async () => {
  const env = await makeEnv({ AA_RPC_TIMEOUT_MS: '10000' })
  const pair = await env.pairDevice('win-codex-acp')
  const dev = new TestDevice(env, pair.token, 'win-codex-acp')
  dev.agents = [
    {
      ...(nodeHello().agents[0] as Record<string, unknown>),
      id: 'codex-acp',
      kind: 'cli',
      name: 'Codex (ACP)',
      engine: { runtime: 'acp:codex-acp', model: 'gpt-5.4' },
    },
  ]

  let leaseReleased = 0
  dev.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: `lease_${p.sessionId}`, deviceId: pair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  dev.handlers.set('node.lease.release', () => {
    leaseReleased++
    return { released: true }
  })
  dev.handlers.set('node.session.list', () => ({ sessions: [] }))
  dev.handlers.set('node.session.open', (p: any) => {
    if (p.model === 'bad-model') {
      throw new ProtocolError('E_MODEL_UNSUPPORTED', 'ACP agent did not switch to model bad-model: Invalid params', {
        reason: 'E_MODEL_UNSUPPORTED',
        model: 'bad-model',
      })
    }
    if (p.effort === 'ultra') {
      throw new ProtocolError('E_EFFORT_UNSUPPORTED', 'ACP agent did not accept effort ultra: Invalid params', {
        reason: 'E_EFFORT_UNSUPPORTED',
        effort: 'ultra',
        model: p.model ?? 'gpt-5.4',
      })
    }
    const normalizedModel = typeof p.model === 'string' && p.model.endsWith('[high]') ? p.model.slice(0, -6) : p.model
    return {
      session: {
        id: p.sessionId,
        agentId: p.agentId,
        title: p.title ?? '',
        cwd: p.cwd,
        state: 'idle',
        startedBy: p.startedBy ?? 'you',
        writes: p.writes ?? true,
        permissionMode: p.permissionMode ?? 'write',
        ...(normalizedModel ? { model: normalizedModel } : {}),
        ...(p.effort ? { effort: p.effort } : {}),
      },
      engineRef: `eng_${p.sessionId}`,
    }
  })
  dev.handlers.set('node.session.configure', (p: any) => {
    if (p.model === 'bad-model') {
      throw new ProtocolError('E_MODEL_UNSUPPORTED', 'ACP agent did not switch to model bad-model: Invalid params', {
        reason: 'E_MODEL_UNSUPPORTED',
        model: 'bad-model',
      })
    }
    if (p.effort === 'ultra') {
      throw new ProtocolError('E_EFFORT_UNSUPPORTED', 'ACP agent did not accept effort ultra: Invalid params', {
        reason: 'E_EFFORT_UNSUPPORTED',
        effort: 'ultra',
        model: p.model ?? 'gpt-5.4',
      })
    }
    const normalizedModel = typeof p.model === 'string' && p.model.endsWith('[high]') ? p.model.slice(0, -6) : p.model
    return {
      session: {
        id: p.sessionId,
        agentId: 'codex-acp',
        title: '',
        cwd: '/tmp/proj',
        state: 'idle',
        startedBy: 'you',
        writes: true,
        permissionMode: 'write',
        model: normalizedModel ?? 'gpt-5.4',
        effort: p.effort ?? 'high',
      },
    }
  })

  try {
    await dev.connect()

    // 1. POST /api/v1/sessions with unsupported model -> HTTP 422 E_MODEL_UNSUPPORTED (never 503 E_AGENT_UNAVAILABLE)
    const badModelOpen = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: pair.deviceId, agentId: 'codex-acp', cwd: '/tmp/proj', writes: true, model: 'bad-model', effort: 'high' },
    })
    assert.equal(badModelOpen.status, 422, JSON.stringify(badModelOpen.body))
    assert.equal(badModelOpen.body.error.code, 'E_MODEL_UNSUPPORTED')
    assert.equal(badModelOpen.body.error.details?.model, 'bad-model')

    // 2. POST /api/v1/sessions with unsupported effort -> HTTP 422 E_EFFORT_UNSUPPORTED (never 503 E_AGENT_UNAVAILABLE)
    const badEffortOpen = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: pair.deviceId, agentId: 'codex-acp', cwd: '/tmp/proj', writes: true, model: 'gpt-5.4', effort: 'ultra' },
    })
    assert.equal(badEffortOpen.status, 422, JSON.stringify(badEffortOpen.body))
    assert.equal(badEffortOpen.body.error.code, 'E_EFFORT_UNSUPPORTED')
    assert.equal(badEffortOpen.body.error.details?.effort, 'ultra')
    assert.ok(leaseReleased >= 2, 'failed opens must release acquired write leases')

    // 3. Valid open succeeds, then PATCH /api/v1/sessions/:id with bad model/effort returns HTTP 422 exact codes
    const okOpen = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: pair.deviceId, agentId: 'codex-acp', cwd: '/tmp/proj', writes: true, model: 'gpt-5.4', effort: 'xhigh' },
    })
    assert.equal(okOpen.status, 201, JSON.stringify(okOpen.body))
    const sid = okOpen.body.session.id as string

    const badCfgModel = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(sid)}`, { body: { model: 'bad-model' } })
    assert.equal(badCfgModel.status, 422, JSON.stringify(badCfgModel.body))
    assert.equal(badCfgModel.body.error.code, 'E_MODEL_UNSUPPORTED')

    const badCfgEffort = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(sid)}`, { body: { effort: 'ultra' } })
    assert.equal(badCfgEffort.status, 422, JSON.stringify(badCfgEffort.body))
    assert.equal(badCfgEffort.body.error.code, 'E_EFFORT_UNSUPPORTED')

    // 3b. Hub preserves device-normalized canonical model ID (e.g. `gpt-5.4[high]` -> `gpt-5.4`) across open & PATCH
    const normOpen = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: pair.deviceId, agentId: 'codex-acp', cwd: '/tmp/proj', writes: true, model: 'gpt-5.4[high]', effort: 'xhigh' },
    })
    assert.equal(normOpen.status, 201, JSON.stringify(normOpen.body))
    assert.equal(normOpen.body.session.model, 'gpt-5.4')
    const normPatch = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(sid)}`, {
      body: { model: 'gpt-5.4[high]', effort: 'xhigh' },
    })
    assert.equal(normPatch.status, 200, JSON.stringify(normPatch.body))
    assert.equal(normPatch.body.session.model, 'gpt-5.4')
    assert.equal((await env.store.getMeta(sid))?.model, 'gpt-5.4')

    // 4. Chief tool error mapper preserves E_MODEL_UNSUPPORTED / E_EFFORT_UNSUPPORTED as non-retryable with hints
    const toolErrModel = toToolError(new ProtocolError('E_MODEL_UNSUPPORTED', 'rejected', { model: 'bad-model' }))
    assert.equal(toolErrModel.code, 'E_MODEL_UNSUPPORTED')
    assert.equal(toolErrModel.retryable, false)
    assert.ok(toolErrModel.hint && toolErrModel.hint.includes('model'))

    const toolErrEffort = toToolError(new ProtocolError('E_EFFORT_UNSUPPORTED', 'rejected', { effort: 'ultra' }))
    assert.equal(toolErrEffort.code, 'E_EFFORT_UNSUPPORTED')
    assert.equal(toolErrEffort.retryable, false)
    assert.ok(toolErrEffort.hint && toolErrEffort.hint.includes('effort'))
  } finally {
    dev.close()
    await env.close()
  }
})
