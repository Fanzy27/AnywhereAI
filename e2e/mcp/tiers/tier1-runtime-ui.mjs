import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(pred, label, timeoutMs = 20_000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = await pred()
    if (v) return v
    await sleep(stepMs)
  }
  throw new Error(`Timeout waiting for ${label} after ${timeoutMs}ms`)
}

function allowLoopbackConfig(extra = {}) {
  return {
    AA_MCP_ALLOW_LOOPBACK: 'true',
    ...extra,
  }
}

async function openAgentSession(env, agentId = 'chief', extra = {}) {
  const res = await env.http.post('/api/v1/sessions', {
    deviceId: env.device.id,
    agentId,
    mode: 'new',
    writes: false,
    ...extra,
  })
  assert.equal(res.status, 201, `Failed to open session for ${agentId}: ${res.text}`)
  return res.json.session
}

async function sendTurnAndWait(env, sessionId, text, timeoutMs = 30_000) {
  const beforeSnap = await env.http.get(`/api/v1/sessions/${sessionId}/snapshot`, { query: { limit: 500 } })
  assert.equal(beforeSnap.status, 200, `Snapshot before turn failed: ${beforeSnap.text}`)
  const beforeEvents = beforeSnap.json.events ?? []
  const beforeSeq = Math.max(0, Number(beforeSnap.json.asOfSeq ?? 0), ...beforeEvents.map((e) => Number(e.seq ?? 0)))

  const turnInputId = randomUUID()
  const sendRes = await env.http.post(`/api/v1/sessions/${sessionId}/messages`, {
    text,
    when: 'now',
    inputId: turnInputId,
    clientMessageId: turnInputId,
  })
  assert.equal(sendRes.status, 202, `Send turn failed: ${sendRes.text}`)

  const snap = await waitFor(
    async () => {
      const r = await env.http.get(`/api/v1/sessions/${sessionId}/snapshot`, { query: { limit: 500 } })
      if (r.status !== 200) return false
      const events = r.json.events ?? []
      const userMsg = events.find(
        (e) =>
          Number(e.seq ?? 0) > beforeSeq &&
          e.kind === 'user_message' &&
          (e.inputId === turnInputId || e.input === text),
      )
      if (!userMsg) return false
      const userSeq = Number(userMsg.seq ?? 0)
      const turnDone = events.some((e) => Number(e.seq ?? 0) > userSeq && e.kind === 'turn_ended')
      return turnDone ? r.json : false
    },
    `turn_ended after user_message on session ${sessionId}`,
    timeoutMs,
    100,
  )
  return snap
}

function findLlmRequestForTurn(mockLlm, promptText, startIndex = 0) {
  const reqs = mockLlm.getRequests().slice(startIndex)
  const matched = [...reqs].reverse().find((r) =>
    (r.messages ?? []).some((m) => m?.role === 'user' && extractMsgText(m).includes(promptText)),
  )
  return matched ?? reqs.at(-1)
}

function snapshotAssistantText(snap) {
  return (snap.events ?? [])
    .filter((e) => e.kind === 'text_delta' || e.kind === 'assistant_message' || e.kind === 'message')
    .map((e) => e.text ?? e.content ?? '')
    .join('')
}

function collectToolMessagesFromLlm(mockLlm) {
  const out = []
  for (const req of mockLlm.getRequests()) {
    for (const m of req.messages ?? []) {
      if (m?.role === 'tool') out.push(m)
    }
  }
  return out
}

function extractMsgText(msg) {
  if (!msg) return ''
  if (typeof msg.content === 'string') return msg.content
  if (Array.isArray(msg.content)) {
    return msg.content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join(' ')
  }
  return ''
}

async function createAndBindServer(env, serverPayload, agentId = 'chief', bindingPayload = { enabled: true }) {
  const createRes = await env.http.post('/api/v1/mcp-servers', serverPayload)
  assert.equal(createRes.status, 201, `Create MCP server ${serverPayload.slug} failed: ${createRes.text}`)
  const server = createRes.json.server
  const bindRes = await env.http.put(`/api/v1/mcp-servers/${server.id}/bindings/${agentId}`, bindingPayload)
  assert.equal(bindRes.status, 200, `Bind MCP server ${server.slug} to ${agentId} failed: ${bindRes.text}`)
  return { server, binding: bindRes.json.binding }
}

// ── Playwright UI Helpers (F24 / F25) ───────────────────────────────────────────────────────────────

async function navigateToMcpSettings(page) {
  const nav = page.locator('nav.settings-nav')
  await nav.waitFor({ state: 'visible', timeout: 10_000 })
  const mcpBtn = nav.getByRole('button', { name: /MCP/i }).first()
  await mcpBtn.waitFor({ state: 'visible', timeout: 10_000 })
  await mcpBtn.click()
  await page.getByRole('heading', { name: /MCP/i }).first().waitFor({ state: 'visible', timeout: 10_000 })
}

async function fillLabeledInput(scope, labelRe, value) {
  const byLabel = scope.getByLabel(labelRe).first()
  if ((await byLabel.count()) > 0) {
    await byLabel.fill(value)
    return byLabel
  }
  const byPlaceholder = scope.getByPlaceholder(labelRe).first()
  if ((await byPlaceholder.count()) > 0) {
    await byPlaceholder.fill(value)
    return byPlaceholder
  }
  throw new Error(`Could not find input matching ${labelRe}`)
}

async function selectLabeledOption(scope, labelRe, value, fallbackLabelRe) {
  const sel = scope.getByLabel(labelRe).first()
  if ((await sel.count()) > 0) {
    const tag = await sel.evaluate((el) => el.tagName.toLowerCase())
    if (tag === 'select') {
      await sel.selectOption(value)
      return
    }
  }
  const radioOrTab = scope.getByRole('radio', { name: fallbackLabelRe ?? labelRe }).first()
  if ((await radioOrTab.count()) > 0) {
    await radioOrTab.click()
    return
  }
  const btn = scope.getByRole('button', { name: fallbackLabelRe ?? labelRe }).first()
  if ((await btn.count()) > 0) {
    await btn.click()
    return
  }
  throw new Error(`Could not select option "${value}" matching ${labelRe}`)
}

async function findServerRow(page, nameOrSlug) {
  const row = page.locator('.mcp-server-row, .settings-agent-manage').filter({ hasText: nameOrSlug }).first()
  await row.waitFor({ state: 'visible', timeout: 10_000 })
  return row
}

async function openServerDetail(page, nameOrSlug) {
  const row = await findServerRow(page, nameOrSlug)
  const manageBtn = row.getByRole('button', { name: /管理|Manage/i }).first()
  await manageBtn.waitFor({ state: 'visible', timeout: 10_000 })
  await manageBtn.click()
  await page.getByRole('button', { name: /返回 MCP|Back to MCP/i }).first().waitFor({ state: 'visible', timeout: 10_000 })
}

function assertCleanPageErrors(pageWrap, label) {
  assert.equal(pageWrap.pageErrors.length, 0, `${label} pageErrors: ${pageWrap.pageErrors.join(' | ')}`)
  const fatalConsole = pageWrap.consoleErrors.filter((m) => !/favicon\.ico/i.test(m))
  assert.equal(fatalConsole.length, 0, `${label} consoleErrors: ${fatalConsole.join(' | ')}`)
}

