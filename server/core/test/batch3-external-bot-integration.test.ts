/**
 * Batch 3 End-to-End, Capability Parity, Anomaly & Security Verification Suite:
 * External Bot Integration (Routine Webhook Wakeup + Unified Remote MCP Callback).
 *
 * Uses a real controllable local HTTP server emulating an External Bot (e.g. Grok Bot):
 * asleep until woken via Routine Webhook POST, then calling back over real HTTP to
 * AnywhereAI's Remote MCP endpoint using ONLY its independent revocable Bearer token.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, TestDevice, nodeHello, waitFor, type Env } from './helpers.ts'

const decl = (id: string, kind: string, name?: string, extra: Record<string, unknown> = {}) => ({
  ...(nodeHello().agents[0] as Record<string, unknown>),
  id,
  kind,
  ...(name ? { name } : {}),
  ...extra,
})

const serverBotDecl = (id: string, name: string, role?: string) => ({
  ...decl(id, 'server-bot', name, {
    ...(role ? { role } : {}),
    engine: { runtime: 'dsh', model: 'claude-opus-4' },
    capabilities: {
      fork: 'none',
      ask: ['digest'],
      steer: true,
      queue: { supported: true, durable: false, unifiedWakes: true },
      withdraw: true,
      discover: false,
      mcpServers: true,
    },
  }),
})

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function startWebhookServer(
  handler: (req: IncomingMessage, bodyText: string, res: ServerResponse) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = createServer((req, res) => {
    void readBody(req).then((text) => handler(req, text, res)).catch(() => {
      if (!res.headersSent) res.statusCode = 500
      res.end()
    })
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
  const port = (srv.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}/routine/wake`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

async function setupRelayAndHost(env: Env) {
  const pair = await env.pairDevice('server-and-relay-host')
  const device = new TestDevice(env, pair.token, 'server-and-relay-host')
  device.meta = { capabilities: ['chief', 'dsh-host', 'server-bot-host'] }
  device.agents = [
    decl('chief', 'super', 'Anywhere', {
      engine: { runtime: 'dsh', model: 'claude-opus-4' },
      capabilities: {
        fork: 'none',
        ask: ['digest'],
        steer: true,
        queue: { supported: true, durable: false, unifiedWakes: true },
        withdraw: true,
        discover: false,
        mcpServers: true,
      },
    }),
    decl('worker-cli', 'cli', 'Worker CLI', {
      engine: { runtime: 'claude', model: 'claude-sonnet-4' },
      capabilities: {
        fork: 'none',
        ask: ['digest'],
        steer: true,
        queue: { supported: true, durable: false },
        withdraw: true,
        discover: false,
        mcpServers: true,
      },
    }),
  ]
  let seq = 0
  const sessions = new Map<string, Record<string, unknown>>()
  const sends: any[] = []
  const stops: any[] = []

  device.handlers.set('node.bot.create', (p: any) => {
    seq += 1
    const id = `bot_host_${seq}`
    const a = serverBotDecl(id, p.name, p.role)
    device.agents = [...(device.agents ?? []), a]
    return { agent: a }
  })
  device.handlers.set('node.bot.delete', (p: any) => {
    device.agents = (device.agents ?? []).filter((a: any) => a.id !== p.agentId)
    return { deleted: true }
  })
  device.handlers.set('node.session.archive', () => ({ archived: true }))
  device.handlers.set('node.session.open', (p: any) => {
    const meta = {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      state: 'idle',
      startedBy: p.startedBy ?? 'you',
      writes: p.writes ?? true,
      ...(p.cwd ? { cwd: p.cwd } : {}),
    }
    sessions.set(p.sessionId, meta)
    return { session: meta }
  })
  device.handlers.set('node.session.list', (p: any) => ({
    sessions: [...sessions.values()].filter((s) => s['agentId'] === p.agentId),
  }))
  device.handlers.set('node.session.send', (p: any) => {
    sends.push(p)
    // Simulate real asynchronous worker completion AFTER `agent_send` finishes recording its dispatch receipt!
    const sessMeta = sessions.get(p.sessionId)
    if (sessMeta && sessMeta['agentId'] === 'worker-cli' && p.text && !String(p.text).includes('KEEP_RUNNING')) {
      const tm = setTimeout(() => {
        const t = Date.now()
        void env.store.append(pair.deviceId, p.sessionId, [
          { sessionId: p.sessionId, agentPath: [], kind: 'user_message', input: p.text, inputId: p.inputId, evidence: 'acknowledged', receivedAt: t },
          { sessionId: p.sessionId, agentPath: [], kind: 'turn_started', turn: 1, receivedAt: t + 1 },
          { sessionId: p.sessionId, agentPath: [], kind: 'text_delta', text: 'Diagnostics complete: all services healthy.', receivedAt: t + 2 },
          { sessionId: p.sessionId, agentPath: [], kind: 'turn_ended', inputId: p.inputId, outcome: { kind: 'completed' }, receivedAt: t + 3 },
        ]).catch(() => undefined)
      }, 40)
      tm.unref?.()
    }
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false, mode: 'queue' }
  })
  device.handlers.set('node.session.stop', (p: any) => {
    stops.push(p)
    return { stopped: true, droppedInputs: 0 }
  })
  device.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: `lease_${p.sessionId}`, deviceId: pair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  await device.connect()
  // Grant act tier so Chief / Project Manager can dispatch & stop worker agents through Hub relay!
  await env.http('PUT', `/api/v1/devices/${pair.deviceId}/chief-tier`, { body: { tier: 'act' } })
  return { device, deviceId: pair.deviceId, sessions, sends, stops }
}

async function mcpCall(
  env: Env,
  path: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders?: Record<string, string>,
) {
  return env.http('POST', path, {
    token,
    ...(extraHeaders ? { headers: extraHeaders } : {}),
    body: { jsonrpc: '2.0', id: 1, method, params },
  })
}

function parseMcpToolPayload(resBody: any): any {
  const sc = resBody?.result?.structuredContent
  if (sc !== undefined) return sc
  const text = resBody?.result?.content?.[0]?.text
  return typeof text === 'string' ? JSON.parse(text) : resBody
}

test('External Bot 1: Registration, role binding (custom/chief/project), role locks (monitor/reporter), Policy #1 mode lock, and independent revocable credentials', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-ext-b1-'))
  const env = await makeEnv(
    { AA_DATA_DIR: join(root, 'data') },
    { allowLoopbackExternalWebhooks: true, externalSweepIntervalMs: 60_000 },
  )
  const hook = await startWebhookServer((_req, _body, res) => {
    res.writeHead(202, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ accepted: true }))
  })
  const host = await setupRelayAndHost(env)

  try {
    // 1. Create a standalone self-built External Bot (Grok Bot preset) with Routine Webhook + encrypted webhook auth + independent token
    const createExt = await env.http('POST', '/api/v1/bots/registry', {
      body: {
        id: 'ext_grok_alpha',
        kind: 'external',
        name: 'Grok Alpha',
        role: '外部研究执行者',
        externalConnector: {
          provider: 'grok_bot',
          triggerUrl: hook.url,
          triggerAuth: { scheme: 'bearer', secret: 'whsec_grok_alpha_secret_12345' },
        },
      },
    })
    assert.equal(createExt.status, 201, JSON.stringify(createExt.body))
    assert.equal(createExt.body.bot.kind, 'external')
    assert.equal(createExt.body.bot.executorKind, 'external-mcp')
    assert.equal(createExt.body.bot.capabilityStatus, 'full')
    assert.ok(typeof createExt.body.token === 'string' && createExt.body.token.startsWith('aat_'))
    const tokAlpha = createExt.body.token as string

    // Plaintext webhook secret MUST NEVER be returned on GET
    const connGet = await env.http('GET', '/api/v1/bots/ext_grok_alpha/external/connector')
    assert.equal(connGet.status, 200)
    assert.equal(connGet.body.roleAllowed, true)
    assert.equal(connGet.body.connector.triggerAuth.configured, true)
    assert.equal(connGet.body.connector.triggerAuth.scheme, 'bearer')
    assert.ok(!JSON.stringify(connGet.body).includes('whsec_grok_alpha_secret_12345'))
    assert.ok(!JSON.stringify(connGet.body).includes(tokAlpha))

    // 2. Create a second independent External Bot B to prove credential isolation
    const createExtB = await env.http('POST', '/api/v1/bots/registry', {
      body: {
        id: 'ext_grok_beta',
        kind: 'external',
        name: 'Grok Beta',
        externalConnector: {
          provider: 'routine_webhook',
          triggerUrl: hook.url,
        },
      },
    })
    assert.equal(createExtB.status, 201)
    const tokBeta = createExtB.body.token as string
    assert.notEqual(tokAlpha, tokBeta)

    // 3. Bind External Bot executor onto a Custom Bot, Chief (总管), and Project Manager (项目管家)
    const customCreate = await env.http('POST', '/api/v1/bots', { body: { name: 'CustomOps', role: '运营助理' } })
    assert.equal(customCreate.status, 201)
    const customBotId = customCreate.body.agent.id as string
    const customBind = await env.http('PUT', `/api/v1/bots/${customBotId}/external/connector`, {
      body: { provider: 'grok_bot', triggerUrl: hook.url, activateExecutor: true },
    })
    assert.equal(customBind.status, 200, JSON.stringify(customBind.body))
    assert.equal(customBind.body.switchResult.bot.executorKind, 'external-mcp')
    assert.equal(customBind.body.switchResult.capabilityParity.status, 'full')

    // Bind Chief (总管) to External Bot executor!
    const chiefBind = await env.http('PUT', '/api/v1/bots/chief/external/connector', {
      body: { provider: 'grok_bot', triggerUrl: hook.url, activateExecutor: true },
    })
    assert.equal(chiefBind.status, 200, JSON.stringify(chiefBind.body))
    assert.equal(chiefBind.body.switchResult.bot.kind, 'chief')
    assert.equal(chiefBind.body.switchResult.bot.executorKind, 'external-mcp')
    assert.equal(chiefBind.body.switchResult.capabilityParity.status, 'full')
    const tokChiefExt = chiefBind.body.callbackToken as string

    // Bind Project Manager (项目管家) to External Bot executor!
    const projRes = await env.http('POST', '/api/v1/projects', {
      body: {
        name: 'External Managed Repo',
        deviceId: host.deviceId,
        rootPath: '/tmp/ext-managed-repo',
        enableBot: true,
        docMode: 'none',
      },
    })
    assert.equal(projRes.status, 201, JSON.stringify(projRes.body))
    const projectBotId = projRes.body.project.botAgentId as string
    assert.ok(projectBotId)
    const projBind = await env.http('PUT', `/api/v1/bots/${projectBotId}/external/connector`, {
      body: { provider: 'grok_bot', triggerUrl: hook.url, activateExecutor: true },
    })
    assert.equal(projBind.status, 200, JSON.stringify(projBind.body))
    assert.equal(projBind.body.switchResult.bot.kind, 'project')
    assert.equal(projBind.body.switchResult.bot.executorKind, 'external-mcp')
    assert.equal(projBind.body.switchResult.capabilityParity.status, 'full')

    // 4. Policy #2 HARD ROLE LOCK: Monitor & Reporter MUST be rejected with E_EXTERNAL_ROLE_LOCKED
    await env.core.botRegistry.upsertBot({ id: 'ag_monitor', kind: 'monitor', name: '信息源Bot' })
    await env.core.botRegistry.upsertBot({ id: 'ag_reporter', kind: 'reporter', name: '简报Bot' })

    const monCfg = await env.http('PUT', '/api/v1/bots/ag_monitor/external/connector', {
      body: { provider: 'grok_bot', triggerUrl: hook.url },
    })
    assert.equal(monCfg.status, 422)
    assert.equal(monCfg.body.error.code, 'E_EXTERNAL_ROLE_LOCKED')

    const repSwitch = await env.http('POST', '/api/v1/bots/ag_reporter/switch-mode', {
      body: { executionMode: 'server', executorKind: 'external-mcp', targetDeviceId: null },
    })
    assert.equal(repSwitch.status, 422)
    assert.equal(repSwitch.body.error.code, 'E_EXTERNAL_ROLE_LOCKED')

    const monExecs = await env.http('GET', '/api/v1/bots/ag_monitor/executors')
    assert.equal(monExecs.status, 200)
    const monExtCand = monExecs.body.candidates.find((c: any) => c.executorKind === 'external-mcp')
    assert.ok(monExtCand)
    assert.equal(monExtCand.enabledInPhase, false)
    assert.equal(monExtCand.selectable, false)
    assert.equal(monExtCand.capabilityParity.status, 'rejected')
    assert.ok(monExtCand.capabilityParity.rejectedReasons.some((r: string) => r.includes('external_role_locked')))

    // 5. Policy #1 HARD MODE LOCK: External Bot cannot run as local platform host
    const localExtSwitch = await env.http('POST', '/api/v1/bots/ext_grok_alpha/switch-mode', {
      body: { executionMode: 'local', executorKind: 'external-mcp', targetDeviceId: null },
    })
    assert.equal(localExtSwitch.status, 422)
    assert.equal(localExtSwitch.body.error.code, 'E_CAPABILITY_UNSUPPORTED')

    // 6. Policy #4 Independent credential revocation: revoking Alpha ONLY kills Alpha, NEVER affects Beta or Chief!
    const initBefore = await mcpCall(env, '/api/v1/bots/ext_grok_alpha/external/mcp', tokAlpha, 'initialize', { protocolVersion: '2025-11-25' })
    assert.equal(initBefore.status, 200)

    const revokeAlpha = await env.http('POST', '/api/v1/bots/ext_grok_alpha/external/token/revoke')
    assert.equal(revokeAlpha.status, 200)
    assert.equal(revokeAlpha.body.revoked, true)
    assert.equal(revokeAlpha.body.connector.mcpToken.active, false)
    assert.equal(revokeAlpha.body.connector.lastWakeState, 'revoked')

    // Alpha's old token is immediately rejected with 401 E_TOKEN_REVOKED across ALL endpoints
    const initAfterRevoke = await mcpCall(env, '/api/v1/bots/ext_grok_alpha/external/mcp', tokAlpha, 'initialize')
    assert.equal(initAfterRevoke.status, 401)
    assert.equal(initAfterRevoke.body.error.code, 'E_TOKEN_REVOKED')
    const hubAfterRevoke = await mcpCall(env, '/api/v1/mcp', tokAlpha, 'tools/list')
    assert.equal(hubAfterRevoke.status, 401)
    assert.equal(hubAfterRevoke.body.error.code, 'E_TOKEN_REVOKED')
    // Alpha's capabilityStatus flipped to rejected & wake refuses revoked connector
    const alphaBot = await env.http('GET', '/api/v1/bots/ext_grok_alpha')
    assert.equal(alphaBot.body.bot.capabilityStatus, 'rejected')
    const wakeRevoked = await env.http('POST', '/api/v1/bots/ext_grok_alpha/external/wake', { body: { prompt: 'hello' } })
    assert.equal(wakeRevoked.status, 401)
    assert.equal(wakeRevoked.body.error.code, 'E_TOKEN_REVOKED')

    // Beta AND Chief external tokens remain 100% healthy!
    const betaOk = await mcpCall(env, '/api/v1/bots/ext_grok_beta/external/mcp', tokBeta, 'ping')
    assert.equal(betaOk.status, 200)
    const chiefOk = await mcpCall(env, '/api/v1/bots/chief/external/mcp', tokChiefExt, 'ping')
    assert.equal(chiefOk.status, 200)

    // Rotating Alpha's token restores access cleanly while old token remains revoked
    const rotAlpha = await env.http('POST', '/api/v1/bots/ext_grok_alpha/external/token/rotate')
    assert.equal(rotAlpha.status, 200)
    const tokAlpha2 = rotAlpha.body.callbackToken as string
    assert.notEqual(tokAlpha2, tokAlpha)
    assert.equal((await mcpCall(env, '/api/v1/bots/ext_grok_alpha/external/mcp', tokAlpha, 'ping')).status, 401)
    assert.equal((await mcpCall(env, '/api/v1/bots/ext_grok_alpha/external/mcp', tokAlpha2, 'ping')).status, 200)
    assert.equal((await env.http('GET', '/api/v1/bots/ext_grok_alpha')).body.bot.capabilityStatus, 'full')
  } finally {
    await hook.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('External Bot 2: Full cold-wakeup closed loop (chat deliver + durable wake -> Routine Webhook -> Remote MCP callback -> claim -> real tool execution -> acceptance card -> complete)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-ext-b2-'))
  const env = await makeEnv(
    { AA_DATA_DIR: join(root, 'data') },
    { allowLoopbackExternalWebhooks: true, externalSweepIntervalMs: 250 },
  )
  const host = await setupRelayAndHost(env)

  // Open an active worker session on the device so the External Bot can genuinely inspect & dispatch to it!
  const workerOpen = await env.http('POST', '/api/v1/sessions', {
    body: { deviceId: host.deviceId, agentId: 'worker-cli', title: 'Backend Diagnostics Session', permissionMode: 'full' },
  })
  assert.equal(workerOpen.status, 201)
  const workerSessionId = workerOpen.body.session.id as string

  const receivedWebhooks: Array<{ headers: Record<string, string | string[] | undefined>; body: any }> = []
  let callbackToken = ''
  let mcpBehavior: 'full_delivery_with_card' | 'silent_no_reply' = 'full_delivery_with_card'
  let emittedCardId = ''
  let lastClaimedReceiptId = ''

  // Controllable External Bot server (emulates Grok Bot): receives Routine Webhook POST, returns 202 immediately,
  // then wakes up asynchronously and calls back via Remote MCP using ONLY its independent Bearer token!
  const mockExternalBot = await startWebhookServer((req, bodyText, res) => {
    const payload = JSON.parse(bodyText)
    receivedWebhooks.push({ headers: req.headers, body: payload })
    assert.equal(req.headers['authorization'], 'Bearer whsec_e2e_secret_9876')
    // Security invariant: Routine Webhook payload MUST NEVER leak the Bot's callback Bearer token!
    assert.ok(!bodyText.includes(callbackToken), 'webhook payload must not contain callback bearer token')

    res.writeHead(202, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ accepted: true, routineRunId: 'grk_run_1' }))

    // Simulate sleeping external bot waking up after 202 Accepted and calling back over Remote MCP!
    const mcpUrl = payload.mcpEndpoint as string
    const jobId = payload.jobId as string
    const path = new URL(mcpUrl).pathname

    void (async () => {
      // 1. MCP Initialize + tools/list
      const initRes = await mcpCall(env, path, callbackToken, 'initialize', { protocolVersion: '2025-11-25' })
      assert.equal(initRes.status, 200)
      const listRes = await mcpCall(env, path, callbackToken, 'tools/list')
      assert.equal(listRes.status, 200)
      const listedNames = (listRes.body.result.tools as Array<{ name: string }>).map((t) => t.name)

      // 2. Claim task (triggers server-side unified pre-turn injection + receiptId)
      const claimRes = await mcpCall(env, path, callbackToken, 'tools/call', {
        name: 'external_task_claim',
        arguments: { job_id: jobId, verified_tools: listedNames },
      })
      assert.equal(claimRes.status, 200)
      const claim = parseMcpToolPayload(claimRes.body)
      assert.equal(claim.ok, true, JSON.stringify(claim))
      const claimToken = claim.claimToken as string
      const receiptId = claim.receiptId as string
      lastClaimedReceiptId = receiptId
      const appliedSections = (claim.contextDeltas as Array<{ kind: string }>).map((d) => d.kind)

      if (mcpBehavior === 'silent_no_reply') {
        const compRes = await mcpCall(env, path, callbackToken, 'tools/call', {
          name: 'external_task_complete',
          arguments: {
            job_id: jobId,
            claim_token: claimToken,
            reply: '[NO_REPLY]',
            receipt_id: receiptId,
            applied_bundle_hash: claim.bundleHash,
            applied_contract_hash: claim.contractHash,
            applied_sections: appliedSections,
            mounted_tools: claim.toolSurface.allowedTools,
            mounted_memory_tools: claim.toolSurface.expectedMemoryTools,
          },
        })
        assert.equal(parseMcpToolPayload(compRes.body).ok, true)
        return
      }

      // 3. Heartbeat while working
      const hbRes = await mcpCall(env, path, callbackToken, 'tools/call', {
        name: 'external_task_heartbeat',
        arguments: { job_id: jobId, claim_token: claimToken, progress: 'inspecting sessions & executing task' },
      })
      assert.equal(parseMcpToolPayload(hbRes.body).ok, true)

      // 4. Inspect sessions (看会话)
      const slRes = await mcpCall(env, path, callbackToken, 'tools/call', {
        name: 'session_list',
        arguments: { limit: 10 },
      })
      const sl = parseMcpToolPayload(slRes.body)
      assert.equal(sl.ok, true)

      // 5. Memory read + write (记忆读写)
      const mrRes = await mcpCall(env, path, callbackToken, 'tools/call', { name: 'memory_read', arguments: {} })
      assert.equal(parseMcpToolPayload(mrRes.body).ok, true)
      const mwRes = await mcpCall(env, path, callbackToken, 'tools/call', {
        name: 'memory_write',
        arguments: { mode: 'append', entry: '完成外部冷唤醒联调任务并记录巡检结果' },
      })
      assert.equal(parseMcpToolPayload(mwRes.body).ok, true, JSON.stringify(mwRes.body))

      // 6. Dispatch real work to worker session (派活), wait for real turn completion, and read back output (session_read)!
      const sendRes = await mcpCall(env, path, callbackToken, 'tools/call', {
        name: 'agent_send',
        arguments: {
          session: workerSessionId,
          message: 'Run health diagnostics check requested by External Bot',
          request_id: `ext_dispatch_${jobId}`,
        },
      })
      assert.equal(parseMcpToolPayload(sendRes.body).ok, true, JSON.stringify(sendRes.body))
      await waitFor(async () => {
        const sr = await mcpCall(env, path, callbackToken, 'tools/call', {
          name: 'session_read',
          arguments: { session: workerSessionId, tail: 3 },
        })
        const p = parseMcpToolPayload(sr.body)
        return p.ok === true && JSON.stringify(p).includes('Diagnostics complete')
      }, 4_000)
      await waitFor(async () => {
        const openDispatches = (await env.db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM agent_dispatch_receipts WHERE session_id = $1 AND completion IS NULL AND suppressed_at IS NULL`,
          [workerSessionId],
        )).rows[0]
        return Number(openDispatches?.n ?? 0) === 0
      }, 4_000)

      // 7. Emit a real acceptance card (发验收卡) AFTER worker completion!
      const cardRes = await mcpCall(env, path, callbackToken, 'tools/call', {
        name: 'review_request',
        arguments: {
          title: '外部 Bot 冷唤醒执行交付验收',
          result: '已通过 Routine Webhook 冷唤醒并经远程 MCP 完成会话排查、记忆写入与任务派发。',
          criteria: ['完成会话检查与记忆记录', '已向执行节点派发诊断任务'],
          session: workerSessionId,
        },
      })
      const cardPayload = parseMcpToolPayload(cardRes.body)
      assert.equal(cardPayload.ok, true, JSON.stringify(cardPayload))
      emittedCardId = cardPayload.acceptance_id ?? cardPayload.card_id ?? cardPayload.card?.id ?? cardPayload.id ?? cardPayload.acceptanceId
      assert.ok(typeof emittedCardId === 'string' && emittedCardId.startsWith('acc_'), JSON.stringify(cardPayload))

      // 8. Complete task + submit verifiable injection receipt ack!
      const compRes = await mcpCall(env, path, callbackToken, 'tools/call', {
        name: 'external_task_complete',
        arguments: {
          job_id: jobId,
          claim_token: claimToken,
          reply: `任务已完成，已发验收卡 ${emittedCardId} 并同步更新记忆。`,
          receipt_id: receiptId,
          applied_bundle_hash: claim.bundleHash,
          applied_contract_hash: claim.contractHash,
          applied_sections: appliedSections,
          mounted_tools: claim.toolSurface.allowedTools,
          mounted_memory_tools: claim.toolSurface.expectedMemoryTools,
          acceptance_card_id: emittedCardId,
        },
      })
      const comp = parseMcpToolPayload(compRes.body)
      assert.equal(comp.ok, true, JSON.stringify(comp))
      assert.equal(comp.driftReport.driftDetected, false)
    })()
  })

  try {
    // Register Grok Bot external executor
    const regRes = await env.http('POST', '/api/v1/bots/registry', {
      body: {
        id: 'ext_grok_e2e',
        kind: 'external',
        name: 'Grok E2E Bot',
        role: '冷唤醒联调执行者',
        externalConnector: {
          provider: 'grok_bot',
          triggerUrl: mockExternalBot.url,
          triggerAuth: { scheme: 'bearer', secret: 'whsec_e2e_secret_9876' },
          mcpCallbackUrl: env.base,
          wakeTimeoutMs: 5_000,
          callbackTimeoutMs: 15_000,
          executionTimeoutMs: 30_000,
        },
      },
    })
    assert.equal(regRes.status, 201, JSON.stringify(regRes.body))
    callbackToken = regRes.body.token as string
    const botSessionId = regRes.body.sessionId as string

    // Path A: User sends chat message -> POST /sessions/:id/messages -> Hub.deliver -> Routine Webhook -> Remote MCP Callback -> Acceptance Card -> Complete!
    const deliverRes = await env.http('POST', `/api/v1/sessions/${botSessionId}/messages`, {
      body: { text: '请冷唤醒巡检后端会话、记录记忆、派发诊断并提交验收卡。', when: 'after_turn' },
    })
    assert.equal(deliverRes.status, 202, JSON.stringify(deliverRes.body))
    assert.equal(deliverRes.body.delivery, 'landed')
    const jobId = deliverRes.body.externalJobId as string
    assert.ok(jobId && jobId.startsWith('extjob_'))

    await waitFor(async () => {
      const jobsRes = await env.http('GET', '/api/v1/bots/ext_grok_e2e/external/jobs')
      const j = jobsRes.body.jobs.find((x: any) => x.id === jobId)
      return j?.status === 'completed'
    }, 8_000)

    // Verify full closed-loop artifacts!
    assert.equal(receivedWebhooks.length, 1)
    assert.equal(receivedWebhooks[0]!.body.jobId, jobId)
    assert.ok(emittedCardId.startsWith('acc_'))
    assert.equal(host.sends.some((s) => s.sessionId === workerSessionId), true)

    const jobDetail = (await env.http('GET', '/api/v1/bots/ext_grok_e2e/external/jobs')).body.jobs.find((x: any) => x.id === jobId)
    assert.equal(jobDetail.status, 'completed')
    assert.equal(jobDetail.acceptanceCardId, emittedCardId)
    assert.equal(jobDetail.injectionReceiptId, lastClaimedReceiptId)

    // Verify acceptance card exists in Inbox!
    const accRes = await env.http('GET', `/api/v1/acceptances/${emittedCardId}`)
    assert.equal(accRes.status, 200, JSON.stringify(accRes.body))
    const foundCard = accRes.body.acceptance ?? accRes.body
    assert.equal(foundCard.id, emittedCardId)
    assert.equal(foundCard.title, '外部 Bot 冷唤醒执行交付验收')

    // Verify durable session timeline has user_message + turn_started + assistant text_delta + turn_ended!
    const snap = await env.http('GET', `/api/v1/sessions/${botSessionId}/snapshot`)
    assert.equal(snap.status, 200)
    const kinds = (snap.body.events as Array<{ kind: string }>).map((e) => e.kind)
    assert.ok(kinds.includes('user_message'))
    assert.ok(kinds.includes('turn_started'))
    assert.ok(kinds.includes('text_delta'))
    assert.ok(kinds.includes('turn_ended'))

    // Verify Bot long-term memory persisted in Core Vault DB!
    const memDoc = await env.http('GET', '/api/v1/docs/bots/ext_grok_e2e/memory')
    assert.equal(memDoc.status, 200)
    assert.ok(String(memDoc.body.doc?.body ?? memDoc.body.body).includes('完成外部冷唤醒联调任务并记录巡检结果'))

    // Verify injection receipt verified clean (zero drift)!
    const receiptsRes = await env.http('GET', '/api/v1/bots/ext_grok_e2e/injection/receipts')
    const rec = receiptsRes.body.receipts.find((r: any) => r.receiptId === lastClaimedReceiptId)
    assert.ok(rec)
    assert.equal(rec.driftDetected, false)
    assert.equal(rec.liveVerified, true)

    // Path B: Durable platform wake routed through WakeDispatcher -> Routine Webhook -> [NO_REPLY] silent completion!
    mcpBehavior = 'silent_no_reply'
    const wakeId = await env.core.chief.wakes.enqueue({
      kind: 'bot_notice',
      targetAgentId: 'ext_grok_e2e',
      priority: 80,
      text: '内部回声通知：请静默确认。',
      dedupeKey: 'ext_silent_wake_1',
    })
    assert.ok(typeof wakeId === 'number' && wakeId > 0)
    env.core.chief.wakeDispatcher.kick()

    await waitFor(async () => {
      const row = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE id = $1`, [wakeId])).rows[0]
      return row?.status === 'acked'
    }, 8_000)

    // Ensure [NO_REPLY] did NOT append an assistant bubble containing "[NO_REPLY]"
    const snapAfterSilent = await env.http('GET', `/api/v1/sessions/${botSessionId}/snapshot`)
    const textDeltas = (snapAfterSilent.body.events as Array<{ kind: string; text?: string }>).filter((e) => e.kind === 'text_delta')
    assert.equal(textDeltas.length, 1, 'silent [NO_REPLY] turn must not append a chat message bubble')
  } finally {
    await mockExternalBot.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('External Bot 3: Capability parity verification across Chief, Project Manager, and Custom External roles + hard refusal of missing capabilities', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-ext-b3-'))
  const env = await makeEnv(
    { AA_DATA_DIR: join(root, 'data') },
    { allowLoopbackExternalWebhooks: true, externalSweepIntervalMs: 60_000 },
  )
  const hook = await startWebhookServer((_req, _body, res) => {
    res.writeHead(202)
    res.end('{}')
  })
  const host = await setupRelayAndHost(env)

  try {
    // Prepare a real project & running session on the host device so Chief & Project Manager can test real dispatch + stop!
    const projRes = await env.http('POST', '/api/v1/projects', {
      body: {
        name: 'Parity Repo',
        deviceId: host.deviceId,
        rootPath: '/tmp/parity-repo',
        enableBot: true,
        docMode: 'none',
      },
    })
    assert.equal(projRes.status, 201)
    const projId = projRes.body.project.id as string
    const projectBotId = projRes.body.project.botAgentId as string

    const workerSess = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: host.deviceId, agentId: 'worker-cli', cwd: '/tmp/parity-repo', title: 'Parity Worker', permissionMode: 'full' },
    })
    assert.equal(workerSess.status, 201)
    const workerSessionId = workerSess.body.session.id as string

    // 1. Chief bound to External Bot: verify ALL 5 capability pillars including agent_stop & inbox_request & shared memory!
    const chiefBind = await env.http('PUT', '/api/v1/bots/chief/external/connector', {
      body: { provider: 'grok_bot', triggerUrl: hook.url, activateExecutor: true },
    })
    assert.equal(chiefBind.status, 200)
    const tokChief = chiefBind.body.callbackToken as string
    const chiefToolsRes = await mcpCall(env, '/api/v1/bots/chief/external/mcp', tokChief, 'tools/list')
    const chiefToolNames = new Set((chiefToolsRes.body.result.tools as Array<{ name: string }>).map((t) => t.name))
    for (const must of ['session_list', 'session_read', 'memory_read', 'memory_write', 'agent_send', 'agent_stop', 'review_request', 'inbox_request', 'external_task_claim']) {
      assert.ok(chiefToolNames.has(must), `Chief External Bot must expose ${must}`)
    }
    // Live test Chief agent_send (outside managed project) + agent_stop (real stop over Hub relay!) + inbox_request + shared memory_write via Remote MCP!
    const chiefDispatch = parseMcpToolPayload((await mcpCall(env, '/api/v1/bots/chief/external/mcp', tokChief, 'tools/call', {
      name: 'agent_send',
      arguments: {
        device: host.deviceId,
        agent: 'worker-cli',
        cwd: '/tmp/chief-general-work',
        message: 'KEEP_RUNNING background task so external Chief can verify agent_stop',
        request_id: 'ext_chief_stop_setup_1',
      },
    })).body)
    assert.equal(chiefDispatch.ok, true, JSON.stringify(chiefDispatch))
    const chiefDispatchedSid = (chiefDispatch.session_id ?? chiefDispatch.session) as string
    assert.ok(chiefDispatchedSid, JSON.stringify(chiefDispatch))
    await env.store.append(host.deviceId, chiefDispatchedSid, [{
      sessionId: chiefDispatchedSid,
      agentPath: [],
      kind: 'turn_started',
      turn: 1,
      receivedAt: Date.now(),
    }])
    const stopRes = await mcpCall(env, '/api/v1/bots/chief/external/mcp', tokChief, 'tools/call', {
      name: 'agent_stop',
      arguments: { session: chiefDispatchedSid, reason: 'external chief stop verification' },
    })
    assert.equal(parseMcpToolPayload(stopRes.body).ok, true, JSON.stringify(stopRes.body))
    assert.ok(host.stops.some((s) => s.sessionId === chiefDispatchedSid))

    const askCardRes = await mcpCall(env, '/api/v1/bots/chief/external/mcp', tokChief, 'tools/call', {
      name: 'inbox_request',
      arguments: { title: '外部总管发卡提问核验', action_needed: '是否允许推进发布？', options: ['允许', '暂缓'] },
    })
    assert.equal(parseMcpToolPayload(askCardRes.body).ok, true, JSON.stringify(askCardRes.body))

    const sharedMemRes = await mcpCall(env, '/api/v1/bots/chief/external/mcp', tokChief, 'tools/call', {
      name: 'memory_write',
      arguments: { mode: 'append', target: 'shared', entry: '外部总管写入共享记忆验证通过' },
    })
    assert.equal(parseMcpToolPayload(sharedMemRes.body).ok, true, JSON.stringify(sharedMemRes.body))

    // 2. Project Manager bound to External Bot: verify scoped dispatch + stop + memory + cards, AND cross-scope refusal!
    const projBind = await env.http('PUT', `/api/v1/bots/${projectBotId}/external/connector`, {
      body: { provider: 'grok_bot', triggerUrl: hook.url, activateExecutor: true },
    })
    assert.equal(projBind.status, 200)
    const tokProj = projBind.body.callbackToken as string
    const projToolsRes = await mcpCall(env, `/api/v1/bots/${projectBotId}/external/mcp`, tokProj, 'tools/list')
    const projToolNames = new Set((projToolsRes.body.result.tools as Array<{ name: string }>).map((t) => t.name))
    for (const must of ['project_board', 'session_list', 'session_read', 'memory_read', 'memory_write', 'agent_send', 'agent_stop', 'review_request', 'inbox_request']) {
      assert.ok(projToolNames.has(must), `Project External Bot must expose ${must}; got: ${JSON.stringify([...projToolNames])}`)
    }
    assert.equal(projToolNames.has('chief_board'), false, 'Project External Bot must NOT see chief_board')
    // Live test Project Manager scoped agent_send (new bot-owned session) + agent_stop inside its own managed project!
    const projDispatch = parseMcpToolPayload((await mcpCall(env, `/api/v1/bots/${projectBotId}/external/mcp`, tokProj, 'tools/call', {
      name: 'agent_send',
      arguments: {
        session: 'new',
        agent: 'worker-cli',
        cwd: '/tmp/parity-repo',
        message: 'KEEP_RUNNING project worker task for stop check',
        request_id: 'ext_proj_stop_setup_1',
      },
    })).body)
    assert.equal(projDispatch.ok, true, JSON.stringify(projDispatch))
    const projDispatchedSid = (projDispatch.session_id ?? projDispatch.session) as string
    assert.ok(projDispatchedSid, JSON.stringify(projDispatch))
    await env.store.append(host.deviceId, projDispatchedSid, [{
      sessionId: projDispatchedSid,
      agentPath: [],
      kind: 'turn_started',
      turn: 1,
      receivedAt: Date.now(),
    }])
    const projStop = await mcpCall(env, `/api/v1/bots/${projectBotId}/external/mcp`, tokProj, 'tools/call', {
      name: 'agent_stop',
      arguments: { session: projDispatchedSid, reason: 'project external stop check' },
    })
    assert.equal(parseMcpToolPayload(projStop.body).ok, true, JSON.stringify(projStop.body))
    assert.ok(host.stops.some((s) => s.sessionId === projDispatchedSid))
    // Cross-project stop attempt on Chief's out-of-project session must be refused with E_FORBIDDEN!
    const projCrossStop = await mcpCall(env, `/api/v1/bots/${projectBotId}/external/mcp`, tokProj, 'tools/call', {
      name: 'agent_stop',
      arguments: { session: chiefDispatchedSid, reason: 'cross-project stop attempt' },
    })
    assert.equal(parseMcpToolPayload(projCrossStop.body).ok, false)
    assert.equal(parseMcpToolPayload(projCrossStop.body).code, 'E_FORBIDDEN')
    assert.ok(workerSessionId.length > 0)
    const projEscalateChief = await mcpCall(env, `/api/v1/bots/${projectBotId}/external/mcp`, tokProj, 'tools/call', {
      name: 'chief_board',
      arguments: {},
    })
    assert.equal(parseMcpToolPayload(projEscalateChief.body).ok, false)
    assert.equal(parseMcpToolPayload(projEscalateChief.body).code, 'E_FORBIDDEN')

    // 3. Hard refusal when mandatory capabilities are missing (NO silent downgrade!)
    const unconfiguredBot = await env.http('POST', '/api/v1/bots', { body: { name: 'NoHookBot', role: '测试' } })
    const noHookId = unconfiguredBot.body.agent.id as string
    // Switching to external-mcp without configuring Routine Webhook -> 422 E_CAPABILITY_UNSUPPORTED
    const noHookSwitch = await env.http('POST', `/api/v1/bots/${noHookId}/switch-mode`, {
      body: { executionMode: 'server', executorKind: 'external-mcp', targetDeviceId: null },
    })
    assert.equal(noHookSwitch.status, 422)
    assert.equal(noHookSwitch.body.error.code, 'E_CAPABILITY_UNSUPPORTED')
    assert.ok(noHookSwitch.body.error.details.capabilityParity.rejectedReasons.some((r: string) => r.includes('wake_delivery')))

    // Missing verified tool (e.g. Chief external bot missing agent_stop or review_request) -> 422 E_CAPABILITY_UNSUPPORTED
    const missingStop = await env.http('POST', '/api/v1/bots/chief/switch-mode', {
      body: {
        executionMode: 'server',
        executorKind: 'external-mcp',
        targetDeviceId: null,
        declaredCapabilities: {
          wakeTransport: 'routine_webhook',
          webhookConfigured: true,
          authReady: true,
          verifiedTools: ['session_list', 'session_read', 'agent_send', 'proposal_create', 'review_request', 'inbox_request'],
        },
      },
    })
    assert.equal(missingStop.status, 422)
    assert.equal(missingStop.body.error.code, 'E_CAPABILITY_UNSUPPORTED')
    assert.ok(missingStop.body.error.details.capabilityParity.rejectedReasons.some((r: string) => r.includes('task_dispatch')))

    // Missing callback reachability -> 422 E_CAPABILITY_UNSUPPORTED
    const unreachable = await env.http('POST', '/api/v1/bots/chief/switch-mode', {
      body: {
        executionMode: 'server',
        executorKind: 'external-mcp',
        targetDeviceId: null,
        declaredCapabilities: {
          wakeTransport: 'routine_webhook',
          webhookConfigured: true,
          callbackReachable: false,
          authReady: true,
        },
      },
    })
    assert.equal(unreachable.status, 422)
    assert.equal(unreachable.body.error.code, 'E_CAPABILITY_UNSUPPORTED')

    // Pull-only wake_poll -> 409 E_CAPABILITY_DEGRADED (explicit degradation, never silent full)
    const wakePollDegraded = await env.http('POST', `/api/v1/bots/${noHookId}/switch-mode`, {
      body: {
        executionMode: 'server',
        executorKind: 'external-mcp',
        targetDeviceId: null,
        declaredCapabilities: { wakeTransport: 'wake_poll' },
      },
    })
    assert.equal(wakePollDegraded.status, 409)
    assert.equal(wakePollDegraded.body.error.code, 'E_CAPABILITY_DEGRADED')
    assert.ok(projId.length > 0)
  } finally {
    await hook.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('External Bot 4: All 4 anomaly modes (wake_timeout, rate_limited 429, callback_timeout / 403 wake_failed, execution_interrupted) have readable states & strict retry boundaries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-ext-b4-'))
  let fakeNow = Date.now()
  const env = await makeEnv(
    { AA_DATA_DIR: join(root, 'data') },
    {
      chiefNow: () => fakeNow,
      allowLoopbackExternalWebhooks: true,
      externalSweepIntervalMs: 60_000,
    },
  )

  type WebhookMode = 'timeout' | 'rate_limit_then_ok' | 'accept_no_callback' | 'forbidden_403' | 'accept_ok'
  let mode: WebhookMode = 'timeout'
  let hits = 0
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>()

  const hook = await startWebhookServer((_req, _body, res) => {
    hits++
    if (mode === 'timeout') {
      // Hold socket open past wakeTimeoutMs (1000ms) so timeout triggers cleanly
      const tm = setTimeout(() => {
        pendingTimers.delete(tm)
        if (!res.writableEnded) {
          res.writeHead(200)
          res.end('{}')
        }
      }, 3_000)
      tm.unref?.()
      pendingTimers.add(tm)
      return
    }
    if (mode === 'rate_limit_then_ok') {
      if (hits === 1) {
        res.writeHead(429, { 'retry-after': '2', 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'too many requests' }))
        return
      }
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ accepted: true }))
      return
    }
    if (mode === 'forbidden_403') {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'invalid routine secret' }))
      return
    }
    res.writeHead(202, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ accepted: true }))
  })

  try {
    const reg = await env.http('POST', '/api/v1/bots/registry', {
      body: {
        id: 'ext_anomaly',
        kind: 'external',
        name: 'Anomaly Test Bot',
        externalConnector: {
          provider: 'routine_webhook',
          triggerUrl: hook.url,
          mcpCallbackUrl: env.base,
          wakeTimeoutMs: 1_000,
          callbackTimeoutMs: 2_000,
          executionTimeoutMs: 3_000,
          maxRetries: 1, // max_attempts = 2 (strict bounded retry!)
          baseBackoffMs: 500,
        },
      },
    })
    assert.equal(reg.status, 201, JSON.stringify(reg.body))
    const token = reg.body.token as string
    const botSessionId = reg.body.sessionId as string

    // ── 4a. Wakeup Timeout (bounded retries: 2 attempts max, zero infinite loop!) ──
    mode = 'timeout'
    hits = 0
    const w1 = await env.http('POST', '/api/v1/bots/ext_anomaly/external/wake', { body: { prompt: 'timeout test' } })
    assert.equal(w1.status, 200)
    assert.equal(w1.body.job.status, 'wake_timeout')
    assert.equal(w1.body.job.attempts, 1)
    assert.equal(w1.body.job.maxAttempts, 2)
    assert.equal(w1.body.job.finishedAt, null)
    assert.ok(w1.body.job.nextRetryAt > fakeNow)
    assert.ok(String(w1.body.job.lastError).includes('超时'))

    // Advance past backoff and tick -> Attempt 2 hits retry ceiling -> TERMINAL!
    fakeNow = Number(w1.body.job.nextRetryAt) + 10
    await env.core.externalBots.tickOnce()
    const j1Final = (await env.http('GET', '/api/v1/bots/ext_anomaly/external/jobs')).body.jobs.find((j: any) => j.id === w1.body.job.id)
    assert.equal(j1Final.status, 'wake_timeout')
    assert.equal(j1Final.attempts, 2)
    assert.equal(j1Final.nextRetryAt, null)
    assert.ok(j1Final.finishedAt !== null)

    // Further ticks MUST NOT loop or fire attempt 3!
    fakeNow += 60_000
    await env.core.externalBots.tickOnce()
    assert.equal(hits, 2, 'must stop strictly at maxAttempts=2 with zero infinite loop')

    // ── 4b. Rate Limited (HTTP 429 + Retry-After cooldown respected!) ──
    mode = 'rate_limit_then_ok'
    hits = 0
    const w2 = await env.http('POST', '/api/v1/bots/ext_anomaly/external/wake', { body: { prompt: '429 test' } })
    assert.equal(w2.status, 200)
    assert.equal(w2.body.job.status, 'rate_limited')
    assert.equal(w2.body.job.lastHttpStatus, 429)
    assert.equal(w2.body.job.attempts, 1)
    assert.ok(w2.body.connector.rateLimitCooldownUntil >= fakeNow + 2_000)

    // Tick BEFORE Retry-After cooldown expires -> MUST NOT hit webhook!
    fakeNow += 500
    await env.core.externalBots.tickOnce()
    assert.equal(hits, 1, 'must respect Retry-After cooldown without hammering endpoint')

    // Advance PAST Retry-After cooldown -> Attempt 2 fires and transitions to accepted_awaiting_callback!
    fakeNow += 2_000
    await env.core.externalBots.tickOnce()
    assert.equal(hits, 2)
    const j2After = (await env.http('GET', '/api/v1/bots/ext_anomaly/external/jobs')).body.jobs.find((j: any) => j.id === w2.body.job.id)
    assert.equal(j2After.status, 'accepted_awaiting_callback')
    // Cancel j2 cleanly before next scenario
    await env.http('POST', `/api/v1/bots/ext_anomaly/external/jobs/${j2After.id}/cancel`, { body: {} })

    // ── 4c. Callback Failure: HTTP 202 accepted but Bot NEVER calls back -> callback_timeout (bounded retries) ──
    mode = 'accept_no_callback'
    hits = 0
    const w3 = await env.http('POST', '/api/v1/bots/ext_anomaly/external/wake', { body: { prompt: 'no callback test' } })
    assert.equal(w3.status, 200)
    // HTTP 202 MUST NOT mark completed!
    assert.equal(w3.body.job.status, 'accepted_awaiting_callback')
    assert.equal(w3.body.job.finishedAt, null)
    assert.ok(w3.body.job.callbackDeadlineAt > fakeNow)

    // Advance past callbackTimeoutMs (2_000 ms) -> callback_timeout (attempt 1/2, scheduled retry)
    fakeNow = Number(w3.body.job.callbackDeadlineAt) + 50
    await env.core.externalBots.tickOnce()
    const j3Mid = (await env.http('GET', '/api/v1/bots/ext_anomaly/external/jobs')).body.jobs.find((j: any) => j.id === w3.body.job.id)
    assert.equal(j3Mid.status, 'callback_timeout')
    assert.equal(j3Mid.finishedAt, null)
    assert.ok(j3Mid.nextRetryAt > fakeNow)

    // Retry attempt 2 fires -> 202 accepted again -> expire callback deadline -> TERMINAL callback_timeout!
    fakeNow = Number(j3Mid.nextRetryAt) + 50
    await env.core.externalBots.tickOnce()
    assert.equal(hits, 2)
    const j3RetryAccepted = (await env.http('GET', '/api/v1/bots/ext_anomaly/external/jobs')).body.jobs.find((j: any) => j.id === w3.body.job.id)
    assert.equal(j3RetryAccepted.status, 'accepted_awaiting_callback')
    fakeNow = Number(j3RetryAccepted.callbackDeadlineAt) + 50
    await env.core.externalBots.tickOnce()
    const j3Final = (await env.http('GET', '/api/v1/bots/ext_anomaly/external/jobs')).body.jobs.find((j: any) => j.id === w3.body.job.id)
    assert.equal(j3Final.status, 'callback_timeout')
    assert.equal(j3Final.attempts, 2)
    assert.equal(j3Final.nextRetryAt, null)
    assert.ok(j3Final.finishedAt !== null)

    // Non-retryable HTTP 403 -> immediately terminal wake_failed on attempt 1!
    mode = 'forbidden_403'
    hits = 0
    const w403 = await env.http('POST', '/api/v1/bots/ext_anomaly/external/wake', { body: { prompt: '403 test' } })
    assert.equal(w403.body.job.status, 'wake_failed')
    assert.equal(w403.body.job.lastHttpStatus, 403)
    assert.equal(w403.body.job.attempts, 1)
    assert.equal(w403.body.job.nextRetryAt, null)
    assert.ok(w403.body.job.finishedAt !== null)

    // ── 4d. Execution Interruption (bot claims then freezes past executionTimeoutMs + stale callback rejected + manual retry works!) ──
    mode = 'accept_ok'
    hits = 0
    const w4 = await env.http('POST', '/api/v1/bots/ext_anomaly/external/wake', { body: { prompt: 'freeze test' } })
    assert.equal(w4.body.job.status, 'accepted_awaiting_callback')
    const claimRes = await mcpCall(env, '/api/v1/bots/ext_anomaly/external/mcp', token, 'tools/call', {
      name: 'external_task_claim',
      arguments: { job_id: w4.body.job.id },
    })
    const claimed = parseMcpToolPayload(claimRes.body)
    assert.equal(claimed.ok, true)
    const oldClaimToken = claimed.claimToken as string

    // Freeze past executionTimeoutMs (3_000ms) -> terminal execution_interrupted (NO blind auto-retry!)
    fakeNow = Number(claimed.executionDeadlineAt) + 50
    await env.core.externalBots.tickOnce()
    const j4Interrupted = (await env.http('GET', '/api/v1/bots/ext_anomaly/external/jobs')).body.jobs.find((j: any) => j.id === w4.body.job.id)
    assert.equal(j4Interrupted.status, 'execution_interrupted')
    assert.equal(j4Interrupted.nextRetryAt, null)
    assert.ok(j4Interrupted.finishedAt !== null)

    // Stale late callback from frozen external bot MUST BE REJECTED!
    const staleComplete = await mcpCall(env, '/api/v1/bots/ext_anomaly/external/mcp', token, 'tools/call', {
      name: 'external_task_complete',
      arguments: { job_id: w4.body.job.id, claim_token: oldClaimToken, reply: 'late ghost reply' },
    })
    assert.equal(parseMcpToolPayload(staleComplete.body).ok, false)
    assert.equal(parseMcpToolPayload(staleComplete.body).code, 'E_CONFLICT')

    // Explicit manual retry resets budget cleanly and re-triggers!
    const manualRetry = await env.http('POST', `/api/v1/bots/ext_anomaly/external/jobs/${w4.body.job.id}/retry`)
    assert.equal(manualRetry.status, 200)
    assert.equal(manualRetry.body.job.status, 'accepted_awaiting_callback')
    assert.equal(manualRetry.body.job.attempts, 1)

    // Also test explicit `external_task_fail` interruption reporting!
    const claim2 = parseMcpToolPayload((await mcpCall(env, '/api/v1/bots/ext_anomaly/external/mcp', token, 'tools/call', {
      name: 'external_task_claim',
      arguments: { job_id: w4.body.job.id },
    })).body)
    const failRes = await mcpCall(env, '/api/v1/bots/ext_anomaly/external/mcp', token, 'tools/call', {
      name: 'external_task_fail',
      arguments: { job_id: w4.body.job.id, claim_token: claim2.claimToken, error: 'hit external runtime 5-min duration cap' },
    })
    assert.equal(parseMcpToolPayload(failRes.body).ok, true)
    assert.equal(parseMcpToolPayload(failRes.body).status, 'execution_interrupted')

    // Session timeline must contain explicit readable error notices (zero silent failures!)
    const eventsRes = await env.http('GET', `/api/v1/sessions/${botSessionId}/snapshot`)
    assert.equal(eventsRes.status, 200)
    const notices = (eventsRes.body.events as Array<{ kind: string; text?: string }>).filter((e) => e.kind === 'notice')
    assert.ok(notices.length >= 4, `expected readable timeline notices for anomalies, got ${notices.length}`)
  } finally {
    for (const tm of pendingTimers) clearTimeout(tm)
    await hook.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('External Bot 5: Batch 1 security gates (no spoofing, sealed/hidden redaction, write-scope locks, SSRF blocks) & Batch 2 lossless switch-back coexist cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-ext-b5-'))
  // Default production SSRF policy (allowLoopbackExternalWebhooks NOT set!) to test loopback rejection too
  const prodEnv = await makeEnv({ AA_DATA_DIR: join(root, 'data-prod') })
  try {
    const prodBot = await prodEnv.http('POST', '/api/v1/bots/registry', {
      body: { id: 'ext_ssrf_check', kind: 'external', name: 'SSRF Check' },
    })
    assert.equal(prodBot.status, 201)
    for (const badUrl of [
      'http://127.0.0.1:9999/wake',
      'http://169.254.169.254/latest/meta-data/',
      'https://10.0.0.5/internal-hook',
      'https://user:pass@hooks.example.test/wake',
      'http://hooks.example.test/insecure-http',
    ]) {
      const r = await prodEnv.http('PUT', '/api/v1/bots/ext_ssrf_check/external/connector', {
        body: { triggerUrl: badUrl },
      })
      assert.equal(r.status, 400, `expected SSRF/validation block for ${badUrl}, got ${r.status}`)
      assert.equal(r.body.error.code, 'E_VALIDATION')
    }
  } finally {
    await prodEnv.close()
  }

  // Now verify Batch 1 Gates 1/2/4 & Batch 2 lossless round-trip switch with loopback test webhook enabled
  const env = await makeEnv(
    { AA_DATA_DIR: join(root, 'data-sec') },
    { allowLoopbackExternalWebhooks: true, externalSweepIntervalMs: 60_000 },
  )
  const hook = await startWebhookServer((_req, _body, res) => {
    res.writeHead(202)
    res.end('{}')
  })
  await setupRelayAndHost(env)

  try {
    // Seed sealed & agent_access='none' documents + inbox/tasks todo + bots/org
    await env.http('POST', '/api/v1/docs/commit', {
      body: {
        description: 'seed security docs',
        writes: [
          { path: 'sealed/personal-keys', body: '---\ntype: note\ncreated: 2026-12-08\n---\n# Secret\n\nTOP_SECRET_MARKER_999\n' },
          { path: 'notes/private-diary', body: '---\ntype: note\ncreated: 2026-12-08\n---\n# Diary\n\nHIDDEN_MARKER_777\n' },
          { path: 'inbox/tasks', body: '---\ntype: note\ncreated: 2026-12-08\n---\n# 待办\n\n- [ ] 待验收任务 <!-- id: td_ext_guard_1 -->\n' },
        ],
      },
    })
    await env.db.query(`UPDATE documents SET agent_access = 'none' WHERE path = 'notes/private-diary'`)

    const botA = await env.http('POST', '/api/v1/bots', { body: { name: 'SecExtA', role: '隔离测试A' } })
    const botB = await env.http('POST', '/api/v1/bots', { body: { name: 'SecExtB', role: '隔离测试B' } })
    const idA = botA.body.agent.id as string
    const idB = botB.body.agent.id as string
    const sessionA = botA.body.session.id as string

    const bindA = await env.http('PUT', `/api/v1/bots/${idA}/external/connector`, {
      body: { provider: 'grok_bot', triggerUrl: hook.url, activateExecutor: true },
    })
    const bindB = await env.http('PUT', `/api/v1/bots/${idB}/external/connector`, {
      body: { provider: 'grok_bot', triggerUrl: hook.url, activateExecutor: true },
    })
    assert.equal(bindA.status, 200)
    assert.equal(bindB.status, 200)
    const tokA = bindA.body.callbackToken as string
    const tokB = bindB.body.callbackToken as string

    // Gate 1: Bot A CANNOT call Bot B's external MCP endpoint or spoof x-anywhere-bot-id header!
    const crossBot = await mcpCall(env, `/api/v1/bots/${idB}/external/mcp`, tokA, 'ping')
    assert.equal(crossBot.status, 403)
    const spoofHeader = await mcpCall(env, `/api/v1/bots/${idA}/external/mcp`, tokA, 'ping', {}, { 'x-anywhere-bot-id': 'chief' })
    assert.equal(spoofHeader.status, 403)

    // Gate 1: Bot A CANNOT claim Bot B's job!
    const wakeB = await env.http('POST', `/api/v1/bots/${idB}/external/wake`, { body: { prompt: 'secret job for B' } })
    const stealClaim = await mcpCall(env, `/api/v1/bots/${idA}/external/mcp`, tokA, 'tools/call', {
      name: 'external_task_claim',
      arguments: { job_id: wakeB.body.job.id },
    })
    assert.equal(parseMcpToolPayload(stealClaim.body).ok, false)
    assert.equal(parseMcpToolPayload(stealClaim.body).code, 'E_NOT_FOUND')

    // Gate 2: Bot A CANNOT list, search, or read sealed/ or agent_access='none' documents!
    const listDocs = parseMcpToolPayload((await mcpCall(env, `/api/v1/bots/${idA}/external/mcp`, tokA, 'tools/call', {
      name: 'doc_list',
      arguments: { limit: 100 },
    })).body)
    assert.ok(!JSON.stringify(listDocs).includes('TOP_SECRET_MARKER_999'))
    assert.ok(!JSON.stringify(listDocs).includes('HIDDEN_MARKER_777'))
    assert.ok(!JSON.stringify(listDocs).includes('sealed/personal-keys'))
    assert.ok(!JSON.stringify(listDocs).includes('notes/private-diary'))

    const readSealed = parseMcpToolPayload((await mcpCall(env, `/api/v1/bots/${idA}/external/mcp`, tokA, 'tools/call', {
      name: 'doc_read',
      arguments: { path: 'sealed/personal-keys' },
    })).body)
    assert.equal(readSealed.ok, false)
    assert.equal(readSealed.code, 'E_DOC_NOT_FOUND')

    const readHidden = parseMcpToolPayload((await mcpCall(env, `/api/v1/bots/${idA}/external/mcp`, tokA, 'tools/call', {
      name: 'doc_read',
      arguments: { path: 'notes/private-diary' },
    })).body)
    assert.equal(readHidden.ok, false)
    assert.equal(readHidden.code, 'E_DOC_NOT_FOUND')

    // Gate 2b: Bot A CANNOT write bots/org or Bot B's memory!
    const writeOrg = parseMcpToolPayload((await mcpCall(env, `/api/v1/bots/${idA}/external/mcp`, tokA, 'tools/call', {
      name: 'doc_write',
      arguments: { writes: [{ path: 'bots/org', body: '---\ntype: note\ncreated: 2026-12-08\n---\n# Hijack\n' }] },
    })).body)
    assert.equal(writeOrg.ok, false)
    assert.ok(writeOrg.code === 'E_CORE_LOCKED' || writeOrg.code === 'E_AGENT_ACCESS', `expected lock on bots/org, got ${writeOrg.code}`)

    const writeOtherMem = parseMcpToolPayload((await mcpCall(env, `/api/v1/bots/${idA}/external/mcp`, tokA, 'tools/call', {
      name: 'doc_write',
      arguments: { writes: [{ path: `bots/${idB}/memory`, body: '---\ntype: note\ncreated: 2026-12-08\n---\n# Poison\n' }] },
    })).body)
    assert.equal(writeOtherMem.ok, false)
    assert.equal(writeOtherMem.code, 'E_AGENT_ACCESS')

    // Batch 2 Lossless Switch-Back (`external-mcp` -> `fallback-default` -> `dsh-builtin`):
    // Preserves exact session ID, timeline seq, memory, AND immediately revokes old external token!
    const fallbackRes = await env.http('POST', `/api/v1/bots/${idA}/fallback-default`, {
      body: { reason: 'return_to_server_default' },
    })
    assert.equal(fallbackRes.status, 200, JSON.stringify(fallbackRes.body))
    assert.equal(fallbackRes.body.sessionId, sessionA)
    assert.equal(fallbackRes.body.bot.executorKind, 'dsh-builtin')
    assert.equal(fallbackRes.body.bot.executionMode, 'server')

    // Previous external token for Bot A MUST now be revoked (401 E_TOKEN_REVOKED), while Bot B stays active!
    assert.equal((await mcpCall(env, `/api/v1/bots/${idA}/external/mcp`, tokA, 'ping')).status, 401)
    assert.equal((await mcpCall(env, `/api/v1/bots/${idB}/external/mcp`, tokB, 'ping')).status, 200)
  } finally {
    await hook.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})