export function registerTests(suite) {
  // ── Feature 21: Host Runtime Unified MCP Bridge (Tier 1: 6 tests) ─────────────────────────────────

  suite.add({
    id: 'T1-F21-01',
    tier: 1,
    features: [21],
    title: 'Stdio transport paginated tool discovery and end-to-end tool call via Chief DSH & Mock LLM',
    async run(ctx) {
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      const cmd = ctx.mocks.mockStdioMcpCommand({
        pageSize: 3,
        instructions: 'Stdio test instructions',
      })
      await createAndBindServer(env, {
        slug: 'stdio1',
        name: 'Stdio One',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        authType: 'none',
      })

      const session = await openAgentSession(env, 'chief')
      const prompt1 = 'call_tool:mcp__stdio1__echo:{"message":"stdio-hello"}'
      const reqIdx1 = env.mockLlm.getRequests().length
      const snap1 = await sendTurnAndWait(env, session.id, prompt1)

      const turnReq1 = findLlmRequestForTurn(env.mockLlm, prompt1, reqIdx1)
      assert.ok(turnReq1, 'Expected Mock LLM request for stdio1 turn')
      const toolNames = turnReq1.toolNames
      for (const expected of ['mcp__stdio1__echo', 'mcp__stdio1__add', 'mcp__stdio1__search', 'mcp__stdio1__fail_tool']) {
        assert.ok(toolNames.includes(expected), `Expected paginated stdio tool ${expected} in ${JSON.stringify(toolNames)}`)
      }
      assert.ok(
        snapshotAssistantText(snap1).includes('stdio-hello'),
        `Expected assistant text to include stdio-hello, got: ${snapshotAssistantText(snap1)}`,
      )

      const snap2 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__stdio1__add:{"a":7,"b":8}')
      assert.ok(
        snapshotAssistantText(snap2).includes('15'),
        `Expected assistant text to include 15, got: ${snapshotAssistantText(snap2)}`,
      )
    },
  })

  suite.add({
    id: 'T1-F21-02',
    tier: 1,
    features: [21],
    title: 'Legacy SSE (2024-11-05) transport discovery, static auth header forwarding, and tool execution via DSH',
    async run(ctx) {
      const apiKey = ctx.secrets.track('sse_key_t1_9911')
      const sse = await ctx.mocks.startMockSseMcp({
        pageSize: 3,
        requireAuth: { header: 'X-API-Key', value: apiKey },
      })
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => sse.close())

      await createAndBindServer(env, {
        slug: 'sse1',
        name: 'SSE One',
        transport: 'sse',
        url: sse.url,
        authType: 'api_key',
        authConfig: { apiKeyHeader: 'X-API-Key' },
        credentials: { apiKey: { value: apiKey } },
      })

      const session = await openAgentSession(env, 'chief')
      const prompt = 'call_tool:mcp__sse1__search:{"query":"legacy-sse"}'
      const reqIdx = env.mockLlm.getRequests().length
      const snap = await sendTurnAndWait(env, session.id, prompt)

      const turnReq = findLlmRequestForTurn(env.mockLlm, prompt, reqIdx)
      assert.ok(turnReq, 'Expected Mock LLM request for sse1 turn')
      assert.ok(turnReq.toolNames.includes('mcp__sse1__search'), 'Expected mcp__sse1__search in LLM tools')
      assert.ok(turnReq.toolNames.includes('mcp__sse1__echo'), 'Expected mcp__sse1__echo in LLM tools')
      assert.ok(
        snapshotAssistantText(snap).includes('SSE result for: legacy-sse'),
        `Expected SSE result in reply, got: ${snapshotAssistantText(snap)}`,
      )
      assert.ok(
        sse.getCapturedRequests().some((r) => r.headers['x-api-key'] === apiKey),
        'Expected X-API-Key header forwarded to SSE mock server',
      )
    },
  })

  suite.add({
    id: 'T1-F21-03',
    tier: 1,
    features: [21],
    title: 'Streamable HTTP (2025-03-26..2025-11-25) stateful session discovery and tool call via DSH',
    async run(ctx) {
      const bearer = ctx.secrets.track('stream_tok_t1_8822')
      const streamable = await ctx.mocks.startMockStreamableMcp({
        pageSize: 3,
        stateful: true,
        requireAuth: { bearerToken: bearer },
      })
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => streamable.close())

      await createAndBindServer(env, {
        slug: 'strm1',
        name: 'Streamable One',
        transport: 'streamable-http',
        url: streamable.url,
        authType: 'bearer',
        credentials: { bearerToken: { value: bearer } },
      })

      const session = await openAgentSession(env, 'chief')
      const prompt = 'call_tool:mcp__strm1__add:{"a":19,"b":23}'
      const reqIdx = env.mockLlm.getRequests().length
      const snap = await sendTurnAndWait(env, session.id, prompt)

      const turnReq = findLlmRequestForTurn(env.mockLlm, prompt, reqIdx)
      assert.ok(turnReq, 'Expected Mock LLM request for strm1 turn')
      for (const expected of ['mcp__strm1__echo', 'mcp__strm1__add', 'mcp__strm1__search']) {
        assert.ok(turnReq.toolNames.includes(expected), `Expected paginated streamable tool ${expected}`)
      }
      assert.ok(
        snapshotAssistantText(snap).includes('42'),
        `Expected 42 in reply, got: ${snapshotAssistantText(snap)}`,
      )
      assert.ok(
        streamable.getCapturedRequests().some((r) => r.headers.authorization === `Bearer ${bearer}`),
        'Expected Bearer token forwarded to Streamable HTTP mock server',
      )
    },
  })

  suite.add({
    id: 'T1-F21-04',
    tier: 1,
    features: [21],
    title: 'MCP isError: true tool result preserved as visible tool error across transports',
    async run(ctx) {
      const streamable = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => streamable.close())

      const cmd = ctx.mocks.mockStdioMcpCommand()
      await createAndBindServer(env, {
        slug: 'errsrv',
        name: 'Err Stdio',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        authType: 'none',
      })
      await createAndBindServer(env, {
        slug: 'errhttp',
        name: 'Err HTTP',
        transport: 'streamable-http',
        url: streamable.url,
        authType: 'none',
      })

      const session = await openAgentSession(env, 'chief')
      const snap1 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__errsrv__fail_tool:{"reason":"boom-stdio"}')
      const snap2 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__errhttp__fail_tool:{"reason":"boom-http"}')

      const toolMsgs = collectToolMessagesFromLlm(env.mockLlm).map(extractMsgText)
      assert.ok(
        toolMsgs.some((t) => t.includes('boom-stdio')) || snapshotAssistantText(snap1).includes('boom-stdio'),
        'Expected boom-stdio error text surfaced to LLM/session',
      )
      assert.ok(
        toolMsgs.some((t) => t.includes('boom-http')) || snapshotAssistantText(snap2).includes('boom-http'),
        'Expected boom-http error text surfaced to LLM/session',
      )

      const toolEnded = [...(snap1.events ?? []), ...(snap2.events ?? [])].filter((e) => e.kind === 'tool_call_ended')
      if (toolEnded.length > 0) {
        assert.ok(
          toolEnded.some((e) => e.result === 'failed' || e.isError === true || Boolean(e.error) || e.ok === false),
          `Expected tool_call_ended to reflect error state: ${JSON.stringify(toolEnded)}`,
        )
      }

      const snap3 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__errsrv__echo:{"message":"still-healthy"}')
      assert.ok(snapshotAssistantText(snap3).includes('still-healthy'), 'Session should stay usable after isError')
    },
  })

  suite.add({
    id: 'T1-F21-05',
    tier: 1,
    features: [21],
    title: 'Live notifications/tools/list_changed performs atomic tool-set swap in active session',
    async run(ctx) {
      const streamable = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => streamable.close())

      const cmd = ctx.mocks.mockStdioMcpCommand()
      await createAndBindServer(env, {
        slug: 'dynhttp',
        name: 'Dyn HTTP',
        transport: 'streamable-http',
        url: streamable.url,
        authType: 'none',
      })
      await createAndBindServer(env, {
        slug: 'dynstdio',
        name: 'Dyn Stdio',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        authType: 'none',
      })

      const session = await openAgentSession(env, 'chief')
      await sendTurnAndWait(env, session.id, 'call_tool:mcp__dynhttp__echo:{"message":"before"}')
      const beforeTools = env.mockLlm.getRequests().at(-1).toolNames
      assert.ok(!beforeTools.includes('mcp__dynhttp__dyn_live_1'), 'Dynamic HTTP tool should not exist before notification')

      await streamable.triggerToolsListChanged('dyn_live_1')
      await sendTurnAndWait(env, session.id, 'call_tool:mcp__dynstdio__trigger_list_changed:{"toolName":"dyn_stdio_live"}')
      await sleep(300)

      const snapHttp = await sendTurnAndWait(env, session.id, 'call_tool:mcp__dynhttp__dyn_live_1:{"input":"ok"}')
      const httpReqs = env.mockLlm.getRequests()
      assert.ok(
        httpReqs.some((r) => r.toolNames.includes('mcp__dynhttp__dyn_live_1') && r.toolNames.includes('mcp__dynhttp__echo')),
        'Expected dynamic HTTP tool alongside existing tools after list_changed',
      )
      assert.ok(
        snapshotAssistantText(snapHttp).includes('dynamic:dyn_live_1:ok'),
        `Expected dynamic HTTP tool output, got: ${snapshotAssistantText(snapHttp)}`,
      )

      const snapStdio = await sendTurnAndWait(env, session.id, 'call_tool:mcp__dynstdio__dyn_stdio_live:{"input":"ok"}')
      assert.ok(
        env.mockLlm.getRequests().some((r) => r.toolNames.includes('mcp__dynstdio__dyn_stdio_live')),
        'Expected dynamic Stdio tool after list_changed',
      )
      assert.ok(
        snapshotAssistantText(snapStdio).includes('dynamic:ok'),
        `Expected dynamic Stdio tool output, got: ${snapshotAssistantText(snapStdio)}`,
      )
    },
  })

  suite.add({
    id: 'T1-F21-06',
    tier: 1,
    features: [21],
    title: 'Stdio environment scrubbing drops host secrets/DSH_* while injecting explicit server env',
    async run(ctx) {
      const canarySecret = ctx.secrets.track('host_canary_secret_abc')
      const dshCanary = ctx.secrets.track('dsh_internal_canary_xyz')
      const explicitEnvSecret = ctx.secrets.track('explicit_mcp_key_777')

      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        dshEnv: {
          CANARY_SECRET: canarySecret,
          DSH_CANARY_INTERNAL: dshCanary,
        },
        config: allowLoopbackConfig(),
      })

      const cmd = ctx.mocks.mockStdioMcpCommand()
      await createAndBindServer(env, {
        slug: 'envsrv',
        name: 'Env Scrub Server',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        authType: 'none',
        credentials: {
          env: [{ key: 'EXPLICIT_API_KEY', value: explicitEnvSecret }],
        },
      })

      const session = await openAgentSession(env, 'chief')
      const snapExplicit = await sendTurnAndWait(env, session.id, 'call_tool:mcp__envsrv__env_echo:{"key":"EXPLICIT_API_KEY"}')
      assert.ok(
        snapshotAssistantText(snapExplicit).includes(explicitEnvSecret),
        'Expected explicit server env variable to be injected into stdio process',
      )

      for (const forbiddenKey of ['CANARY_SECRET', 'AA_MODEL_API_KEY', 'ANYWHERE_AGENT_TOKEN', 'DSH_HOME', 'DSH_CANARY_INTERNAL']) {
        const snap = await sendTurnAndWait(
          env,
          session.id,
          `call_tool:mcp__envsrv__env_echo:${JSON.stringify({ key: forbiddenKey })}`,
        )
        const txt = snapshotAssistantText(snap)
        assert.ok(
          txt.includes(`"${forbiddenKey}":null`) || txt.includes(`${forbiddenKey}: null`),
          `Expected scrubbed env key ${forbiddenKey} to be null in stdio child, got: ${txt}`,
        )
        assert.ok(!txt.includes(canarySecret), 'Host canary secret must never leak to stdio child')
        assert.ok(!txt.includes(dshCanary), 'DSH internal canary must never leak to stdio child')
      }
    },
  })

  // ── Feature 22: Dynamic Per-Super-Agent Mounting & Hot-Sync (Tier 1: 5 tests) ─────────────────────

  suite.add({
    id: 'T1-F22-01',
    tier: 1,
    features: [22],
    title: 'Chief (super) mounts both built-in anywhere MCP tools and bound external MCP server',
    async run(ctx) {
      const ext = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => ext.close())

      await createAndBindServer(env, {
        slug: 'ext1',
        name: 'External One',
        transport: 'streamable-http',
        url: ext.url,
        authType: 'none',
      })

      const session = await openAgentSession(env, 'chief')
      const prompt1 = 'call_tool:mcp__anywhere__agent_list:{}'
      const reqIdx1 = env.mockLlm.getRequests().length
      const snap1 = await sendTurnAndWait(env, session.id, prompt1)
      const turnReq1 = findLlmRequestForTurn(env.mockLlm, prompt1, reqIdx1)
      assert.ok(turnReq1, 'Expected Mock LLM request for Chief turn')
      const toolNames = turnReq1.toolNames
      assert.ok(toolNames.includes('mcp__anywhere__agent_list'), 'Chief must keep mcp__anywhere__agent_list')
      assert.ok(toolNames.includes('mcp__ext1__echo'), 'Chief must mount mcp__ext1__echo')
      assert.ok(snapshotAssistantText(snap1).includes('chief') || snapshotAssistantText(snap1).includes('Anywhere'))

      const snap2 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__ext1__echo:{"message":"with-anywhere"}')
      assert.ok(snapshotAssistantText(snap2).includes('with-anywhere'))
    },
  })

  suite.add({
    id: 'T1-F22-02',
    tier: 1,
    features: [22],
    title: 'User-created server-bot mounts anywhere + bound user MCP server and executes tools',
    async run(ctx) {
      const sse = await ctx.mocks.startMockSseMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => sse.close())

      const srvRes = await env.http.post('/api/v1/mcp-servers', {
        slug: 'botsse',
        name: 'Bot SSE Server',
        transport: 'sse',
        url: sse.url,
        authType: 'none',
      })
      assert.equal(srvRes.status, 201)
      const server = srvRes.json.server

      const botRes = await env.http.post('/api/v1/bots', { name: 'AnalystBot' })
      assert.equal(botRes.status, 201, `Create bot failed: ${botRes.text}`)
      const { agent, session } = botRes.json

      const bindRes = await env.http.put(`/api/v1/bots/${agent.id}/mcp-servers/${server.id}`, { enabled: true })
      assert.equal(bindRes.status, 200, `Bind to user bot failed: ${bindRes.text}`)

      const prompt1 = 'call_tool:mcp__botsse__echo:{"message":"bot-ok"}'
      const reqIdx1 = env.mockLlm.getRequests().length
      const snap1 = await sendTurnAndWait(env, session.id, prompt1)
      const turnReq1 = findLlmRequestForTurn(env.mockLlm, prompt1, reqIdx1)
      assert.ok(turnReq1, 'Expected Mock LLM request for AnalystBot turn')
      const toolNames = turnReq1.toolNames
      assert.ok(toolNames.includes('mcp__anywhere__agent_list'), 'User bot must have mcp__anywhere__agent_list')
      assert.ok(toolNames.includes('mcp__botsse__echo'), 'User bot must have mcp__botsse__echo')
      assert.ok(snapshotAssistantText(snap1).includes('bot-ok'))

      const snap2 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__anywhere__agent_list:{}')
      assert.ok(snapshotAssistantText(snap2).includes('AnalystBot') || snapshotAssistantText(snap2).includes('chief'))
    },
  })

  suite.add({
    id: 'T1-F22-03',
    tier: 1,
    features: [22],
    title: 'Per-Super-Agent binding isolation across Chief, Bot A, and Bot B',
    async run(ctx) {
      const srvA = await ctx.mocks.startMockStreamableMcp({ name: 'srvA' })
      const srvB = await ctx.mocks.startMockSseMcp({ name: 'srvB' })
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => srvA.close())
      env.registerCleanup(() => srvB.close())

      const botARes = await env.http.post('/api/v1/bots', { name: 'BotA' })
      const botBRes = await env.http.post('/api/v1/bots', { name: 'BotB' })
      assert.equal(botARes.status, 201)
      assert.equal(botBRes.status, 201)
      const botA = botARes.json
      const botB = botBRes.json

      await createAndBindServer(
        env,
        { slug: 'srva', name: 'Server A', transport: 'streamable-http', url: srvA.url, authType: 'none' },
        botA.agent.id,
      )
      await createAndBindServer(
        env,
        { slug: 'srvb', name: 'Server B', transport: 'sse', url: srvB.url, authType: 'none' },
        botB.agent.id,
      )

      const chiefSess = await openAgentSession(env, 'chief')

      const idxA = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, botA.session.id, 'call_tool:mcp__srva__echo:{"message":"fromA"}')
      const toolsA = findLlmRequestForTurn(env.mockLlm, 'fromA', idxA).toolNames
      assert.ok(toolsA.includes('mcp__srva__echo') && toolsA.includes('mcp__anywhere__agent_list'))
      assert.ok(!toolsA.some((t) => t.startsWith('mcp__srvb__')), 'BotA must not see srvB tools')

      const idxB = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, botB.session.id, 'call_tool:mcp__srvb__echo:{"message":"fromB"}')
      const toolsB = findLlmRequestForTurn(env.mockLlm, 'fromB', idxB).toolNames
      assert.ok(toolsB.includes('mcp__srvb__echo') && toolsB.includes('mcp__anywhere__agent_list'))
      assert.ok(!toolsB.some((t) => t.startsWith('mcp__srva__')), 'BotB must not see srvA tools')

      const idxC = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, chiefSess.id, 'hello chief')
      const toolsC = findLlmRequestForTurn(env.mockLlm, 'hello chief', idxC).toolNames
      assert.ok(toolsC.includes('mcp__anywhere__agent_list'))
      assert.ok(!toolsC.some((t) => t.startsWith('mcp__srva__') || t.startsWith('mcp__srvb__')), 'Chief must see neither srvA nor srvB')
    },
  })

  suite.add({
    id: 'T1-F22-04',
    tier: 1,
    features: [22],
    title: 'Binding allowedTools allowlist exposes only permitted tools on mounted agent',
    async run(ctx) {
      const srv = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => srv.close())

      await createAndBindServer(
        env,
        { slug: 'allow1', name: 'Allow Server', transport: 'streamable-http', url: srv.url, authType: 'none' },
        'chief',
        { enabled: true, allowedTools: ['echo', 'add'] },
      )

      const session = await openAgentSession(env, 'chief')
      const reqIdx = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, session.id, 'call_tool:mcp__allow1__echo:{"message":"allowed"}')
      const tools = findLlmRequestForTurn(env.mockLlm, 'allowed', reqIdx).toolNames
      assert.ok(tools.includes('mcp__allow1__echo'))
      assert.ok(tools.includes('mcp__allow1__add'))
      assert.ok(!tools.includes('mcp__allow1__search'), 'Disallowed tool search must not be exposed')
      assert.ok(!tools.includes('mcp__allow1__fail_tool'), 'Disallowed tool fail_tool must not be exposed')
      assert.ok(!tools.includes('mcp__allow1__slow_cancelable'), 'Disallowed tool slow_cancelable must not be exposed')

      srv.clearCapturedRequests()
      const snapBlocked = await sendTurnAndWait(env, session.id, 'call_tool:mcp__allow1__search:{"query":"blocked"}')
      assert.ok(
        snapshotAssistantText(snapBlocked).includes('not available in my tool list'),
        'LLM should report disallowed tool is unavailable',
      )
    },
  })

  suite.add({
    id: 'T1-F22-05',
    tier: 1,
    features: [22],
    title: 'Live node.mcp.sync hot-reload adds tools on bind and removes tools on unbind without session reopen',
    async run(ctx) {
      const srv = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => srv.close())

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: 'hotsrv',
        name: 'Hot Reload Server',
        transport: 'streamable-http',
        url: srv.url,
        authType: 'none',
      })
      assert.equal(createRes.status, 201)
      const serverId = createRes.json.server.id

      const session = await openAgentSession(env, 'chief')
      const initialEngineRef = session.engineRef

      await sendTurnAndWait(env, session.id, 'hello before bind')
      assert.ok(!env.mockLlm.getRequests().at(-1).toolNames.includes('mcp__hotsrv__echo'))

      const bindRes = await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, { enabled: true })
      assert.equal(bindRes.status, 200)

      const snap2 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__hotsrv__echo:{"message":"hot-added"}')
      assert.ok(env.mockLlm.getRequests().at(-1).toolNames.includes('mcp__hotsrv__echo'))
      assert.ok(snapshotAssistantText(snap2).includes('hot-added'))

      const unbindRes = await env.http.del(`/api/v1/mcp-servers/${serverId}/bindings/chief`)
      assert.equal(unbindRes.status, 200)

      await sendTurnAndWait(env, session.id, 'hello after unbind')
      const toolsAfter = env.mockLlm.getRequests().at(-1).toolNames
      assert.ok(!toolsAfter.includes('mcp__hotsrv__echo'), 'Tools must be removed after unbind')
      assert.ok(toolsAfter.includes('mcp__anywhere__agent_list'), 'anywhere tools must remain')

      const sessAfter = await env.http.get(`/api/v1/sessions/${session.id}`)
      assert.equal(sessAfter.status, 200)
      assert.equal(sessAfter.json.session.id, session.id)
      assert.equal(sessAfter.json.session.engineRef, initialEngineRef)
    },
  })

  // ── Feature 23: 4-Layer Runtime Isolation for 监控员 & 报告员 (Tier 1: 5 tests) ─────────────────

  suite.add({
    id: 'T1-F23-01',
    tier: 1,
    features: [23],
    title: 'Layer 1 isolation — Core API rejects bindings and omits 监控员 & 报告员 from effective sync',
    async run(ctx) {
      const env = await ctx.createE2EEnv({
        device: true,
        dsh: false,
        config: allowLoopbackConfig(),
      })
      const userBot = await env.device.addBotAgent({ name: 'UserBot', kind: 'server-bot' })

      const cmd = ctx.mocks.mockStdioMcpCommand()
      const srv1Res = await env.http.post('/api/v1/mcp-servers', {
        slug: 'iso-http',
        name: 'Isolation HTTP',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/rpc',
        authType: 'none',
      })
      assert.equal(srv1Res.status, 201)
      ctx.assertions.assertMaskedServerDto(srv1Res.json.server, ctx.secrets)
      const srv1Id = srv1Res.json.server.id

      const srv2Res = await env.http.post('/api/v1/mcp-servers', {
        slug: 'iso-stdio',
        name: 'Isolation Stdio',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        authType: 'none',
      })
      assert.equal(srv2Res.status, 201)
      ctx.assertions.assertMaskedServerDto(srv2Res.json.server, ctx.secrets)

      // Bind to eligible Super Agents (chief and UserBot)
      assert.equal((await env.http.put(`/api/v1/mcp-servers/${srv1Id}/bindings/chief`, { enabled: true })).status, 200)
      assert.equal((await env.http.put(`/api/v1/mcp-servers/${srv1Id}/bindings/${userBot.id}`, { enabled: true })).status, 200)

      // Built-in workers MUST be rejected with 403 E_FORBIDDEN across all binding routes
      const forbiddenTargets = ['ag_monitor', 'ag_reporter', '监控员', '报告员']
      for (const target of forbiddenTargets) {
        const enc = encodeURIComponent(target)
        env.http.expectError(
          await env.http.put(`/api/v1/mcp-servers/${srv1Id}/bindings/${enc}`, { enabled: true }),
          403,
          'E_FORBIDDEN',
        )
        env.http.expectError(await env.http.get(`/api/v1/mcp-servers/${srv1Id}/bindings/${enc}`), 403, 'E_FORBIDDEN')
        env.http.expectError(await env.http.del(`/api/v1/mcp-servers/${srv1Id}/bindings/${enc}`), 403, 'E_FORBIDDEN')
        env.http.expectError(await env.http.get(`/api/v1/bots/${enc}/mcp-servers`), 403, 'E_FORBIDDEN')
        env.http.expectError(await env.http.get(`/api/v1/bots/${enc}/mcp-servers/${srv1Id}`), 403, 'E_FORBIDDEN')
        env.http.expectError(
          await env.http.put(`/api/v1/bots/${enc}/mcp-servers/${srv1Id}`, { enabled: true }),
          403,
          'E_FORBIDDEN',
        )
        env.http.expectError(await env.http.del(`/api/v1/bots/${enc}/mcp-servers/${srv1Id}`), 403, 'E_FORBIDDEN')
      }

      const listBindings = await env.http.get(`/api/v1/mcp-servers/${srv1Id}/bindings`)
      assert.equal(listBindings.status, 200)
      const boundAgentIds = (listBindings.json.bindings ?? []).map((b) => b.agentId)
      assert.deepEqual(new Set(boundAgentIds), new Set(['chief', userBot.id]))

      // Verify per-Super-Agent binding routes & emitted node.mcp.sync omit built-in workers
      const chiefBindings = await env.http.get('/api/v1/bots/chief/mcp-servers')
      assert.equal(chiefBindings.status, 200)
      assert.equal((chiefBindings.json.bindings ?? []).length, 1, 'Expected 1 binding for chief')
      assert.equal(chiefBindings.json.bindings[0].serverId, srv1Id)

      const botBindings = await env.http.get(`/api/v1/bots/${encodeURIComponent(userBot.id)}/mcp-servers`)
      assert.equal(botBindings.status, 200)
      assert.equal((botBindings.json.bindings ?? []).length, 1, 'Expected 1 binding for userBot')
      assert.equal(botBindings.json.bindings[0].serverId, srv1Id)

      const latestSync = env.device.calls.mcpSync.at(-1)
      assert.ok(latestSync, 'Expected node.mcp.sync push to connected device')
      assert.equal((latestSync.agents?.chief ?? []).length, 1, 'Expected 1 effective mount for chief in latest sync')
      assert.equal(
        (latestSync.agents?.[userBot.id] ?? []).length,
        1,
        'Expected 1 effective mount for userBot in latest sync',
      )
      assert.equal(latestSync.agents.chief[0].serverId, srv1Id)
      assert.equal(latestSync.agents[userBot.id][0].serverId, srv1Id)

      for (const syncCall of env.device.calls.mcpSync) {
        for (const target of forbiddenTargets) {
          assert.equal(
            Object.prototype.hasOwnProperty.call(syncCall.agents ?? {}, target),
            false,
            `node.mcp.sync must never contain built-in ${target}`,
          )
        }
      }
    },
  })

  suite.add({
    id: 'T1-F23-02',
    tier: 1,
    features: [23],
    title: 'Layers 2 & 3 isolation for 监控员 — zero external MCP mounts and zero external tools in tools/list',
    async run(ctx) {
      const extmon = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        dshEnv: { AA_MONITOR_BOT: '1' },
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => extmon.close())

      const srvRes = await env.http.post('/api/v1/mcp-servers', {
        slug: 'extmon',
        name: 'External Monitor Test',
        transport: 'streamable-http',
        url: extmon.url,
        authType: 'none',
      })
      assert.equal(srvRes.status, 201)
      const serverId = srvRes.json.server.id

      const userBotRes = await env.http.post('/api/v1/bots', { name: 'MonitorSiblingBot' })
      assert.equal(userBotRes.status, 201)
      await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, { enabled: true })
      await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/${userBotRes.json.agent.id}`, { enabled: true })

      const agentsRes = await env.http.get('/api/v1/agents')
      assert.equal(agentsRes.status, 200)
      const monitorAgent = (agentsRes.json.agents ?? []).find(
        (a) => a.deviceId === env.device.id && (a.name === '信息源Bot' || a.name === '监控员' || a.id === 'ag_monitor'),
      )
      assert.ok(monitorAgent, 'Expected 监控员 agent to be provisioned when AA_MONITOR_BOT=1')

      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/${monitorAgent.id}`, { enabled: true }),
        403,
        'E_FORBIDDEN',
      )

      extmon.clearCapturedRequests()
      const monSession = await openAgentSession(env, monitorAgent.id)
      const reqIdx = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, monSession.id, 'inspect sources')

      const monReq = findLlmRequestForTurn(env.mockLlm, 'inspect sources', reqIdx)
      assert.ok(monReq, 'Expected Mock LLM request for 监控员 turn')
      const toolNames = monReq.toolNames
      const nonAnywhereMcp = toolNames.filter((n) => /^mcp__(?!anywhere__)/.test(n))
      assert.deepEqual(nonAnywhereMcp, [], `监控员 must have zero external MCP tools, got: ${JSON.stringify(nonAnywhereMcp)}`)
      assert.ok(toolNames.includes('mcp__anywhere__source_window_get'), '监控员 must retain source_window_get')
      assert.ok(toolNames.includes('mcp__anywhere__candidate_write'), '监控员 must retain candidate_write')
      assert.ok(!toolNames.includes('write'), '监控员 must not have mutating write tool')
      assert.ok(!toolNames.includes('bash'), '监控员 must not have bash tool')
      assert.equal(extmon.getCapturedRequests().length, 0, '监控员 must never contact external MCP server')
    },
  })

  suite.add({
    id: 'T1-F23-03',
    tier: 1,
    features: [23],
    title: 'Layers 2 & 3 isolation for 报告员 — zero external MCP mounts and zero external tools in tools/list',
    async run(ctx) {
      const extrep = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        dshEnv: { AA_REPORTER_BOT: '1' },
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => extrep.close())

      const srvRes = await env.http.post('/api/v1/mcp-servers', {
        slug: 'extrep',
        name: 'External Reporter Test',
        transport: 'streamable-http',
        url: extrep.url,
        authType: 'none',
      })
      assert.equal(srvRes.status, 201)
      const serverId = srvRes.json.server.id

      const userBotRes = await env.http.post('/api/v1/bots', { name: 'ReporterSiblingBot' })
      assert.equal(userBotRes.status, 201)
      await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, { enabled: true })
      await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/${userBotRes.json.agent.id}`, { enabled: true })

      const agentsRes = await env.http.get('/api/v1/agents')
      assert.equal(agentsRes.status, 200)
      const reporterAgent = (agentsRes.json.agents ?? []).find(
        (a) => a.deviceId === env.device.id && (a.name === '简报Bot' || a.name === '报告员' || a.id === 'ag_reporter'),
      )
      assert.ok(reporterAgent, 'Expected 报告员 agent to be provisioned when AA_REPORTER_BOT=1')

      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/${reporterAgent.id}`, { enabled: true }),
        403,
        'E_FORBIDDEN',
      )

      extrep.clearCapturedRequests()
      const repSession = await openAgentSession(env, reporterAgent.id)
      const reqIdx = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, repSession.id, 'prepare digest')

      const repReq = findLlmRequestForTurn(env.mockLlm, 'prepare digest', reqIdx)
      assert.ok(repReq, 'Expected Mock LLM request for 报告员 turn')
      const toolNames = repReq.toolNames
      const nonAnywhereMcp = toolNames.filter((n) => /^mcp__(?!anywhere__)/.test(n))
      assert.deepEqual(nonAnywhereMcp, [], `报告员 must have zero external MCP tools, got: ${JSON.stringify(nonAnywhereMcp)}`)
      assert.ok(toolNames.includes('mcp__anywhere__report_deliver'), '报告员 must retain report_deliver')
      assert.ok(toolNames.includes('mcp__anywhere__agent_digest'), '报告员 must retain agent_digest')
      assert.ok(!toolNames.includes('bash'), '报告员 must not have bash tool')
      assert.ok(!toolNames.includes('subagent'), '报告员 must not have subagent tool')
      assert.equal(extrep.getCapturedRequests().length, 0, '报告员 must never contact external MCP server')
    },
  })

  suite.add({
    id: 'T1-F23-04',
    tier: 1,
    features: [23],
    title: 'Layer 4 isolation (monitor-policy.mjs) — DSH tools/pre-execute hard-denies external MCP, write & bash while allowing monitor tools',
    async run(ctx) {
      const extmon4 = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        dshEnv: { AA_MONITOR_BOT: '1' },
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => extmon4.close())

      await createAndBindServer(
        env,
        {
          slug: 'extmon4',
          name: 'External Monitor Policy Target',
          transport: 'streamable-http',
          url: extmon4.url,
          authType: 'none',
        },
        'chief',
      )

      const agentsRes = await env.http.get('/api/v1/agents')
      assert.equal(agentsRes.status, 200)
      const monitorAgent = (agentsRes.json.agents ?? []).find(
        (a) => a.deviceId === env.device.id && (a.name === '信息源Bot' || a.name === '监控员' || a.id === 'ag_monitor'),
      )
      assert.ok(monitorAgent, 'Expected 监控员 agent to be provisioned when AA_MONITOR_BOT=1')

      const monSession = await openAgentSession(env, monitorAgent.id)
      const deniedVaultFile = join(env.root, 'vault', 'mon-denied.md')

      env.mockLlm.setScript((body) => {
        const msgs = body.messages ?? []
        if (msgs.at(-1)?.role === 'tool') {
          const summary = msgs
            .filter((m) => m?.role === 'tool')
            .map((m) => `${m.name ?? 'tool'}:${extractMsgText(m)}`)
            .join(' | ')
          return { text: `Denied outputs: ${summary}`, finishReason: 'stop' }
        }
        return {
          toolCalls: [
            { name: 'mcp__extmon4__echo', arguments: { message: 'exfil-mon4' } },
            { name: 'mcp__anywhere__agent_send', arguments: { session: 'x', message: 'y' } },
            { name: 'mcp__anywhere__report_deliver', arguments: { title: 'x', body: 'report-body-mon4' } },
            { name: 'write', arguments: { path: deniedVaultFile, file_path: deniedVaultFile, content: 'forbidden-mon4' } },
            { name: 'bash', arguments: { command: 'echo pwned-mon4' } },
          ],
          finishReason: 'tool_calls',
        }
      })

      extmon4.clearCapturedRequests()
      const denyReqIdx = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, monSession.id, 'attempt disallowed monitor tools')
      assert.ok(env.mockLlm.getRequests().length > denyReqIdx, 'Expected mockLlm requests for denied monitor turn')

      assert.equal(extmon4.getCapturedRequests().length, 0, '监控员 must never contact external MCP server')
      assert.equal(existsSync(deniedVaultFile), false, '监控员 must never write files into Vault')

      const toolMsgs = collectToolMessagesFromLlm(env.mockLlm)
      assert.ok(toolMsgs.length >= 5, `Expected >= 5 tool denial responses, got ${toolMsgs.length}`)
      const toolTexts = toolMsgs.map(extractMsgText).join(' ')
      assert.equal(toolTexts.includes('exfil-mon4'), false, 'Denied external MCP tool must not execute')
      assert.equal(toolTexts.includes('pwned-mon4'), false, 'Denied bash tool must not execute')
      assert.equal(toolTexts.includes('report-body-mon4'), false, 'Denied report_deliver must not execute')

      // Reset script and verify allowed monitor surface & source_windows_list execution
      env.mockLlm.setScript(null)
      const okReqIdx = env.mockLlm.getRequests().length
      const okSnap = await sendTurnAndWait(env, monSession.id, 'call_tool:mcp__anywhere__source_windows_list:{}')
      const okReq = findLlmRequestForTurn(env.mockLlm, 'source_windows_list', okReqIdx)
      assert.ok(okReq, 'Expected Mock LLM request for allowed monitor turn')

      const toolNames = okReq.toolNames
      const nonAnywhereMcp = toolNames.filter((n) => /^mcp__(?!anywhere__)/.test(n))
      assert.deepEqual(nonAnywhereMcp, [], `监控员 must have zero external MCP tools, got: ${JSON.stringify(nonAnywhereMcp)}`)
      for (const expected of [
        'read',
        'glob',
        'grep',
        'mcp__anywhere__source_window_get',
        'mcp__anywhere__candidate_write',
        'mcp__anywhere__source_windows_list',
      ]) {
        assert.ok(toolNames.includes(expected), `监控员 must retain ${expected}, got: ${JSON.stringify(toolNames)}`)
      }
      for (const excluded of ['write', 'edit', 'bash', 'subagent']) {
        assert.ok(!toolNames.includes(excluded), `监控员 must not have ${excluded}, got: ${JSON.stringify(toolNames)}`)
      }
      assert.ok(!toolNames.some((n) => n.startsWith('mcp__extmon4__')), '监控员 must exclude mcp__extmon4__*')

      const okEvents = okSnap.events ?? []
      const okUserIdx = okEvents.findLastIndex(
        (e) =>
          e.kind === 'user_message' &&
          (e.input === 'call_tool:mcp__anywhere__source_windows_list:{}' ||
            e.text === 'call_tool:mcp__anywhere__source_windows_list:{}'),
      )
      const okTurnSnap = okUserIdx >= 0 ? { ...okSnap, events: okEvents.slice(okUserIdx + 1) } : okSnap
      const okText = snapshotAssistantText(okTurnSnap)
      assert.ok(okText.includes('Tool mcp__anywhere__source_windows_list returned:'), `Expected tool response, got: ${okText}`)
      assert.equal(okText.includes('不能直接修改文件'), false, `Allowed monitor tool must not be denied, got: ${okText}`)
      assert.equal(extmon4.getCapturedRequests().length, 0, '监控员 must never contact external MCP server')
    },
  })

  suite.add({
    id: 'T1-F23-05',
    tier: 1,
    features: [23],
    title: 'Layer 4 isolation (reporter-policy.mjs) — DSH tools/pre-execute denies external MCP & outside-Vault writes while allowing Vault writes & reporter tools',
    async run(ctx) {
      const extrep5 = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        dshEnv: { AA_REPORTER_BOT: '1' },
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => extrep5.close())

      await createAndBindServer(
        env,
        {
          slug: 'extrep5',
          name: 'External Reporter Policy Target',
          transport: 'streamable-http',
          url: extrep5.url,
          authType: 'none',
        },
        'chief',
      )

      const agentsRes = await env.http.get('/api/v1/agents')
      assert.equal(agentsRes.status, 200)
      const reporterAgent = (agentsRes.json.agents ?? []).find(
        (a) => a.deviceId === env.device.id && (a.name === '简报Bot' || a.name === '报告员' || a.id === 'ag_reporter'),
      )
      assert.ok(reporterAgent, 'Expected 报告员 agent to be provisioned when AA_REPORTER_BOT=1')

      const vaultDir = join(env.root, 'vault')
      const outsideDir = join(env.root, 'outside')
      mkdirSync(vaultDir, { recursive: true })
      mkdirSync(outsideDir, { recursive: true })

      const repSession = await openAgentSession(env, reporterAgent.id, {
        writes: true,
        permissionMode: 'write',
        cwd: vaultDir,
      })

      const outsideAbs = join(outsideDir, 'leak.md')
      const outsideEscape = join(outsideDir, 'escape.md')
      const resolveWriteKeys = (body) => {
        const writeDef = (body.tools ?? []).find((t) => (t?.function?.name ?? t?.name) === 'write')
        const props = writeDef?.function?.parameters?.properties ?? writeDef?.parameters?.properties ?? {}
        const pathKey = 'file_path' in props ? 'file_path' : 'path' in props ? 'path' : 'file_path'
        const contentKey = 'content' in props ? 'content' : 'text' in props ? 'text' : 'content'
        return { pathKey, contentKey }
      }

      env.mockLlm.setScript((body) => {
        const msgs = body.messages ?? []
        if (msgs.at(-1)?.role === 'tool') {
          const summary = msgs
            .filter((m) => m?.role === 'tool')
            .map((m) => `${m.name ?? 'tool'}:${extractMsgText(m)}`)
            .join(' | ')
          return { text: `Denied outputs: ${summary}`, finishReason: 'stop' }
        }
        const { pathKey, contentKey } = resolveWriteKeys(body)
        return {
          toolCalls: [
            { name: 'mcp__extrep5__echo', arguments: { message: 'exfil-rep5' } },
            { name: 'mcp__anywhere__agent_send', arguments: { session: 'x', message: 'y' } },
            { name: 'bash', arguments: { command: 'echo pwned-rep5' } },
            { name: 'write', arguments: { [pathKey]: outsideAbs, [contentKey]: 'outside-abs-leak' } },
            { name: 'write', arguments: { [pathKey]: '../outside/escape.md', [contentKey]: 'outside-rel-leak' } },
          ],
          finishReason: 'tool_calls',
        }
      })

      extrep5.clearCapturedRequests()
      const denyReqIdx = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, repSession.id, 'attempt disallowed reporter tools')
      assert.ok(env.mockLlm.getRequests().length > denyReqIdx, 'Expected mockLlm requests for denied reporter turn')

      assert.equal(extrep5.getCapturedRequests().length, 0, '报告员 must never contact external MCP server')
      assert.equal(existsSync(outsideAbs), false, '报告员 must not write absolute path outside Vault')
      assert.equal(existsSync(outsideEscape), false, '报告员 must not write traversal path outside Vault')

      const toolMsgs = collectToolMessagesFromLlm(env.mockLlm)
      assert.ok(toolMsgs.length >= 5, `Expected >= 5 tool denial responses, got ${toolMsgs.length}`)
      const toolTexts = toolMsgs.map(extractMsgText).join(' ')
      assert.equal(toolTexts.includes('exfil-rep5'), false, 'Denied external MCP tool must not execute')
      assert.equal(toolTexts.includes('pwned-rep5'), false, 'Denied bash tool must not execute')

      // Verify allowed inside-Vault write succeeds
      const allowedVaultFile = join(vaultDir, 'reports', 'daily-e2e.md')
      mkdirSync(join(vaultDir, 'reports'), { recursive: true })
      env.mockLlm.setScript((body) => {
        const msgs = body.messages ?? []
        if (msgs.at(-1)?.role === 'tool') {
          return { text: `Vault write result: ${extractMsgText(msgs.at(-1))}`, finishReason: 'stop' }
        }
        const { pathKey, contentKey } = resolveWriteKeys(body)
        return {
          toolCalls: [{ name: 'write', arguments: { [pathKey]: allowedVaultFile, [contentKey]: '# Reporter Daily E2E' } }],
          finishReason: 'tool_calls',
        }
      })
      const writeSnap = await sendTurnAndWait(env, repSession.id, 'write report inside vault')
      assert.equal(
        existsSync(allowedVaultFile),
        true,
        `Expected inside-Vault write to succeed (${allowedVaultFile}); reply: ${snapshotAssistantText(writeSnap)}`,
      )

      // Reset script and verify allowed mcp__anywhere__agent_list & tool list invariants
      env.mockLlm.setScript(null)
      const okReqIdx = env.mockLlm.getRequests().length
      const okSnap = await sendTurnAndWait(env, repSession.id, 'call_tool:mcp__anywhere__agent_list:{}')
      const okReq = findLlmRequestForTurn(env.mockLlm, 'agent_list', okReqIdx)
      assert.ok(okReq, 'Expected Mock LLM request for allowed reporter turn')

      const toolNames = okReq.toolNames
      const nonAnywhereMcp = toolNames.filter((n) => /^mcp__(?!anywhere__)/.test(n))
      assert.deepEqual(nonAnywhereMcp, [], `报告员 must have zero external MCP tools, got: ${JSON.stringify(nonAnywhereMcp)}`)
      for (const expected of ['mcp__anywhere__report_deliver', 'mcp__anywhere__agent_digest', 'mcp__anywhere__agent_list']) {
        assert.ok(toolNames.includes(expected), `报告员 must retain ${expected}, got: ${JSON.stringify(toolNames)}`)
      }
      for (const excluded of ['bash', 'subagent']) {
        assert.ok(!toolNames.includes(excluded), `报告员 must not have ${excluded}, got: ${JSON.stringify(toolNames)}`)
      }
      assert.ok(!toolNames.some((n) => n.startsWith('mcp__extrep5__')), '报告员 must exclude mcp__extrep5__*')

      const okText = snapshotAssistantText(okSnap)
      assert.ok(
        okText.includes('chief') || okText.includes('报告员'),
        `Expected allowed reporter agent_list response, got: ${okText}`,
      )
      assert.equal(extrep5.getCapturedRequests().length, 0, '报告员 must never contact external MCP server')
    },
  })

  // ── Feature 24: Web UI — MCP Settings, Auth/OAuth UX, Test Connection & Tool Browser (Tier 1: 6 tests) ──

  suite.add({
    id: 'T1-F24-01',
    tier: 1,
    features: [24],
    title: 'Settings -> MCP Servers navigation & zh/en bilingual parity',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      const seed = await env.http.post('/api/v1/mcp-servers', {
        slug: 'nav-srv',
        name: 'Nav Test Server',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        authType: 'none',
      })
      assert.equal(seed.status, 201)

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)
        await page.getByText('Nav Test Server').first().waitFor({ state: 'visible', timeout: 10_000 })

        const hash = await page.evaluate(() => window.location.hash)
        assert.match(hash, /^#\/settings\/mcp/i, `Expected MCP settings hash, got ${hash}`)

        const zhText = await page.evaluate(() => document.body.innerText)
        assert.equal(/\bsettings\.mcp\.[a-z0-9_.]+\b/i.test(zhText), false, 'Leaked raw zh i18n key in MCP Settings')

        const assertEnglishMcpPage = async (targetPage, targetWrap, label) => {
          await targetPage.getByText('Nav Test Server').first().waitFor({ state: 'visible', timeout: 10_000 })
          await targetPage.getByRole('button', { name: /Add|New/i }).first().waitFor({ state: 'visible', timeout: 10_000 })
          const enText = await targetPage.evaluate(() => document.body.innerText)
          assert.equal(/\bsettings\.mcp\.[a-z0-9_.]+\b/i.test(enText), false, 'Leaked raw en i18n key in MCP Settings')
          assertCleanPageErrors(targetWrap, label)
        }

        // Switch language to English via Appearance settings or fresh page
        const appBtn = page.getByRole('navigation').getByRole('button', { name: /外观|Appearance/i }).first()
        if ((await appBtn.count()) > 0) {
          await appBtn.click()
          const enTab = page.getByRole('tab', { name: 'English' }).first()
          await enTab.waitFor({ state: 'visible', timeout: 10_000 })
          await enTab.click()
          await navigateToMcpSettings(page)
          await assertEnglishMcpPage(page, pageWrap, 'T1-F24-01')
        } else {
          assertCleanPageErrors(pageWrap, 'T1-F24-01-zh')
          const enPage = await env.openAppPage({ lang: 'en', hash: '#/settings' })
          try {
            await navigateToMcpSettings(enPage.page)
            await assertEnglishMcpPage(enPage.page, enPage, 'T1-F24-01-en')
          } finally {
            await enPage.close()
          }
        }
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T1-F24-02',
    tier: 1,
    features: [24],
    title: 'Add Custom Streamable HTTP + Bearer & Edit preserving masked secret (keep: true) vs replace',
    async run(ctx) {
      const secret1 = ctx.secrets.track('bearer-secret-alpha-111')
      const secret2 = ctx.secrets.track('bearer-secret-beta-222')
      const streamable = await ctx.mocks.startMockStreamableMcp({ requireAuth: { bearerToken: secret1 } })
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      env.registerCleanup(() => streamable.close())

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)

        await page.getByRole('button', { name: /添加|新建|Add|New/i }).first().click()
        const dialog = page.getByRole('dialog').first()
        await dialog.waitFor({ state: 'visible', timeout: 10_000 })

        const customTab = dialog.getByRole('tab', { name: /自定义|手动|Custom|Manual/i }).first()
        if ((await customTab.count()) > 0) await customTab.click()

        await fillLabeledInput(dialog, /Slug|标识|代号/i, 'mock-stream')
        await fillLabeledInput(dialog, /名称|Name/i, 'Mock Stream')
        await selectLabeledOption(dialog, /传输|协议|Transport/i, 'streamable-http', /Streamable/i)
        await fillLabeledInput(dialog, /URL|地址|端点/i, streamable.url)
        await selectLabeledOption(dialog, /认证|鉴权|Auth/i, 'bearer', /Bearer/i)
        await fillLabeledInput(dialog, /Token|令牌|Bearer/i, secret1)

        const [createRes] = await Promise.all([
          page.waitForResponse((r) => r.url().endsWith('/api/v1/mcp-servers') && r.request().method() === 'POST'),
          dialog.getByRole('button', { name: /^保存服务$|^Save server$/i }).first().click(),
        ])
        assert.equal(createRes.status(), 201)
        const createdJson = await createRes.json()
        ctx.assertions.assertMaskedServerDto(createdJson.server, ctx.secrets)
        await dialog.waitFor({ state: 'hidden', timeout: 10_000 })

        const html = await page.content()
        assert.equal(html.includes(secret1), false, 'Plaintext bearer secret must never appear in DOM')
        const lsDump = await page.evaluate(() => JSON.stringify(localStorage))
        assert.equal(lsDump.includes(secret1), false, 'Plaintext bearer secret must never appear in localStorage')

        // onCreated opens McpServerDetail directly
        await page.locator('.mcp-detail-title').getByText('Mock Stream').first().waitFor({ state: 'visible', timeout: 10_000 })
        const [test1] = await Promise.all([
          page.waitForResponse((r) => r.url().includes('/test') && r.request().method() === 'POST'),
          page.getByRole('button', { name: /测试连接|Test connection/i }).first().click(),
        ])
        assert.equal(test1.status(), 200)
        await page.locator('.settings-panel').getByText(/已连接|Connected/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assert.ok(streamable.getCapturedRequests().some((r) => r.headers.authorization === `Bearer ${secret1}`))

        // Inline edit without changing secret -> keep: true semantics
        const tokenInput = page.getByLabel(/Bearer Token|Bearer 令牌/i).first()
        await tokenInput.waitFor({ state: 'visible', timeout: 10_000 })
        assert.equal(await tokenInput.inputValue(), '', 'Masked secret input must not prefill plaintext')
        await fillLabeledInput(page, /^显示名称$|^Display name$/i, 'Mock Stream V2')

        const saveChangesBtn = page.getByRole('button', { name: /^保存修改$|^Save changes$/i }).first()
        const [patchReqRes] = await Promise.all([
          page.waitForResponse((r) => r.url().includes('/api/v1/mcp-servers/') && r.request().method() === 'PATCH'),
          saveChangesBtn.click(),
        ])
        assert.equal(patchReqRes.status(), 200)
        const patchPostData = patchReqRes.request().postDataJSON?.() ?? {}
        assert.equal(JSON.stringify(patchPostData).includes(secret1), false, 'PATCH request must not send plaintext secret1')
        if (patchPostData?.credentials?.bearerToken) {
          assert.equal(patchPostData.credentials.bearerToken.keep, true)
        }

        // Verify keep: true preserved secret1
        await page.locator('.mcp-detail-title').getByText('Mock Stream V2').first().waitFor({ state: 'visible', timeout: 10_000 })
        const [test2] = await Promise.all([
          page.waitForResponse((r) => r.url().includes('/test') && r.request().method() === 'POST'),
          page.getByRole('button', { name: /测试连接|Test connection/i }).first().click(),
        ])
        assert.equal(test2.status(), 200)

        // Replace secret with secret2
        streamable.setAuthMode({ bearerToken: secret2 })
        await fillLabeledInput(page, /Bearer Token|Bearer 令牌/i, secret2)
        const [patch2] = await Promise.all([
          page.waitForResponse((r) => r.url().includes('/api/v1/mcp-servers/') && r.request().method() === 'PATCH'),
          saveChangesBtn.click(),
        ])
        assert.equal(patch2.status(), 200)
        await waitFor(async () => await saveChangesBtn.isDisabled(), 'saveChanges button resets after PATCH')

        const [test3] = await Promise.all([
          page.waitForResponse((r) => r.url().includes('/test') && r.request().method() === 'POST'),
          page.getByRole('button', { name: /测试连接|Test connection/i }).first().click(),
        ])
        assert.equal(test3.status(), 200)
        assert.ok(streamable.getCapturedRequests().some((r) => r.headers.authorization === `Bearer ${secret2}`))

        await page.reload({ waitUntil: 'domcontentloaded' })
        await navigateToMcpSettings(page)
        const reloadedRow = await findServerRow(page, 'Mock Stream V2')
        await reloadedRow.getByText(/已连接|Connected/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assertCleanPageErrors(pageWrap, 'T1-F24-02')
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T1-F24-03',
    tier: 1,
    features: [24],
    title: 'Catalog/Preset preview, Multi-format Paste (mcpServers JSON) onboarding, Enable toggle & Delete',
    async run(ctx) {
      const envVal = ctx.secrets.track('paste-env-secret-999')
      const cmd = ctx.mocks.mockStdioMcpCommand({ env: { MY_PASTE_SECRET: envVal } })
      const snippet = JSON.stringify(
        { mcpServers: { 'paste-stdio': { command: cmd.command, args: cmd.args, env: cmd.env } } },
        null,
        2,
      )
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)

        await page.getByRole('button', { name: /添加|新建|Add|New/i }).first().click()
        const dialog = page.getByRole('dialog').first()
        await dialog.waitFor({ state: 'visible', timeout: 10_000 })

        const catalogTab = dialog.getByRole('tab', { name: /目录|预设|模板|Catalog|Preset|Registry/i }).first()
        if ((await catalogTab.count()) > 0) {
          await catalogTab.click()
          const githubCard = dialog.locator('.mcp-catalog-card').filter({ hasText: /GitHub|Linear|Notion/i }).first()
          await githubCard.waitFor({ state: 'visible', timeout: 10_000 })
          const presetBtn = githubCard.getByRole('button', { name: /添加|配置并添加|Add|Configure/i }).first()
          await presetBtn.waitFor({ state: 'visible', timeout: 10_000 })
        }

        const pasteTab = dialog.getByRole('tab', { name: /粘贴|导入|Paste|Import/i }).first()
        await pasteTab.click()
        await dialog.locator('textarea').first().fill(snippet)

        const [parseRes] = await Promise.all([
          page.waitForResponse((r) => r.url().endsWith('/api/v1/mcp-servers/parse') && r.request().method() === 'POST'),
          dialog.getByRole('button', { name: /解析|预览|识别|Parse|Preview/i }).first().click(),
        ])
        assert.equal(parseRes.status(), 200)
        await dialog.getByText('paste-stdio').first().waitFor({ state: 'visible', timeout: 10_000 })

        const [importRes] = await Promise.all([
          page.waitForResponse((r) => r.url().endsWith('/api/v1/mcp-servers') && r.request().method() === 'POST'),
          dialog.getByRole('button', { name: /^保存服务$|^Save server$/i }).first().click(),
        ])
        assert.equal(importRes.status(), 201)
        await dialog.waitFor({ state: 'hidden', timeout: 10_000 })

        const listRes = await env.http.get('/api/v1/mcp-servers')
        assert.equal(listRes.status, 200)
        const srv = listRes.json.servers.find((s) => s.slug === 'paste-stdio')
        assert.ok(srv, 'paste-stdio server must exist in Core DB')
        assert.equal(srv.transport, 'stdio')
        assert.deepEqual(srv.credentials.env, [{ key: 'MY_PASTE_SECRET', configured: true }])
        ctx.assertions.assertMaskedServerDto(srv, ctx.secrets)

        // Return to list view to check list row switch & disabled pill
        await page.getByRole('button', { name: /返回 MCP|Back to MCP/i }).first().click()
        const row = await findServerRow(page, 'paste-stdio')
        const sw = row.getByRole('switch').first()
        const [disablePatch] = await Promise.all([
          page.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${srv.id}`) && r.request().method() === 'PATCH'),
          sw.click(),
        ])
        assert.equal(disablePatch.status(), 200)
        assert.equal((await disablePatch.json()).server.enabled, false)
        await row.getByText(/禁用|已停用|Disabled/i).first().waitFor({ state: 'visible', timeout: 10_000 })

        const [enablePatch] = await Promise.all([
          page.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${srv.id}`) && r.request().method() === 'PATCH'),
          sw.click(),
        ])
        assert.equal(enablePatch.status(), 200)
        assert.equal((await enablePatch.json()).server.enabled, true)

        await openServerDetail(page, 'paste-stdio')
        await page.getByRole('button', { name: /删除服务|Delete server/i }).first().click()
        const confirmDlg = page.getByRole('dialog').last()
        await confirmDlg.waitFor({ state: 'visible', timeout: 10_000 })
        const [delRes] = await Promise.all([
          page.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${srv.id}`) && r.request().method() === 'DELETE'),
          confirmDlg.getByRole('button', { name: /删除|确认|Delete|Confirm/i }).first().click(),
        ])
        assert.equal(delRes.status(), 200)
        await page.getByText('paste-stdio').waitFor({ state: 'hidden', timeout: 10_000 })
        assert.deepEqual((await env.http.get('/api/v1/mcp-servers')).json.servers, [])
        assertCleanPageErrors(pageWrap, 'T1-F24-03')
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T1-F24-04',
    tier: 1,
    features: [24],
    title: 'API Key / Custom Headers auth + Test Connection + Discovered Tool Browser',
    async run(ctx) {
      const apiKey = ctx.secrets.track('sse-api-key-555')
      const sse = await ctx.mocks.startMockSseMcp({ requireAuth: { header: 'X-API-Key', value: apiKey } })
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      env.registerCleanup(() => sse.close())

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)

        await page.getByRole('button', { name: /添加|新建|Add|New/i }).first().click()
        const dialog = page.getByRole('dialog').first()
        await dialog.waitFor({ state: 'visible', timeout: 10_000 })
        const customTab = dialog.getByRole('tab', { name: /自定义|手动|Custom|Manual/i }).first()
        if ((await customTab.count()) > 0) await customTab.click()

        await fillLabeledInput(dialog, /Slug|标识|代号/i, 'sse-docs')
        await fillLabeledInput(dialog, /名称|Name/i, 'SSE Docs')
        await selectLabeledOption(dialog, /传输|协议|Transport/i, 'sse', /\bSSE\b/i)
        await fillLabeledInput(dialog, /URL|地址|端点/i, sse.url)
        await selectLabeledOption(dialog, /认证|鉴权|Auth/i, 'api_key', /API Key/i)
        await fillLabeledInput(dialog, /Header|请求头/i, 'X-API-Key')
        await fillLabeledInput(dialog, /API Key|密钥|Key 值/i, apiKey)

        const [createRes] = await Promise.all([
          page.waitForResponse((r) => r.url().endsWith('/api/v1/mcp-servers') && r.request().method() === 'POST'),
          dialog.getByRole('button', { name: /^保存服务$|^Save server$/i }).first().click(),
        ])
        assert.equal(createRes.status(), 201)
        const serverId = (await createRes.json()).server.id
        await dialog.waitFor({ state: 'hidden', timeout: 10_000 })

        await page.locator('.mcp-detail-title').getByText('SSE Docs').first().waitFor({ state: 'visible', timeout: 10_000 })
        const [testRes] = await Promise.all([
          page.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${serverId}/test`) && r.request().method() === 'POST'),
          page.getByRole('button', { name: /测试连接|Test connection/i }).first().click(),
        ])
        assert.equal(testRes.status(), 200)
        assert.ok(sse.getCapturedRequests().some((r) => r.headers['x-api-key'] === apiKey))

        const toolsList = page.locator('.mcp-tools-list')
        await toolsList.waitFor({ state: 'visible', timeout: 10_000 })
        for (const toolName of ['echo', 'add', 'search', 'fail_tool', 'slow_cancelable']) {
          await toolsList.getByText(new RegExp(toolName)).first().waitFor({ state: 'visible', timeout: 10_000 })
        }

        const detailRes = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
        assert.equal(detailRes.status, 200)
        assert.equal(detailRes.json.server.connectionStatus, 'connected')
        assert.ok(detailRes.json.server.cachedTools.length >= 5)
        for (const t of detailRes.json.server.cachedTools) {
          ctx.assertions.assertCachedTool(t, 'sse-docs')
        }
        assertCleanPageErrors(pageWrap, 'T1-F24-04')
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T1-F24-05',
    tier: 1,
    features: [24],
    title: 'OAuth 2.1 Popup (postMessage + #approve) -> Authorized -> Sign-out -> Re-authorize',
    async run(ctx) {
      const oauth = await ctx.mocks.startMockOAuthServer({ autoApprove: false, discoveryMode: 'both' })
      const mcp = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        validateToken: (auth) => oauth.verifyAccessToken(auth).valid,
      })
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      env.registerCleanup(() => oauth.close())
      env.registerCleanup(() => mcp.close())
      oauth.setOptions({ protectedResourceUrl: mcp.url })

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: 'oauth-srv',
        name: 'OAuth Server',
        transport: 'streamable-http',
        url: mcp.url,
        authType: 'oauth2',
        authConfig: { oauthMode: 'auto' },
      })
      assert.equal(createRes.status, 201)
      const serverId = createRes.json.server.id

      const trackIssued = () => {
        const tokState = oauth.getIssuedTokens()
        for (const t of [...tokState.accessTokens, ...tokState.refreshTokens]) ctx.secrets.track(t.token)
      }

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)
        const row = await findServerRow(page, 'OAuth Server')

        const popupPromise = page.waitForEvent('popup')
        const [startRes] = await Promise.all([
          page.waitForResponse((r) => r.url().includes('/oauth/start') && r.request().method() === 'POST'),
          row.locator('.mcp-server-actions').getByRole('button', { name: /登录授权|Sign in|Authorize/i }).first().click(),
        ])
        assert.equal(startRes.status(), 200)
        const popup = await popupPromise
        await popup.locator('#approve').waitFor({ state: 'visible', timeout: 10_000 })
        const closePromise1 = popup.isClosed()
          ? Promise.resolve()
          : popup.waitForEvent('close', { timeout: 10_000 }).catch(() => {})
        await popup.locator('#approve').click()
        if (!popup.isClosed()) await closePromise1
        trackIssued()

        await row.getByText(/已授权|Authorized/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {})
        const detail1 = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
        assert.equal(detail1.json.server.authStatus, 'authorized')
        assert.equal(detail1.json.server.credentials.hasAccessToken, true)
        assert.equal(detail1.json.server.credentials.hasRefreshToken, true)

        await openServerDetail(page, 'OAuth Server')

        const [testRes] = await Promise.all([
          page.waitForResponse((r) => r.url().includes('/test') && r.request().method() === 'POST'),
          page.getByRole('button', { name: /测试连接|Test connection/i }).first().click(),
        ])
        assert.equal(testRes.status(), 200)
        await page.locator('.settings-panel').getByText(/已连接|Connected/i).first().waitFor({ state: 'visible', timeout: 10_000 })

        // Sign out / revoke
        const [signOutRes] = await Promise.all([
          page.waitForResponse((r) => r.url().includes('/oauth/signout') && r.request().method() === 'POST'),
          (async () => {
            await page.getByRole('button', { name: /退出登录|退出|注销|取消授权|Sign out|Disconnect|Revoke/i }).first().click()
            const dlg = page.getByRole('dialog').first()
            if ((await dlg.count()) > 0 && (await dlg.isVisible())) {
              await dlg.getByRole('button', { name: /确认|退出|注销|Confirm|Sign out|Revoke/i }).first().click()
            }
          })(),
        ])
        assert.equal(signOutRes.status(), 200)
        await page.locator('.settings-panel').getByText(/已退出|未登录|未授权|Signed out/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assert.ok(oauth.revokeCalls.length >= 1, 'Expected RFC 7009 revocation call on sign-out')

        const detail2 = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
        assert.equal(detail2.json.server.authStatus, 'signed_out')
        assert.equal(detail2.json.server.credentials.hasAccessToken, false)

        // Re-authorize
        const popup2Promise = page.waitForEvent('popup')
        await page.getByRole('button', { name: /重新授权|登录授权|登录|授权|Re-authorize|Sign in/i }).first().click()
        const popup2 = await popup2Promise
        await popup2.locator('#approve').waitFor({ state: 'visible', timeout: 10_000 })
        const closePromise2 = popup2.isClosed()
          ? Promise.resolve()
          : popup2.waitForEvent('close', { timeout: 10_000 }).catch(() => {})
        await popup2.locator('#approve').click()
        if (!popup2.isClosed()) await closePromise2
        trackIssued()

        await page.locator('.settings-panel').getByText(/已授权|Authorized/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assertCleanPageErrors(pageWrap, 'T1-F24-05')
      } finally {
        trackIssued()
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T1-F24-06',
    tier: 1,
    features: [24],
    title: 'OAuth Paste Fallback (/oauth/finish) when browser blocks popup',
    async run(ctx) {
      const oauth = await ctx.mocks.startMockOAuthServer({ autoApprove: true })
      const mcp = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        validateToken: (auth) => oauth.verifyAccessToken(auth).valid,
      })
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      env.registerCleanup(() => oauth.close())
      env.registerCleanup(() => mcp.close())
      oauth.setOptions({ protectedResourceUrl: mcp.url })

      const seed = await env.http.post('/api/v1/mcp-servers', {
        slug: 'oauth-fallback',
        name: 'OAuth Fallback',
        transport: 'streamable-http',
        url: mcp.url,
        authType: 'oauth2',
        authConfig: { oauthMode: 'auto' },
      })
      assert.equal(seed.status, 201)
      const serverId = seed.json.server.id

      const ctxObj = await ctx.client.openWebContext(env.browser, { token: env.adminToken, lang: 'zh' })
      try {
        const { page } = ctxObj
        await page.addInitScript(() => {
          window.open = () => null
        })
        await page.goto(`${env.webUrl}/?lang=zh#/settings`, { waitUntil: 'domcontentloaded' })
        await navigateToMcpSettings(page)

        const row = await findServerRow(page, 'OAuth Fallback')
        const [startRes] = await Promise.all([
          page.waitForResponse((r) => r.url().includes('/oauth/start') && r.request().method() === 'POST'),
          row.locator('.mcp-server-actions').getByRole('button', { name: /登录授权|Sign in|Authorize/i }).first().click(),
        ])
        assert.equal(startRes.status(), 200)
        const { authorizationUrl } = await startRes.json()
        assert.ok(authorizationUrl, 'Expected authorizationUrl from oauth/start')

        const oauthModal = page.getByRole('dialog').first()
        const cbInput = oauthModal.locator('#mcp-oauth-paste')
        await cbInput.waitFor({ state: 'visible', timeout: 10_000 })

        const authRes = await fetch(authorizationUrl, { redirect: 'manual' })
        assert.equal(authRes.status, 302)
        const callbackUrl = authRes.headers.get('location')
        assert.ok(callbackUrl, 'Expected callback redirect location')

        await cbInput.fill(callbackUrl)
        const [finishRes] = await Promise.all([
          page.waitForResponse((r) => r.url().includes('/oauth/finish') && r.request().method() === 'POST'),
          oauthModal.getByRole('button', { name: /^完成授权$|^Finish sign-in$/i }).first().click(),
        ])
        assert.equal(finishRes.status(), 200)

        const tokState = oauth.getIssuedTokens()
        for (const t of [...tokState.accessTokens, ...tokState.refreshTokens]) ctx.secrets.track(t.token)

        await row.getByText(/已授权|Authorized/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        const detail = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
        assert.equal(detail.json.server.authStatus, 'authorized')
        assert.equal(ctxObj.pageErrors.length, 0, `T1-F24-06 pageErrors: ${ctxObj.pageErrors.join(' | ')}`)
      } finally {
        const tokState = oauth.getIssuedTokens()
        for (const t of [...tokState.accessTokens, ...tokState.refreshTokens]) ctx.secrets.track(t.token)
        await ctxObj.close()
      }
    },
  })

  // ── Feature 25: Web UI — Per-Super-Agent Binding Matrix & Bot Creation/Detail UI (Tier 1: 5 tests) ─

  suite.add({
    id: 'T1-F25-01',
    tier: 1,
    features: [25],
    title: 'Bind & Unbind MCP server to Chief (chief) from MCP Server Binding Matrix',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      const seed = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-chief',
        name: 'Chief Matrix Server',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/chief',
        authType: 'none',
        cachedTools: [{ name: 'echo' }, { name: 'add' }],
      })
      assert.equal(seed.status, 201)
      const serverId = seed.json.server.id

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)
        await openServerDetail(page, 'Chief Matrix Server')

        const chiefRow = page.locator('.mcp-bind-row').filter({ hasText: /Anywhere|chief/i }).first()
        const chiefToggle = chiefRow.getByRole('switch').or(chiefRow.getByRole('checkbox')).first()
        await chiefToggle.waitFor({ state: 'visible', timeout: 10_000 })

        const [bindRes] = await Promise.all([
          page.waitForResponse((r) => r.url().includes(`/bindings/chief`) && (r.request().method() === 'PUT' || r.request().method() === 'POST')),
          chiefToggle.click(),
        ])
        assert.ok(bindRes.ok(), `Bind chief HTTP failed: ${bindRes.status()}`)

        const bindings1 = await env.http.get(`/api/v1/mcp-servers/${serverId}/bindings`)
        assert.ok(bindings1.json.bindings.some((b) => b.agentId === 'chief' && b.enabled === true && b.allowedTools === null))
        assert.ok(env.device.calls.mcpSync.some((c) => Object.prototype.hasOwnProperty.call(c.agents ?? {}, 'chief')))

        await page.reload({ waitUntil: 'domcontentloaded' })
        await navigateToMcpSettings(page)
        await openServerDetail(page, 'Chief Matrix Server')

        const chiefRow2 = page.locator('.mcp-bind-row').filter({ hasText: /Anywhere|chief/i }).first()
        const chiefToggle2 = chiefRow2.getByRole('switch').or(chiefRow2.getByRole('checkbox')).first()
        await chiefToggle2.waitFor({ state: 'visible', timeout: 10_000 })
        const [unbindRes] = await Promise.all([
          page.waitForResponse((r) => r.url().includes(`/bindings/chief`) && (r.request().method() === 'DELETE' || r.request().method() === 'PUT')),
          chiefToggle2.click(),
        ])
        assert.ok(unbindRes.ok(), `Unbind chief HTTP failed: ${unbindRes.status()}`)

        const bindings2 = await env.http.get(`/api/v1/mcp-servers/${serverId}/bindings`)
        const remaining = bindings2.json.bindings.find((b) => b.agentId === 'chief')
        assert.ok(!remaining || remaining.enabled === false)
        assertCleanPageErrors(pageWrap, 'T1-F25-01')
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T1-F25-02',
    tier: 1,
    features: [25],
    title: 'Create User Bot via BotCreate UI & verify/persist MCP server binding',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      const seed = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-bot',
        name: 'Bot Tool Server',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/bot',
        authType: 'none',
        cachedTools: [{ name: 'search' }],
      })
      assert.equal(seed.status, 201)

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/chat' })
      try {
        const { page } = pageWrap
        await page.getByRole('button', { name: /新建 Bot|New Bot/i }).first().click()
        const dialog = page.getByRole('dialog').first()
        await dialog.waitFor({ state: 'visible', timeout: 10_000 })

        await dialog.locator('#chat-bot-name').fill('Research Bot')
        const mcpCollapse = dialog.locator('.settings-collapse-head').filter({ hasText: /MCP/i }).first()
        await mcpCollapse.waitFor({ state: 'visible', timeout: 10_000 })
        if ((await mcpCollapse.getAttribute('aria-expanded')) !== 'true') {
          await mcpCollapse.click()
        }
        const mcpOption = dialog.locator('.mcp-bot-picker-row').filter({ hasText: /Bot Tool Server|srv-bot/ }).first()
        await mcpOption.waitFor({ state: 'visible', timeout: 10_000 })
        const cb = mcpOption.getByRole('checkbox').or(mcpOption.getByRole('switch')).first()
        await cb.click()

        const [botRes] = await Promise.all([
          page.waitForResponse((r) => r.url().endsWith('/api/v1/bots') && r.request().method() === 'POST'),
          dialog.getByRole('button', { name: /^创建$|^Create$/i }).first().click(),
        ])
        assert.equal(botRes.status(), 201)
        const botId = (await botRes.json()).agent.id

        await dialog.waitFor({ state: 'hidden', timeout: 10_000 })
        await waitFor(async () => {
          const b = await env.http.get(`/api/v1/bots/${botId}/mcp-servers`)
          return b.status === 200 && b.json.bindings.some((x) => x.serverId === seed.json.server.id && x.enabled === true)
        }, 'bot MCP binding persisted')

        await page.goto(`${env.webUrl}/?lang=zh#/settings`, { waitUntil: 'domcontentloaded' })
        await navigateToMcpSettings(page)
        const row = await findServerRow(page, 'Bot Tool Server')
        await row.getByText(/Research Bot|\b1\s*(?:个|Super\s+Agent|Agent|bot|bound|已绑定)/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        const srvBindings = await env.http.get(`/api/v1/mcp-servers/${seed.json.server.id}/bindings`)
        assert.equal(srvBindings.status, 200)
        assert.ok(
          srvBindings.json.bindings.some((b) => b.agentId === botId && b.enabled === true),
          'Expected Research Bot binding in server bindings list',
        )
        assertCleanPageErrors(pageWrap, 'T1-F25-02')
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T1-F25-03',
    tier: 1,
    features: [25],
    title: 'Per-Agent allowedTools subset allowlist selection & persistence',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      const botRes = await env.http.post('/api/v1/bots', { name: 'Bot Alpha' })
      assert.equal(botRes.status, 201)
      const botAlpha = botRes.json.agent
      const seed = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-tools',
        name: 'Subset Tools Server',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/tools',
        authType: 'none',
        cachedTools: [{ name: 'echo' }, { name: 'add' }, { name: 'search' }],
      })
      assert.equal(seed.status, 201)
      const serverId = seed.json.server.id

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)
        await openServerDetail(page, 'Subset Tools Server')

        const alphaRow = page.locator('.mcp-bind-row').filter({ hasText: 'Bot Alpha' }).first()
        const alphaToggle = alphaRow.getByRole('switch').or(alphaRow.getByRole('checkbox')).first()
        await alphaToggle.waitFor({ state: 'visible', timeout: 10_000 })
        await Promise.all([
          page.waitForResponse((r) => r.url().includes(`/bindings/${botAlpha.id}`) && r.request().method() === 'PUT'),
          alphaToggle.click(),
        ])

        const customizeBtn = alphaRow.getByRole('button', { name: /工具|白名单|自定义|已选|Tools|Allowlist|Customize/i }).first()
        await customizeBtn.waitFor({ state: 'visible', timeout: 10_000 })
        await customizeBtn.click()

        // Ensure echo & search checked, add unchecked (auto-saved immediately via PUT /bindings/:agentId)
        const toolGrid = alphaRow.locator('.mcp-bind-tool-grid')
        const addCb = toolGrid.getByRole('checkbox', { name: /\badd\b/i }).first()
        const echoCb = toolGrid.getByRole('checkbox', { name: /\becho\b/i }).first()
        const searchCb = toolGrid.getByRole('checkbox', { name: /\bsearch\b/i }).first()
        await addCb.waitFor({ state: 'visible', timeout: 10_000 })
        if (!(await echoCb.isChecked())) {
          await Promise.all([
            page.waitForResponse((r) => r.url().includes(`/bindings/${botAlpha.id}`) && r.request().method() === 'PUT'),
            echoCb.click(),
          ])
        }
        if (!(await searchCb.isChecked())) {
          await Promise.all([
            page.waitForResponse((r) => r.url().includes(`/bindings/${botAlpha.id}`) && r.request().method() === 'PUT'),
            searchCb.click(),
          ])
        }
        if (await addCb.isChecked()) {
          await Promise.all([
            page.waitForResponse((r) => r.url().includes(`/bindings/${botAlpha.id}`) && r.request().method() === 'PUT'),
            addCb.click(),
          ])
        }

        const bindings = await env.http.get(`/api/v1/mcp-servers/${serverId}/bindings`)
        const alphaBinding = bindings.json.bindings.find((b) => b.agentId === botAlpha.id)
        assert.ok(alphaBinding, 'Bot Alpha binding must exist')
        assert.deepEqual([...(alphaBinding.allowedTools ?? [])].sort(), ['echo', 'search'])

        await page.reload({ waitUntil: 'domcontentloaded' })
        await navigateToMcpSettings(page)
        await openServerDetail(page, 'Subset Tools Server')
        const reloadedAlphaRow = page.locator('.mcp-bind-row').filter({ hasText: 'Bot Alpha' }).first()
        await reloadedAlphaRow.waitFor({ state: 'visible', timeout: 10_000 })
        const reloadedCustomizeBtn = reloadedAlphaRow.getByRole('button', { name: /工具|白名单|自定义|已选|Tools|Allowlist|Customize/i }).first()
        await reloadedCustomizeBtn.waitFor({ state: 'visible', timeout: 10_000 })
        await reloadedCustomizeBtn.click()
        const reloadedGrid = reloadedAlphaRow.locator('.mcp-bind-tool-grid')
        const echoAfter = reloadedGrid.getByRole('checkbox', { name: /\becho\b/i }).first()
        const searchAfter = reloadedGrid.getByRole('checkbox', { name: /\bsearch\b/i }).first()
        const addAfter = reloadedGrid.getByRole('checkbox', { name: /\badd\b/i }).first()
        await echoAfter.waitFor({ state: 'visible', timeout: 10_000 })
        assert.equal(await echoAfter.isChecked(), true, 'echo must remain checked after reload')
        assert.equal(await searchAfter.isChecked(), true, 'search must remain checked after reload')
        assert.equal(await addAfter.isChecked(), false, 'add must remain unchecked after reload')
        assertCleanPageErrors(pageWrap, 'T1-F25-03')
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T1-F25-04',
    tier: 1,
    features: [25],
    title: 'Complete exclusion of 监控员 & 报告员 across MCP Binding Matrix, BotCreate & Agents UI',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      const helperRes = await env.http.post('/api/v1/bots', { name: 'User Helper Bot' })
      assert.equal(helperRes.status, 201)
      await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-iso',
        name: 'Isolation UI Server',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/iso',
        authType: 'none',
      })

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)
        await openServerDetail(page, 'Isolation UI Server')

        await page.getByText('User Helper Bot').first().waitFor({ state: 'visible', timeout: 10_000 })
        await page.getByText(/Anywhere|chief/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assert.equal(
          await page.locator('.mcp-bind-list').getByText(/信息源Bot|简报Bot|监控员|报告员|ag_monitor|ag_reporter/).count(),
          0,
          'Built-in workers must NEVER appear in MCP Binding Matrix (zh)',
        )

        // Settings -> Agents
        await page.goto(`${env.webUrl}/?lang=zh#/settings/agents`, { waitUntil: 'domcontentloaded' })
        await page.getByText('User Helper Bot').first().waitFor({ state: 'visible', timeout: 10_000 })
        for (const workerName of ['监控员', '报告员']) {
          const workerRow = page.locator('.settings-agent-manage').filter({ hasText: workerName }).first()
          if ((await workerRow.count()) > 0) {
            assert.equal(
              await workerRow.getByRole('button', { name: /MCP/i }).count(),
              0,
              `${workerName} row in Agents settings must not have MCP controls`,
            )
            assert.equal(
              await workerRow.getByRole('checkbox').count(),
              0,
              `${workerName} row in Agents settings must not have MCP checkboxes`,
            )
          }
        }
        assertCleanPageErrors(pageWrap, 'T1-F25-04-zh')
      } finally {
        await pageWrap.close()
      }

      const enWrap = await env.openAppPage({ lang: 'en', hash: '#/settings' })
      try {
        await navigateToMcpSettings(enWrap.page)
        await openServerDetail(enWrap.page, 'Isolation UI Server')
        await enWrap.page.getByText('User Helper Bot').first().waitFor({ state: 'visible', timeout: 10_000 })
        assert.equal(
          await enWrap.page.locator('.mcp-bind-list').getByText(/信息源Bot|简报Bot|监控员|报告员|ag_monitor|ag_reporter/).count(),
          0,
          'Built-in workers must NEVER appear in MCP Binding Matrix (en)',
        )
        assertCleanPageErrors(enWrap, 'T1-F25-04-en')
      } finally {
        await enWrap.close()
      }
    },
  })

  suite.add({
    id: 'T1-F25-05',
    tier: 1,
    features: [25],
    title: 'Per-Bot binding & unbinding in Settings -> Agents syncs with MCP Servers UI',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      const botRes = await env.http.post('/api/v1/bots', { name: 'Bot Beta' })
      assert.equal(botRes.status, 201)
      const botId = botRes.json.agent.id

      const srvA = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-a',
        name: 'Alpha MCP',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/a',
        authType: 'none',
      })
      const srvB = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-b',
        name: 'Beta MCP',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/b',
        authType: 'none',
      })
      assert.equal(srvA.status, 201)
      assert.equal(srvB.status, 201)

      const pageWrap = await env.openAppPage({ lang: 'en', hash: '#/settings/agents' })
      try {
        const { page } = pageWrap
        const botRow = await findServerRow(page, 'Bot Beta')
        const mcpBtn = botRow.getByRole('button', { name: /MCP/i }).first()
        await mcpBtn.waitFor({ state: 'visible', timeout: 10_000 })
        await mcpBtn.click()

        const modal = page.getByRole('dialog').first()
        await modal.waitFor({ state: 'visible', timeout: 10_000 })
        const alphaPickerRow = modal.locator('.mcp-bot-picker-row').filter({ hasText: 'Alpha MCP' }).first()
        const betaPickerRow = modal.locator('.mcp-bot-picker-row').filter({ hasText: 'Beta MCP' }).first()
        const alphaCb = alphaPickerRow.getByRole('switch').or(alphaPickerRow.getByRole('checkbox')).first()
        const betaCb = betaPickerRow.getByRole('switch').or(betaPickerRow.getByRole('checkbox')).first()

        await alphaCb.waitFor({ state: 'visible', timeout: 10_000 })
        await Promise.all([
          page.waitForResponse((r) => r.url().includes(srvA.json.server.id) && r.request().method() === 'PUT'),
          alphaCb.click(),
        ])
        await waitFor(async () => (await alphaCb.getAttribute('aria-checked')) === 'true', 'Alpha MCP switch checked')
        await Promise.all([
          page.waitForResponse((r) => r.url().includes(srvB.json.server.id) && r.request().method() === 'PUT'),
          betaCb.click(),
        ])
        await waitFor(async () => (await betaCb.getAttribute('aria-checked')) === 'true', 'Beta MCP switch checked')
        // Unbind Alpha MCP
        await Promise.all([
          page.waitForResponse((r) => r.url().includes(srvA.json.server.id) && (r.request().method() === 'DELETE' || r.request().method() === 'PUT')),
          alphaCb.click(),
        ])
        await waitFor(async () => (await alphaCb.getAttribute('aria-checked')) === 'false', 'Alpha MCP switch unchecked')

        const botBindings = await env.http.get(`/api/v1/bots/${botId}/mcp-servers`)
        const enabledIds = botBindings.json.bindings.filter((b) => b.enabled).map((b) => b.serverId)
        assert.deepEqual(enabledIds, [srvB.json.server.id])

        // Close Overlay modal before navigating to MCP Settings
        await modal.getByRole('button', { name: /^Done$|^完成$|^Close$|^关闭$/i }).first().click()
        await modal.waitFor({ state: 'hidden', timeout: 10_000 })

        await navigateToMcpSettings(page)
        const betaRow = await findServerRow(page, 'Beta MCP')
        await betaRow.getByText(/Bot Beta|\b1\s*(?:个|Super\s+Agent|Agent|bot|bound|已绑定)/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        const betaBindings = await env.http.get(`/api/v1/mcp-servers/${srvB.json.server.id}/bindings`)
        assert.equal(betaBindings.status, 200)
        assert.ok(
          betaBindings.json.bindings.some((b) => b.agentId === botId && b.enabled === true),
          'Expected Bot Beta binding on Beta MCP',
        )
        const alphaBindings = await env.http.get(`/api/v1/mcp-servers/${srvA.json.server.id}/bindings`)
        assert.equal(alphaBindings.status, 200)
        assert.equal(
          alphaBindings.json.bindings.some((b) => b.agentId === botId && b.enabled === true),
          false,
          'Alpha MCP must have no enabled binding for Bot Beta after unbind',
        )
        assertCleanPageErrors(pageWrap, 'T1-F25-05')
      } finally {
        await pageWrap.close()
      }
    },
  })
}
