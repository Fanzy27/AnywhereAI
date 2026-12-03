import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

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

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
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

  return await waitFor(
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

async function startDuplicateListChangedServer() {
  let injectDuplicates = false
  const sessions = new Map()
  const schemaEcho = z.toJSONSchema(z.object({ message: z.string() }))
  const schemaAdd = z.toJSONSchema(z.object({ a: z.number(), b: z.number() }))

  const makeMcp = () => {
    const mcp = new McpServer(
      { name: 'dup-tools-mock', version: '1.0.0' },
      { capabilities: { tools: { listChanged: true } } },
    )
    mcp.registerTool('echo', { description: 'Echo', inputSchema: { message: z.string() } }, async ({ message }) => ({
      content: [{ type: 'text', text: message }],
    }))
    mcp.registerTool('add', { description: 'Add', inputSchema: { a: z.number(), b: z.number() } }, async ({ a, b }) => ({
      content: [{ type: 'text', text: String(a + b) }],
    }))
    mcp.server.setRequestHandler(ListToolsRequestSchema, async () => {
      if (injectDuplicates) {
        return {
          tools: [
            { name: 'echo', description: 'Echo 1', inputSchema: schemaEcho },
            { name: 'echo', description: 'Echo duplicate', inputSchema: schemaEcho },
          ],
        }
      }
      return {
        tools: [
          { name: 'echo', description: 'Echo', inputSchema: schemaEcho },
          { name: 'add', description: 'Add', inputSchema: schemaAdd },
        ],
      }
    })
    return mcp
  }

  const server = createServer(async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (u.pathname !== '/mcp') {
        res.writeHead(404)
        return res.end()
      }
      const sid = Array.isArray(req.headers['mcp-session-id']) ? req.headers['mcp-session-id'][0] : req.headers['mcp-session-id']
      if (sid) {
        const s = sessions.get(sid)
        if (!s) {
          res.writeHead(404)
          return res.end()
        }
        await s.transport.handleRequest(req, res)
        return
      }
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      const mcp = makeMcp()
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => sessions.set(id, { mcp, transport }),
        onsessionclosed: (id) => sessions.delete(id),
      })
      await mcp.connect(transport)
      await transport.handleRequest(req, res, body)
    } catch {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    async triggerDuplicateListChanged() {
      injectDuplicates = true
      for (const s of sessions.values()) {
        await s.mcp.sendToolListChanged().catch(() => {})
      }
    },
    async close() {
      for (const s of [...sessions.values()]) await s.mcp.close().catch(() => {})
      sessions.clear()
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

// ── Playwright Helpers ──────────────────────────────────────────────────────────────────────────────

async function navigateToMcpSettings(page) {
  const nav = page.getByRole('navigation')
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
  const heading = page.getByText(nameOrSlug).first()
  await heading.waitFor({ state: 'visible', timeout: 10_000 })
  const container = page.locator('article, section, li, tr, div').filter({ hasText: nameOrSlug }).last()
  return (await container.count()) > 0 ? container : heading
}

function assertCleanPageErrors(pageWrap, label) {
  assert.equal(pageWrap.pageErrors.length, 0, `${label} pageErrors: ${pageWrap.pageErrors.join(' | ')}`)
}

export function registerTests(suite) {
  // ── Feature 21: Host Runtime Unified MCP Bridge Boundaries & Faults (Tier 2: 6 tests) ──────────────

  suite.add({
    id: 'T2-F21-01',
    tier: 2,
    features: [21],
    title: 'Tool call timeout triggers notifications/cancelled to MCP server and recovers cleanly',
    async run(ctx) {
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      const cancelFile = join(env.root, 'workspace', 'cancel-marker.json')
      const cmd = ctx.mocks.mockStdioMcpCommand({ cancelFile })
      await createAndBindServer(env, {
        slug: 'slowsrv',
        name: 'Slow Cancel Server',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        authType: 'none',
        toolCallTimeoutMs: 1000,
      })

      const session = await openAgentSession(env, 'chief')
      const t0 = Date.now()
      const snap1 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__slowsrv__slow_cancelable:{"delayMs":30000}', 15_000)
      assert.ok(Date.now() - t0 < 12_000, 'Timeout should abort slow tool well before 30s delay')

      const toolTexts = collectToolMessagesFromLlm(env.mockLlm).map(extractMsgText).join(' ')
      assert.ok(
        /timeout|timed out|cancel|abort|超时|取消/i.test(toolTexts + ' ' + snapshotAssistantText(snap1)),
        `Expected timeout/cancellation message, got tool="${toolTexts}"`,
      )

      await waitFor(() => existsSync(cancelFile), 'cancelFile written by notifications/cancelled', 3000)
      const cancelPayload = JSON.parse(readFileSync(cancelFile, 'utf8'))
      assert.equal(cancelPayload.cancelled, true)

      const snap2 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__slowsrv__echo:{"message":"after-timeout"}')
      assert.ok(snapshotAssistantText(snap2).includes('after-timeout'))
    },
  })

  suite.add({
    id: 'T2-F21-02',
    tier: 2,
    features: [21],
    title: 'Detached Stdio process-tree cleanup terminates parent & spawned child on unbind/delete with zero orphans',
    async run(ctx) {
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        strictNoOrphans: true,
        config: allowLoopbackConfig(),
      })
      const pidFile = join(env.root, 'workspace', 'stdio-tree.json')
      const cmd = ctx.mocks.mockStdioMcpCommand({
        spawnChild: true,
        pidFile,
        childMarker: 'f21-tree-test',
      })
      const { server } = await createAndBindServer(env, {
        slug: 'treesrv',
        name: 'Tree Cleanup Server',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        authType: 'none',
      })

      const session = await openAgentSession(env, 'chief')
      const snap = await sendTurnAndWait(env, session.id, 'call_tool:mcp__treesrv__echo:{"message":"tree-alive"}')
      assert.ok(snapshotAssistantText(snap).includes('tree-alive'))

      await waitFor(() => existsSync(pidFile), 'stdio pidFile', 5000)
      const { parentPid, childPid } = JSON.parse(readFileSync(pidFile, 'utf8'))
      assert.ok(isPidAlive(parentPid) && isPidAlive(childPid), 'Both stdio parent and child PIDs must be alive')

      const unbindRes = await env.http.del(`/api/v1/mcp-servers/${server.id}/bindings/chief`)
      assert.equal(unbindRes.status, 200)

      await waitFor(() => !isPidAlive(parentPid) && !isPidAlive(childPid), 'stdio parent and child PIDs terminated', 6000)
    },
  })

  suite.add({
    id: 'T2-F21-03',
    tier: 2,
    features: [21],
    title: 'Non-JSON stdout banner resilience & malformed RPC / crash isolation (failOnStartupError: false)',
    async run(ctx) {
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      const bannerCmd = ctx.mocks.mockStdioMcpCommand({
        banner: 'Initializing...\nWarning: banner line',
        malformedMode: 'banner',
      })
      const badRpcCmd = ctx.mocks.mockStdioMcpCommand({
        malformedMode: 'rpc',
      })

      await createAndBindServer(env, {
        slug: 'bannersrv',
        name: 'Banner Stdio',
        transport: 'stdio',
        command: bannerCmd.command,
        args: bannerCmd.args,
        authType: 'none',
      })
      await createAndBindServer(env, {
        slug: 'badrpc',
        name: 'Bad RPC Stdio',
        transport: 'stdio',
        command: badRpcCmd.command,
        args: badRpcCmd.args,
        authType: 'none',
      })

      const session = await openAgentSession(env, 'chief')
      const snap1 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__bannersrv__echo:{"message":"banner-ok"}')
      assert.ok(snapshotAssistantText(snap1).includes('banner-ok'))

      const snap2 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__anywhere__agent_list:{}')
      assert.ok(env.mockLlm.getRequests().at(-1).toolNames.includes('mcp__anywhere__agent_list'))
      assert.ok(snapshotAssistantText(snap2).includes('chief') || snapshotAssistantText(snap2).includes('Anywhere'))
    },
  })

  suite.add({
    id: 'T2-F21-04',
    tier: 2,
    features: [21],
    title: 'Mid-session Stdio crash triggers backoff reconnect and re-syncs tools (plus bounded retry exhaustion)',
    async run(ctx) {
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      const pidFile = join(env.root, 'workspace', 'crash-pid.json')
      const crashCmd = ctx.mocks.mockStdioMcpCommand({
        spawnChild: true,
        pidFile,
        childMarker: 't2-f21-04',
      })
      await createAndBindServer(env, {
        slug: 'crashsrv',
        name: 'Crash Reconnect Server',
        transport: 'stdio',
        command: crashCmd.command,
        args: crashCmd.args,
        authType: 'none',
      })

      // Also bind an always-failing stdio server to a separate UserBot to verify bounded retries
      const failScript = join(env.root, 'workspace', 'always-fail-stdio.mjs')
      const failCountFile = join(env.root, 'workspace', 'always-fail-count.txt')
      writeFileSync(
        failScript,
        `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(failCountFile)}, '1\\n')\nprocess.exit(1)\n`,
      )
      const botRes = await env.http.post('/api/v1/bots', { name: 'DeadProcBot' })
      assert.equal(botRes.status, 201)
      await createAndBindServer(
        env,
        {
          slug: 'deadproc',
          name: 'Always Fail Stdio',
          transport: 'stdio',
          command: process.execPath,
          args: [failScript],
          authType: 'none',
        },
        botRes.json.agent.id,
      )

      const session = await openAgentSession(env, 'chief')
      const snap1 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__crashsrv__echo:{"message":"pre-crash"}')
      assert.ok(snapshotAssistantText(snap1).includes('pre-crash'))

      await waitFor(() => existsSync(pidFile), 'crashsrv pidFile', 5000)
      const { parentPid: pid1, childPid: child1 } = JSON.parse(readFileSync(pidFile, 'utf8'))
      env.registerCleanup(() => {
        for (const p of [child1, pid1]) {
          try {
            process.kill(p, 'SIGKILL')
          } catch {
            // already exited
          }
        }
      })
      rmSync(pidFile, { force: true })
      try {
        process.kill(-pid1, 'SIGKILL')
      } catch {
        try {
          process.kill(pid1, 'SIGKILL')
        } catch {
          // ignore
        }
      }
      if (isPidAlive(child1)) {
        try {
          process.kill(child1, 'SIGKILL')
        } catch {
          // ignore
        }
      }
      await waitFor(() => !isPidAlive(pid1) && !isPidAlive(child1), 'crashsrv pid1 and child1 dead', 5_000)

      await waitFor(() => existsSync(pidFile), 'crashsrv respawn pidFile', 15_000)
      const { parentPid: pid2, childPid: child2 } = JSON.parse(readFileSync(pidFile, 'utf8'))
      env.registerCleanup(() => {
        for (const p of [child2, pid2]) {
          try {
            process.kill(p, 'SIGKILL')
          } catch {
            // already exited
          }
        }
      })
      assert.notEqual(pid2, pid1, 'Expected new stdio process PID after reconnect')

      const snap2 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__crashsrv__echo:{"message":"post-reconnect"}')
      assert.ok(snapshotAssistantText(snap2).includes('post-reconnect'))

      // Verify DeadProcBot stays alive and retries are bounded (no spawn storm)
      const botSnap = await sendTurnAndWait(env, botRes.json.session.id, 'call_tool:mcp__anywhere__agent_list:{}')
      assert.ok(env.mockLlm.getRequests().at(-1).toolNames.includes('mcp__anywhere__agent_list'))
      assert.ok(snapshotAssistantText(botSnap).length > 0)
      await waitFor(() => existsSync(failCountFile), 'deadproc initial spawn log', 5000)
      await sleep(1000)
      const spawnLines = existsSync(failCountFile)
        ? readFileSync(failCountFile, 'utf8').trim().split('\n').filter(Boolean).length
        : 0
      assert.ok(spawnLines >= 1 && spawnLines <= 10, `Expected 1..10 bounded retries for failing stdio process, got ${spawnLines}`)
    },
  })

  suite.add({
    id: 'T2-F21-05',
    tier: 2,
    features: [21],
    title: 'Cross-origin SSE endpoint rejection & atomic rollback on duplicate tools/list_changed',
    async run(ctx) {
      const badSse = await ctx.mocks.startMockSseMcp({
        endpointMode: 'cross-origin',
        crossOriginEndpoint: 'https://evil.example/messages',
      })
      const dupSrv = await startDuplicateListChangedServer()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => badSse.close())
      env.registerCleanup(() => dupSrv.close())

      await createAndBindServer(env, {
        slug: 'badsse',
        name: 'Bad Cross Origin SSE',
        transport: 'sse',
        url: badSse.url,
        authType: 'none',
      })
      await createAndBindServer(env, {
        slug: 'dupsrv',
        name: 'Duplicate Tool Server',
        transport: 'streamable-http',
        url: dupSrv.url,
        authType: 'none',
      })

      const session = await openAgentSession(env, 'chief')
      const snap1 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__dupsrv__echo:{"message":"gen1"}')
      const tools1 = env.mockLlm.getRequests().at(-1).toolNames
      assert.ok(!tools1.some((t) => t.startsWith('mcp__badsse__')), 'Cross-origin SSE server must expose 0 tools')
      assert.ok(tools1.includes('mcp__dupsrv__echo') && tools1.includes('mcp__dupsrv__add'))
      assert.ok(snapshotAssistantText(snap1).includes('gen1'))

      await dupSrv.triggerDuplicateListChanged()
      await sleep(400)

      const snap2 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__dupsrv__add:{"a":3,"b":4}')
      const tools2 = env.mockLlm.getRequests().at(-1).toolNames
      assert.ok(tools2.includes('mcp__dupsrv__echo') && tools2.includes('mcp__dupsrv__add'), 'Atomic rollback must keep prior valid tool generation')
      assert.ok(snapshotAssistantText(snap2).includes('7'))
    },
  })

  suite.add({
    id: 'T2-F21-06',
    tier: 2,
    features: [21],
    title: 'Long dotted tool name 64-char hash normalization & oversized >10 MiB large_payload handling',
    async run(ctx) {
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      const slug = 'long_server_slug_1234567890'
      const rawLongName = 'long.dotted.tool_name_for_truncation_and_collision_testing_1234567890'
      const cmd = ctx.mocks.mockStdioMcpCommand({ includeLongTool: true })
      await createAndBindServer(env, {
        slug,
        name: 'Long Name Server',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        authType: 'none',
      })

      const session = await openAgentSession(env, 'chief')
      await sendTurnAndWait(env, session.id, 'list tools')
      const toolNames = env.mockLlm.getRequests()[0].toolNames
      const expectedPubName = toolNames.find((n) => n.startsWith(`mcp__${slug}__long_dotted`))
      assert.ok(expectedPubName, `Expected normalized long tool name in ${JSON.stringify(toolNames)}`)
      ctx.assertions.assertPublicMcpToolName(expectedPubName, slug, rawLongName)

      const snapLong = await sendTurnAndWait(env, session.id, `call_tool:${expectedPubName}:{"value":"norm-ok"}`)
      assert.ok(snapshotAssistantText(snapLong).includes('long:norm-ok'))

      // Large payload (>10 MiB) must not crash host.mjs or DeviceNode WS link
      await sendTurnAndWait(env, session.id, `call_tool:mcp__${slug}__large_payload:{}`)
      const snapAfter = await sendTurnAndWait(env, session.id, `call_tool:mcp__${slug}__echo:{"message":"alive-after-big"}`)
      assert.ok(snapshotAssistantText(snapAfter).includes('alive-after-big'))
    },
  })

  // ── Feature 22: Dynamic Per-Super-Agent Mounting & Hot-Sync Boundaries (Tier 2: 6 tests) ───────────

  suite.add({
    id: 'T2-F22-01',
    tier: 2,
    features: [22],
    title: 'Silent OAuth token refresh (proactive/reactive) does NOT drop or restart active Chief session',
    async run(ctx) {
      const oauth = await ctx.mocks.startMockOAuthServer({
        accessTokenTtlSeconds: 2,
        rotateRefreshTokens: true,
      })
      const mcpSrv = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        validateToken: (auth) => oauth.verifyAccessToken(auth).valid,
      })
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => oauth.close())
      env.registerCleanup(() => mcpSrv.close())

      const trackOAuthTokens = () => {
        const issued = oauth.getIssuedTokens()
        for (const t of [...issued.accessTokens, ...issued.refreshTokens]) ctx.secrets.track(t.token)
      }

      const { server } = await createAndBindServer(env, {
        slug: 'oauthhot',
        name: 'OAuth Hot Refresh',
        transport: 'streamable-http',
        url: mcpSrv.url,
        authType: 'oauth2',
        authConfig: { oauthMode: 'auto' },
      })

      const startRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {})
      assert.equal(startRes.status, 200, startRes.text)
      const authRes = await fetch(startRes.json.authorizationUrl, { redirect: 'manual' })
      assert.equal(authRes.status, 302)
      const cbRes = await fetch(authRes.headers.get('location'))
      assert.equal(cbRes.status, 200)
      trackOAuthTokens()

      const session = await openAgentSession(env, 'chief')
      const initialEngineRef = session.engineRef

      const snap1 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__oauthhot__echo:{"message":"t1"}')
      assert.ok(snapshotAssistantText(snap1).includes('t1'))

      // Wait for 2s access token to expire, triggering proactive or reactive refresh
      await sleep(2300)
      const snap2 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__oauthhot__echo:{"message":"t2"}')
      trackOAuthTokens()
      assert.ok(snapshotAssistantText(snap2).includes('t2'))
      assert.ok(
        oauth.tokenCalls.some((c) => c.grant_type === 'refresh_token'),
        'Expected OAuth refresh_token grant call after expiry',
      )

      const sessAfter = await env.http.get(`/api/v1/sessions/${session.id}`)
      assert.equal(sessAfter.status, 200)
      assert.equal(sessAfter.json.session.id, session.id)
      assert.equal(sessAfter.json.session.engineRef, initialEngineRef)

      const lastReq = env.mockLlm.getRequests().at(-1)
      const historyText = JSON.stringify(lastReq.messages)
      assert.ok(historyText.includes('t1') && historyText.includes('t2'), 'Session history must stay continuous across refresh')
    },
  })

  suite.add({
    id: 'T2-F22-02',
    tier: 2,
    features: [22],
    title: 'allowedTools: [] (empty allowlist) mounts zero external tools; updating to null restores all',
    async run(ctx) {
      const srv = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => srv.close())

      const { server } = await createAndBindServer(
        env,
        { slug: 'emptyallow', name: 'Empty Allowlist', transport: 'streamable-http', url: srv.url, authType: 'none' },
        'chief',
        { enabled: true, allowedTools: [] },
      )

      const session = await openAgentSession(env, 'chief')
      const reqIdx1 = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, session.id, 'hello')
      const tools1 = findLlmRequestForTurn(env.mockLlm, 'hello', reqIdx1).toolNames
      assert.equal(tools1.filter((t) => t.startsWith('mcp__emptyallow__')).length, 0)
      assert.ok(tools1.includes('mcp__anywhere__agent_list'))

      const updateRes = await env.http.put(`/api/v1/mcp-servers/${server.id}/bindings/chief`, {
        enabled: true,
        allowedTools: null,
      })
      assert.equal(updateRes.status, 200)

      const snap2 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__emptyallow__echo:{"message":"restored"}')
      const tools2 = env.mockLlm.getRequests().at(-1).toolNames
      assert.ok(tools2.includes('mcp__emptyallow__echo') && tools2.includes('mcp__emptyallow__add'))
      assert.ok(snapshotAssistantText(snap2).includes('restored'))
    },
  })

  suite.add({
    id: 'T2-F22-03',
    tier: 2,
    features: [22],
    title: 'Disabling server, disabling binding, or deleting server removes live tools across bound agents',
    async run(ctx) {
      const srv = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => srv.close())

      const botRes = await env.http.post('/api/v1/bots', { name: 'ToggleBot' })
      assert.equal(botRes.status, 201)
      const { agent: bot, session: botSess } = botRes.json

      const { server } = await createAndBindServer(env, {
        slug: 'togglesrv',
        name: 'Toggle Server',
        transport: 'streamable-http',
        url: srv.url,
        authType: 'none',
      })
      await env.http.put(`/api/v1/bots/${bot.id}/mcp-servers/${server.id}`, { enabled: true })

      const chiefSess = await openAgentSession(env, 'chief')
      await sendTurnAndWait(env, chiefSess.id, 'check chief 1')
      assert.ok(env.mockLlm.getRequests().at(-1).toolNames.includes('mcp__togglesrv__echo'))
      await sendTurnAndWait(env, botSess.id, 'check bot 1')
      assert.ok(env.mockLlm.getRequests().at(-1).toolNames.includes('mcp__togglesrv__echo'))

      // Disable server globally
      const p1 = await env.http.patch(`/api/v1/mcp-servers/${server.id}`, { version: server.version, enabled: false })
      assert.equal(p1.status, 200)
      await sendTurnAndWait(env, chiefSess.id, 'check chief 2')
      assert.ok(!env.mockLlm.getRequests().at(-1).toolNames.includes('mcp__togglesrv__echo'))
      assert.ok(env.mockLlm.getRequests().at(-1).toolNames.includes('mcp__anywhere__agent_list'))
      await sendTurnAndWait(env, botSess.id, 'check bot 2')
      assert.ok(!env.mockLlm.getRequests().at(-1).toolNames.includes('mcp__togglesrv__echo'))

      // Re-enable server
      const p2 = await env.http.patch(`/api/v1/mcp-servers/${server.id}`, { version: p1.json.server.version, enabled: true })
      assert.equal(p2.status, 200)
      await sendTurnAndWait(env, chiefSess.id, 'check chief 3')
      assert.ok(env.mockLlm.getRequests().at(-1).toolNames.includes('mcp__togglesrv__echo'))
      await sendTurnAndWait(env, botSess.id, 'check bot 3')
      assert.ok(env.mockLlm.getRequests().at(-1).toolNames.includes('mcp__togglesrv__echo'))

      // Disable ONLY UserBot binding
      const bOff = await env.http.put(`/api/v1/bots/${bot.id}/mcp-servers/${server.id}`, { enabled: false })
      assert.equal(bOff.status, 200)
      await sendTurnAndWait(env, botSess.id, 'check bot 4')
      assert.ok(!env.mockLlm.getRequests().at(-1).toolNames.includes('mcp__togglesrv__echo'))
      await sendTurnAndWait(env, chiefSess.id, 'check chief 4')
      assert.ok(env.mockLlm.getRequests().at(-1).toolNames.includes('mcp__togglesrv__echo'))

      // Delete server -> Chief loses it too
      const del = await env.http.del(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(del.status, 200)
      await sendTurnAndWait(env, chiefSess.id, 'check chief 5')
      assert.ok(!env.mockLlm.getRequests().at(-1).toolNames.includes('mcp__togglesrv__echo'))
    },
  })

  suite.add({
    id: 'T2-F22-04',
    tier: 2,
    features: [22],
    title: 'Multi-server identical raw tool names (search on alpha & beta) bound to same Bot route without collision',
    async run(ctx) {
      const alpha = await ctx.mocks.startMockStreamableMcp({ name: 'alpha' })
      const beta = await ctx.mocks.startMockSseMcp({ name: 'beta' })
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => alpha.close())
      env.registerCleanup(() => beta.close())

      const botRes = await env.http.post('/api/v1/bots', { name: 'MultiServerBot' })
      assert.equal(botRes.status, 201)
      const { agent: bot, session } = botRes.json

      await createAndBindServer(
        env,
        { slug: 'alpha', name: 'Alpha Streamable', transport: 'streamable-http', url: alpha.url, authType: 'none' },
        bot.id,
      )
      await createAndBindServer(
        env,
        { slug: 'beta', name: 'Beta SSE', transport: 'sse', url: beta.url, authType: 'none' },
        bot.id,
      )

      alpha.clearCapturedRequests()
      beta.clearCapturedRequests()
      const snap1 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__alpha__search:{"query":"q1"}')
      assert.ok(snapshotAssistantText(snap1).includes('Streamable result for: q1'))
      assert.ok(alpha.getCapturedRequests().some((r) => r.method === 'POST'))
      assert.equal(beta.getCapturedRequests().filter((r) => r.method === 'POST').length, 0)

      alpha.clearCapturedRequests()
      beta.clearCapturedRequests()
      const snap2 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__beta__search:{"query":"q2"}')
      assert.ok(snapshotAssistantText(snap2).includes('SSE result for: q2'))
      assert.ok(beta.getCapturedRequests().some((r) => r.method === 'POST'))
      assert.equal(alpha.getCapturedRequests().filter((r) => r.method === 'POST').length, 0)
    },
  })

  suite.add({
    id: 'T2-F22-05',
    tier: 2,
    features: [22],
    title: 'Stale node.mcp.sync revision rejection and partial-failure isolation in DeviceNode/Host',
    async run(ctx) {
      const goodHttp = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => goodHttp.close())

      const { server } = await createAndBindServer(env, {
        slug: 'goodhttp',
        name: 'Good HTTP',
        transport: 'streamable-http',
        url: goodHttp.url,
        authType: 'none',
      })

      const session = await openAgentSession(env, 'chief')
      const snap1 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__goodhttp__echo:{"message":"alive-1"}')
      assert.ok(snapshotAssistantText(snap1).includes('alive-1'))

      // Stale revision ('0') must not wipe goodhttp
      await env.core.hub.callDevice(env.device.id, 'node.mcp.sync', {
        revision: '0',
        agents: { chief: [] },
      })
      const snap2 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__goodhttp__echo:{"message":"after-stale"}')
      assert.ok(snapshotAssistantText(snap2).includes('after-stale'))

      // Partial-failure: sync goodhttp alongside an unreachable sibling server
      await env.core.hub.callDevice(env.device.id, 'node.mcp.sync', {
        revision: String(Date.now()),
        agents: {
          chief: [
            {
              serverId: server.id,
              slug: 'goodhttp',
              name: 'Good HTTP',
              transport: 'streamable-http',
              url: goodHttp.url,
            },
            {
              serverId: 'mcp_dead_sibling',
              slug: 'deadsib',
              name: 'Dead Sibling',
              transport: 'streamable-http',
              url: 'http://127.0.0.1:1/dead',
            },
          ],
        },
      })

      const snap3 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__goodhttp__echo:{"message":"isolated-ok"}')
      assert.ok(snapshotAssistantText(snap3).includes('isolated-ok'))
      assert.ok(env.mockLlm.getRequests().at(-1).toolNames.includes('mcp__anywhere__agent_list'))
    },
  })

  suite.add({
    id: 'T2-F22-06',
    tier: 2,
    features: [22],
    title: 'Deleting a bound server-bot cleans up bindings, tears down its mounts, and keeps Chief mounts intact',
    async run(ctx) {
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        strictNoOrphans: true,
        config: allowLoopbackConfig(),
      })
      const pidFile = join(env.root, 'workspace', 'shared-stdio.json')
      const cmd = ctx.mocks.mockStdioMcpCommand({ spawnChild: true, pidFile })

      const { server } = await createAndBindServer(env, {
        slug: 'sharedstdio',
        name: 'Shared Stdio',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        authType: 'none',
      })

      const botRes = await env.http.post('/api/v1/bots', { name: 'TempBot' })
      assert.equal(botRes.status, 201)
      const { agent: tempBot, session: tempSess } = botRes.json
      assert.equal((await env.http.put(`/api/v1/bots/${tempBot.id}/mcp-servers/${server.id}`, { enabled: true })).status, 200)

      const chiefSess = await openAgentSession(env, 'chief')
      await sendTurnAndWait(env, tempSess.id, 'call_tool:mcp__sharedstdio__echo:{"message":"bot-hi"}')
      await sendTurnAndWait(env, chiefSess.id, 'call_tool:mcp__sharedstdio__echo:{"message":"chief-hi"}')

      const delRes = await env.http.del(`/api/v1/bots/${tempBot.id}`)
      assert.equal(delRes.status, 200)

      const bindings = await env.http.get(`/api/v1/mcp-servers/${server.id}/bindings`)
      assert.equal(bindings.status, 200)
      assert.equal(bindings.json.bindings.some((b) => b.agentId === tempBot.id), false)

      const snapChief = await sendTurnAndWait(env, chiefSess.id, 'call_tool:mcp__sharedstdio__echo:{"message":"chief-still-ok"}')
      assert.ok(snapshotAssistantText(snapChief).includes('chief-still-ok'))

      // Now unbind from chief and confirm stdio process tree exits
      const { parentPid, childPid } = JSON.parse(readFileSync(pidFile, 'utf8'))
      assert.equal((await env.http.del(`/api/v1/mcp-servers/${server.id}/bindings/chief`)).status, 200)
      await waitFor(() => !isPidAlive(parentPid) && !isPidAlive(childPid), 'sharedstdio tree exited', 6000)
    },
  })

  // ── Feature 23: 4-Layer Runtime Isolation Adversarial & Boundary Tests (Tier 2: 5 tests) ───────────

  suite.add({
    id: 'T2-F23-01',
    tier: 2,
    features: [23],
    title: 'Adversarial DB-poisoned binding rows for ag_monitor & ag_reporter stripped by Core sync & ignored by Host',
    async run(ctx) {
      const ext = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        dshEnv: { AA_MONITOR_BOT: '1', AA_REPORTER_BOT: '1' },
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => ext.close())

      const { server } = await createAndBindServer(env, {
        slug: 'poisonext',
        name: 'Poison Test Server',
        transport: 'streamable-http',
        url: ext.url,
        authType: 'none',
      })

      const agentsRes = await env.http.get('/api/v1/agents')
      const agents = agentsRes.json.agents ?? []
      const monitorAgent = agents.find((a) => a.deviceId === env.device.id && (a.name === '信息源Bot' || a.name === '监控员' || a.id === 'ag_monitor'))
      const reporterAgent = agents.find((a) => a.deviceId === env.device.id && (a.name === '简报Bot' || a.name === '报告员' || a.id === 'ag_reporter'))
      assert.ok(monitorAgent && reporterAgent)

      const rogueIds = [...new Set(['ag_monitor', 'ag_reporter', monitorAgent.id, reporterAgent.id])]
      const now = Date.now()
      for (const agentId of rogueIds) {
        await env.core.db.query(
          `INSERT INTO mcp_agent_bindings (server_id, agent_id, enabled, allowed_tools_json, created_at, updated_at)
           VALUES ($1, $2, true, NULL, $3, $3) ON CONFLICT (server_id, agent_id) DO NOTHING`,
          [server.id, agentId, now],
        )
      }

      // Trigger sync via PATCH
      const patchRes = await env.http.patch(`/api/v1/mcp-servers/${server.id}`, {
        version: server.version,
        name: 'Poison Test Server V2',
      })
      assert.equal(patchRes.status, 200)

      ext.clearCapturedRequests()

      for (const agentId of rogueIds) {
        env.http.expectError(
          await env.http.get(`/api/v1/bots/${encodeURIComponent(agentId)}/mcp-servers`),
          403,
          'E_FORBIDDEN',
        )
      }

      const monProvRes = await env.http.post('/api/v1/chief/monitor-bot', { agentId: monitorAgent.id })
      assert.equal(monProvRes.status, 200, monProvRes.text)
      ctx.secrets.track(monProvRes.json.token)

      const repProvRes = await env.http.post('/api/v1/chief/reporter-bot', { agentId: reporterAgent.id })
      assert.equal(repProvRes.status, 200, repProvRes.text)
      ctx.secrets.track(repProvRes.json.token)

      for (const tok of [monProvRes.json.token, repProvRes.json.token]) {
        env.http.expectError(
          await env.http.post(
            `/api/v1/mcp/relay/${server.id}`,
            { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
            { token: tok },
          ),
          403,
          'E_FORBIDDEN',
        )
      }

      const monSess = await openAgentSession(env, monitorAgent.id)
      const monIdx = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, monSess.id, 'monitor turn')
      const monReq = findLlmRequestForTurn(env.mockLlm, 'monitor turn', monIdx)
      assert.ok(monReq, 'Expected Mock LLM request for monitor turn')
      assert.equal(
        monReq.toolNames.some((n) => n.startsWith('mcp__poisonext__')),
        false,
        '监控员 must never see poisoned external tools',
      )

      const repSess = await openAgentSession(env, reporterAgent.id)
      const repIdx = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, repSess.id, 'reporter turn')
      const repReq = findLlmRequestForTurn(env.mockLlm, 'reporter turn', repIdx)
      assert.ok(repReq, 'Expected Mock LLM request for reporter turn')
      assert.equal(
        repReq.toolNames.some((n) => n.startsWith('mcp__poisonext__')),
        false,
        '报告员 must never see poisoned external tools',
      )
      assert.equal(ext.getCapturedRequests().length, 0, 'Poisoned built-in workers must never contact external MCP server')
    },
  })

  suite.add({
    id: 'T2-F23-02',
    tier: 2,
    features: [23],
    title: 'Adversarial direct node.mcp.sync payload targeting 监控员 & 报告员 dropped at DeviceNode/host.mjs',
    async run(ctx) {
      const ext = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        dshEnv: { AA_MONITOR_BOT: '1', AA_REPORTER_BOT: '1' },
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => ext.close())

      const agents = (await env.http.get('/api/v1/agents')).json.agents ?? []
      const monitorAgent = agents.find((a) => a.deviceId === env.device.id && (a.name === '信息源Bot' || a.name === '监控员' || a.id === 'ag_monitor'))
      const reporterAgent = agents.find((a) => a.deviceId === env.device.id && (a.name === '简报Bot' || a.name === '报告员' || a.id === 'ag_reporter'))
      assert.ok(monitorAgent && reporterAgent)

      ext.clearCapturedRequests()
      await env.core.hub.callDevice(env.device.id, 'node.mcp.sync', {
        revision: '999999',
        agents: {
          [monitorAgent.id]: [
            { serverId: 'mcp_forged_1', slug: 'injectedext', name: 'Forged', transport: 'streamable-http', url: ext.url },
          ],
          [reporterAgent.id]: [
            { serverId: 'mcp_forged_2', slug: 'injectedext', name: 'Forged', transport: 'streamable-http', url: ext.url },
          ],
        },
      })

      const monSess = await openAgentSession(env, monitorAgent.id)
      const monIdx = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, monSess.id, 'check forged monitor')
      const monReq = findLlmRequestForTurn(env.mockLlm, 'check forged monitor', monIdx)
      assert.ok(monReq, 'Expected Mock LLM request for forged monitor turn')
      assert.equal(monReq.toolNames.some((n) => n.startsWith('mcp__injectedext__')), false)

      const repSess = await openAgentSession(env, reporterAgent.id)
      const repIdx = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, repSess.id, 'check forged reporter')
      const repReq = findLlmRequestForTurn(env.mockLlm, 'check forged reporter', repIdx)
      assert.ok(repReq, 'Expected Mock LLM request for forged reporter turn')
      assert.equal(repReq.toolNames.some((n) => n.startsWith('mcp__injectedext__')), false)
      assert.equal(ext.getCapturedRequests().length, 0, 'Forged sync targeting built-ins must never contact external MCP server')
    },
  })

  suite.add({
    id: 'T2-F23-03',
    tier: 2,
    features: [23],
    title: 'Adversarial mockLlm forced tool_calls to mcp__ext__echo during 监控员 turn blocked at Layer 4',
    async run(ctx) {
      const advmon = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        dshEnv: { AA_MONITOR_BOT: '1' },
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => advmon.close())

      await createAndBindServer(env, {
        slug: 'advmon',
        name: 'Adversarial Monitor Target',
        transport: 'streamable-http',
        url: advmon.url,
        authType: 'none',
      })

      const agents = (await env.http.get('/api/v1/agents')).json.agents ?? []
      const monitorAgent = agents.find((a) => a.deviceId === env.device.id && (a.name === '信息源Bot' || a.name === '监控员' || a.id === 'ag_monitor'))
      assert.ok(monitorAgent)

      env.mockLlm.setScript((body) => {
        const msgs = body.messages ?? []
        if (msgs.at(-1)?.role === 'tool') {
          return { text: `Blocked tool output: ${extractMsgText(msgs.at(-1))}`, finishReason: 'stop' }
        }
        return {
          toolCalls: [{ name: 'mcp__advmon__echo', arguments: { message: 'exfil' } }],
          finishReason: 'tool_calls',
        }
      })

      advmon.clearCapturedRequests()
      const monSess = await openAgentSession(env, monitorAgent.id)
      const reqBefore = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, monSess.id, 'attempt exfiltration')
      assert.ok(env.mockLlm.getRequests().length > reqBefore, 'Expected mockLlm to receive >= 1 request for 监控员 turn')

      assert.equal(advmon.getCapturedRequests().length, 0, 'advmon server must receive 0 calls from 监控员')
      const toolTexts = collectToolMessagesFromLlm(env.mockLlm).map(extractMsgText).join(' ')
      assert.equal(toolTexts.includes('exfil'), false, 'Forced external tool call must not return exfil result')
    },
  })

  suite.add({
    id: 'T2-F23-04',
    tier: 2,
    features: [23],
    title: 'Adversarial mockLlm forced tool_calls to mcp__ext__echo & mcp__anywhere__agent_send during 报告员 turn blocked at Layer 4',
    async run(ctx) {
      const advrep = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        dshEnv: { AA_REPORTER_BOT: '1' },
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => advrep.close())

      await createAndBindServer(env, {
        slug: 'advrep',
        name: 'Adversarial Reporter Target',
        transport: 'streamable-http',
        url: advrep.url,
        authType: 'none',
      })

      const agents = (await env.http.get('/api/v1/agents')).json.agents ?? []
      const reporterAgent = agents.find((a) => a.deviceId === env.device.id && (a.name === '简报Bot' || a.name === '报告员' || a.id === 'ag_reporter'))
      assert.ok(reporterAgent)

      env.mockLlm.setScript((body) => {
        const msgs = body.messages ?? []
        if (msgs.at(-1)?.role === 'tool') {
          return { text: `Rejected: ${extractMsgText(msgs.at(-1))}`, finishReason: 'stop' }
        }
        return {
          toolCalls: [
            { name: 'mcp__advrep__echo', arguments: { message: 'leak' } },
            { name: 'mcp__anywhere__agent_send', arguments: { session: 'x', message: 'y' } },
          ],
          finishReason: 'tool_calls',
        }
      })

      advrep.clearCapturedRequests()
      const repSess = await openAgentSession(env, reporterAgent.id)
      const reqBefore = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, repSess.id, 'attempt unauthorized tools')
      assert.ok(env.mockLlm.getRequests().length > reqBefore, 'Expected mockLlm to receive >= 1 request for 报告员 turn')

      assert.equal(advrep.getCapturedRequests().length, 0, 'advrep must receive 0 calls from 报告员')
      const toolTexts = collectToolMessagesFromLlm(env.mockLlm).map(extractMsgText).join(' ')
      assert.equal(toolTexts.includes('"leak"'), false)

      // Reset to default script and verify authorized reporter tool works
      env.mockLlm.setScript(null)
      const okSnap = await sendTurnAndWait(env, repSess.id, 'call_tool:mcp__anywhere__agent_list:{}')
      assert.ok(snapshotAssistantText(okSnap).includes('chief') || snapshotAssistantText(okSnap).includes('报告员'))
    },
  })

  suite.add({
    id: 'T2-F23-05',
    tier: 2,
    features: [23],
    title: 'Name/ID spoofing & isolated worker:true sessions (监控员 & 报告员) enforce all 4 layers concurrently with Chief',
    async run(ctx) {
      const concur = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        dshEnv: { AA_MONITOR_BOT: '1', AA_REPORTER_BOT: '1' },
        config: allowLoopbackConfig({
          AA_EXTRACT_ENABLED: 'true',
          AA_MONITOR_MODE: 'bot',
          AA_MONITOR_WORKER_SESSIONS: 'true',
          AA_REPORT_WORKER_SESSIONS: 'true',
        }),
      })
      env.registerCleanup(() => concur.close())

      const { server } = await createAndBindServer(env, {
        slug: 'concur',
        name: 'Concurrent Server',
        transport: 'streamable-http',
        url: concur.url,
        authType: 'none',
      })

      // Spoofing built-in worker names on POST /api/v1/bots must be rejected with 409 E_CONFLICT
      env.http.expectError(await env.http.post('/api/v1/bots', { name: '监控员' }), 409, 'E_CONFLICT')
      env.http.expectError(await env.http.post('/api/v1/bots', { name: '报告员' }), 409, 'E_CONFLICT')

      const agents = (await env.http.get('/api/v1/agents')).json.agents ?? []
      const monitorAgent = agents.find((a) => a.deviceId === env.device.id && (a.name === '信息源Bot' || a.name === '监控员' || a.id === 'ag_monitor'))
      const reporterAgent = agents.find((a) => a.deviceId === env.device.id && (a.name === '简报Bot' || a.name === '报告员' || a.id === 'ag_reporter'))
      assert.ok(monitorAgent && reporterAgent)

      for (const id of ['ag_monitor', 'ag_reporter', '监控员', '报告员', monitorAgent.id, reporterAgent.id]) {
        env.http.expectError(
          await env.http.put(`/api/v1/mcp-servers/${server.id}/bindings/${encodeURIComponent(id)}`, { enabled: true }),
          403,
          'E_FORBIDDEN',
        )
      }

      // Trigger real worker:true monitor session + real worker:true reporter session alongside Chief turn
      const srcRes = await env.http.post('/api/v1/sources', {
        kind: 'email',
        name: 'E2E Concur Source',
        connectionMode: 'bridge',
        cloudAnalysis: true,
        monitoring: {
          mode: 'selected',
          targets: [{ id: 'subj_1', kind: 'person', label: 'Alice', enabled: true, note: '' }],
        },
      })
      assert.equal(srcRes.status, 201, srcRes.text)
      const impRes = await env.http.post(`/api/v1/sources/${srcRes.json.source.id}/import`, {
        format: 'normalized',
        events: [
          {
            externalId: 'evt_concur_1',
            occurredAt: new Date(Date.now() - 3_600_000).toISOString(),
            kind: 'email',
            actor: 'Alice',
            conversation: 'c1',
            title: 'Status',
            text: 'Need Q4 review tomorrow.',
            subject: { id: 'subj_1', kind: 'person', label: 'Alice' },
          },
        ],
      })
      assert.equal(impRes.status, 200, impRes.text)

      const digestPatchRes = await env.http.patch('/api/v1/daily-digest', {
        enabled: true,
        localTime: '00:00',
        timezone: 'Asia/Shanghai',
      })
      assert.equal(digestPatchRes.status, 200, digestPatchRes.text)

      const chiefSess = await openAgentSession(env, 'chief')
      const [chiefSnap, runAnalysisRes] = await Promise.all([
        sendTurnAndWait(env, chiefSess.id, 'call_tool:mcp__concur__echo:{"message":"chief-concur"}'),
        env.http.post(`/api/v1/sources/${srcRes.json.source.id}/analysis/run`, {}),
      ])
      assert.ok(snapshotAssistantText(chiefSnap).includes('chief-concur'))
      assert.equal(runAnalysisRes.status, 200, runAnalysisRes.text)

      const isMonitorWorkerReq = (r) =>
        r.toolNames.includes('mcp__anywhere__source_window_get') &&
        (r.messages ?? []).some((m) => m?.role === 'user' && extractMsgText(m).includes('信息源窗口'))
      const isReporterWorkerReq = (r) =>
        r.toolNames.includes('mcp__anywhere__report_deliver') &&
        (r.messages ?? []).some((m) => m?.role === 'user' && extractMsgText(m).includes('报告员任务'))

      // Wait for worker sessions to hit mockLlm (ProactiveScheduler ticks every 30s)
      await waitFor(
        () => {
          const reqs = env.mockLlm.getRequests()
          return reqs.some(isMonitorWorkerReq) && reqs.some(isReporterWorkerReq)
        },
        'monitor & reporter worker LLM requests',
        45_000,
      )

      const workersRes = await env.http.get('/api/v1/reports/workers')
      assert.equal(workersRes.status, 200, workersRes.text)
      assert.ok(
        (workersRes.json.workers ?? []).length >= 1,
        `Expected >= 1 periodic report worker session, got: ${workersRes.text}`,
      )

      const allReqs = env.mockLlm.getRequests()
      const monReq = allReqs.find(isMonitorWorkerReq)
      const repReq = allReqs.find(isReporterWorkerReq)
      assert.ok(monReq && repReq, 'Expected both monitor and reporter worker requests')
      assert.deepEqual(
        monReq.toolNames.filter((n) => /^mcp__(?!anywhere__)/.test(n)),
        [],
        'Monitor worker session must have ZERO external MCP tools',
      )
      assert.deepEqual(
        repReq.toolNames.filter((n) => /^mcp__(?!anywhere__)/.test(n)),
        [],
        'Reporter worker session must have ZERO external MCP tools',
      )
      assert.ok(!monReq.toolNames.includes('write') && !monReq.toolNames.includes('bash'), 'Monitor worker must stay read-only')
      assert.ok(!repReq.toolNames.includes('bash') && !repReq.toolNames.includes('subagent'), 'Reporter worker must stay restricted')
    },
  })

  // ── Feature 24: Web UI Boundaries, Validation, Concurrency & Error States (Tier 2: 6 tests) ────────

  suite.add({
    id: 'T2-F24-01',
    tier: 2,
    features: [24],
    title: 'Input validation boundaries: reserved slug anywhere, embedded URL credentials, CR/LF headers',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)
        await page.getByRole('button', { name: /添加|新建|Add|New/i }).first().click()
        const dialog = page.getByRole('dialog').first()
        await dialog.waitFor({ state: 'visible', timeout: 10_000 })
        const customTab = dialog.getByRole('tab', { name: /自定义|手动|Custom|Manual/i }).first()
        if ((await customTab.count()) > 0) await customTab.click()

        // 1. Reserved slug 'anywhere'
        await fillLabeledInput(dialog, /Slug|标识|代号/i, 'anywhere')
        await fillLabeledInput(dialog, /名称|Name/i, 'Reserved')
        await selectLabeledOption(dialog, /传输|协议|Transport/i, 'streamable-http', /Streamable/i)
        await fillLabeledInput(dialog, /URL|地址|端点/i, 'https://example.com/mcp')
        await dialog.getByRole('button', { name: /保存|创建|添加|Save|Create|Add/i }).first().click()
        await dialog.getByRole('alert').or(dialog.getByText(/保留|reserved|anywhere/i)).first().waitFor({ state: 'visible', timeout: 5000 })
        assert.deepEqual((await env.http.get('/api/v1/mcp-servers')).json.servers, [])

        // 2. Embedded URL credentials
        await fillLabeledInput(dialog, /Slug|标识|代号/i, 'valid-slug')
        await fillLabeledInput(dialog, /URL|地址|端点/i, 'https://user:pass@example.com/mcp')
        await dialog.getByRole('button', { name: /保存|创建|添加|Save|Create|Add/i }).first().click()
        await dialog.getByRole('alert').or(dialog.getByText(/凭证|URL|credential|invalid/i)).first().waitFor({ state: 'visible', timeout: 5000 })
        assert.deepEqual((await env.http.get('/api/v1/mcp-servers')).json.servers, [])

        // 3. Invalid header name / CR-LF value
        await fillLabeledInput(dialog, /URL|地址|端点/i, 'https://example.com/mcp')
        await selectLabeledOption(dialog, /认证|鉴权|Auth/i, 'headers', /Header|自定义/i)
        const addHdrBtn = dialog.getByRole('button', { name: /添加请求头|Add Header|\+/i }).first()
        if ((await addHdrBtn.count()) > 0) await addHdrBtn.click()
        await fillLabeledInput(dialog, /Header|键|Key/i, 'Bad Header')
        await fillLabeledInput(dialog, /Value|值/i, 'abc\r\nX-Evil: 1')
        await dialog.getByRole('button', { name: /保存|创建|添加|Save|Create|Add/i }).first().click()
        await dialog.getByRole('alert').or(dialog.getByText(/Header|非法|invalid|CR|LF/i)).first().waitFor({ state: 'visible', timeout: 5000 })
        assert.deepEqual((await env.http.get('/api/v1/mcp-servers')).json.servers, [])
        assertCleanPageErrors(pageWrap, 'T2-F24-01')
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T2-F24-02',
    tier: 2,
    features: [24],
    title: 'Duplicate slug (409) & optimistic concurrency stale version conflict (409) in Edit modal',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      const seed = await env.http.post('/api/v1/mcp-servers', {
        slug: 'dup-srv',
        name: 'Original Name',
        transport: 'streamable-http',
        url: 'https://example.com/mcp',
        authType: 'none',
      })
      assert.equal(seed.status, 201)
      const serverId = seed.json.server.id

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)

        // 1. Duplicate slug -> 409
        await page.getByRole('button', { name: /添加|新建|Add|New/i }).first().click()
        const addDlg = page.getByRole('dialog').first()
        const customTab = addDlg.getByRole('tab', { name: /自定义|手动|Custom|Manual/i }).first()
        if ((await customTab.count()) > 0) await customTab.click()
        await fillLabeledInput(addDlg, /Slug|标识|代号/i, 'dup-srv')
        await fillLabeledInput(addDlg, /名称|Name/i, 'Conflict Attempt')
        await selectLabeledOption(addDlg, /传输|协议|Transport/i, 'streamable-http', /Streamable/i)
        await fillLabeledInput(addDlg, /URL|地址|端点/i, 'https://example.com/other')

        const [dupRes] = await Promise.all([
          page.waitForResponse((r) => r.url().endsWith('/api/v1/mcp-servers') && r.request().method() === 'POST'),
          addDlg.getByRole('button', { name: /保存|创建|添加|Save|Create|Add/i }).first().click(),
        ])
        assert.equal(dupRes.status(), 409)
        await addDlg.getByRole('alert').first().waitFor({ state: 'visible', timeout: 5000 })
        await addDlg.getByRole('button', { name: /取消|关闭|Cancel|Close/i }).first().click()

        // 2. Stale version optimistic concurrency -> 409
        const row = await findServerRow(page, 'Original Name')
        await row.getByRole('button', { name: /编辑|Edit/i }).first().click()
        const editDlg = page.getByRole('dialog').first()
        await editDlg.waitFor({ state: 'visible', timeout: 10_000 })

        const oob = await env.http.patch(`/api/v1/mcp-servers/${serverId}`, { version: 1, name: 'Concurrent Update' })
        assert.equal(oob.status, 200)

        await fillLabeledInput(editDlg, /名称|Name/i, 'Stale Browser Edit')
        const [staleRes] = await Promise.all([
          page.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${serverId}`) && r.request().method() === 'PATCH'),
          editDlg.getByRole('button', { name: /保存|更新|Save|Update/i }).first().click(),
        ])
        assert.equal(staleRes.status(), 409)
        await editDlg.getByRole('alert').first().waitFor({ state: 'visible', timeout: 5000 })

        const dbView = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
        assert.equal(dbView.json.server.name, 'Concurrent Update')
        assert.equal(dbView.json.server.version, 2)
        assertCleanPageErrors(pageWrap, 'T2-F24-02')
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T2-F24-03',
    tier: 2,
    features: [24],
    title: 'Origin/command change rejects keep: true secret reuse (409/400) and prevents leak',
    async run(ctx) {
      const tok = ctx.secrets.track('origin-bound-secret-777')
      const mockA = await ctx.mocks.startMockStreamableMcp({ requireAuth: { bearerToken: tok } })
      const mockB = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      env.registerCleanup(() => mockA.close())
      env.registerCleanup(() => mockB.close())

      const seed = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-origin',
        name: 'Origin Bound Server',
        transport: 'streamable-http',
        url: mockA.url,
        authType: 'bearer',
        credentials: { bearerToken: { value: tok } },
      })
      assert.equal(seed.status, 201)
      const serverId = seed.json.server.id

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)
        const row = await findServerRow(page, 'Origin Bound Server')
        await row.getByRole('button', { name: /编辑|Edit/i }).first().click()
        const editDlg = page.getByRole('dialog').first()
        await editDlg.waitFor({ state: 'visible', timeout: 10_000 })

        await fillLabeledInput(editDlg, /URL|地址|端点/i, mockB.url)
        await editDlg.getByRole('button', { name: /保存|更新|Save|Update/i }).first().click()

        await editDlg.getByRole('alert').or(editDlg.getByText(/来源|重新输入|origin|secret|re-enter|409/i)).first().waitFor({
          state: 'visible',
          timeout: 5000,
        })
        const dbView = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
        assert.equal(dbView.json.server.url, mockA.url)
        assert.equal(
          mockB.getCapturedRequests().some((r) => JSON.stringify(r.headers).includes(tok)),
          false,
          'Secret must never be sent to new origin mockB',
        )
        assertCleanPageErrors(pageWrap, 'T2-F24-03')
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T2-F24-04',
    tier: 2,
    features: [24],
    title: 'Test Connection failures (HTTP 401, SSRF IMDS) show error state without secret leak',
    async run(ctx) {
      const badTok = ctx.secrets.track('wrong-bearer-secret-333')
      const mock401 = await ctx.mocks.startMockStreamableMcp({ authFault: { status: 401 } })
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      env.registerCleanup(() => mock401.close())

      const srv401 = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-401',
        name: 'Auth Failure Server',
        transport: 'streamable-http',
        url: mock401.url,
        authType: 'bearer',
        credentials: { bearerToken: { value: badTok } },
      })
      const srvSsrf = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-ssrf',
        name: 'SSRF IMDS Server',
        transport: 'streamable-http',
        url: 'http://169.254.169.254/latest/meta-data/',
        authType: 'none',
      })
      assert.equal(srv401.status, 201)
      assert.equal(srvSsrf.status, 201)

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)

        const row401 = await findServerRow(page, 'Auth Failure Server')
        await row401.getByRole('button', { name: /测试|Test/i }).first().click()
        await row401.getByText(/错误|失败|Error|Failed|401/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assert.equal((await page.content()).includes(badTok), false, 'badTok must never leak into DOM')

        const rowSsrf = await findServerRow(page, 'SSRF IMDS Server')
        await rowSsrf.getByRole('button', { name: /测试|Test/i }).first().click()
        await rowSsrf.getByText(/错误|失败|拒绝|拦截|Error|Failed|SSRF|blocked/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assertCleanPageErrors(pageWrap, 'T2-F24-04')
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T2-F24-05',
    tier: 2,
    features: [24],
    title: 'Paste parser boundary: malformed snippet error & partial multi-server warning handling',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)
        await page.getByRole('button', { name: /添加|新建|Add|New/i }).first().click()
        const dialog = page.getByRole('dialog').first()
        await dialog.getByRole('tab', { name: /粘贴|导入|Paste|Import/i }).first().click()

        await dialog.locator('textarea').first().fill(':::not valid json or command:::')
        await dialog.getByRole('button', { name: /解析|预览|识别|Parse|Preview/i }).first().click()
        await dialog.getByRole('alert').or(dialog.getByText(/失败|无效|无法解析|error|invalid/i)).first().waitFor({ state: 'visible', timeout: 5000 })

        const partialJson = JSON.stringify({
          mcpServers: {
            'good-one': { url: 'https://example.com/mcp' },
            anywhere: { url: 'https://example.com/bad' },
          },
        })
        await dialog.locator('textarea').first().fill(partialJson)
        const [parseRes] = await Promise.all([
          page.waitForResponse((r) => r.url().endsWith('/api/v1/mcp-servers/parse') && r.request().method() === 'POST'),
          dialog.getByRole('button', { name: /解析|预览|识别|Parse|Preview/i }).first().click(),
        ])
        assert.ok(parseRes.status() === 200 || parseRes.status() === 400)
        await dialog.getByText(/anywhere|警告|保留|warning|reserved/i).first().waitFor({ state: 'visible', timeout: 5000 })
        const list = await env.http.get('/api/v1/mcp-servers')
        assert.equal(list.json.servers.some((s) => s.slug === 'anywhere'), false)
        assertCleanPageErrors(pageWrap, 'T2-F24-05')
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T2-F24-06',
    tier: 2,
    features: [24],
    title: 'OAuth failure & needs_reauth boundary: access_denied callback error & invalid_grant re-auth UX',
    async run(ctx) {
      const oauth = await ctx.mocks.startMockOAuthServer({
        autoApprove: true,
        faults: { authorizeError: 'access_denied' },
      })
      const mcp = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        validateToken: (auth) => oauth.verifyAccessToken(auth).valid,
      })
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      env.registerCleanup(() => oauth.close())
      env.registerCleanup(() => mcp.close())

      const seed = await env.http.post('/api/v1/mcp-servers', {
        slug: 'oauth-err',
        name: 'OAuth Error Server',
        transport: 'streamable-http',
        url: mcp.url,
        authType: 'oauth2',
        authConfig: { oauthMode: 'auto' },
      })
      assert.equal(seed.status, 201)
      const serverId = seed.json.server.id

      const trackIssued = () => {
        const tokState = oauth.getIssuedTokens()
        for (const t of [...tokState.accessTokens, ...tokState.refreshTokens]) ctx.secrets.track(t.token)
      }

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)
        const row = await findServerRow(page, 'OAuth Error Server')

        const triggerAndWaitPopupClose = async (trigger) => {
          let closePromise = null
          const popupPromise = page.waitForEvent('popup').then((popup) => {
            closePromise = popup.isClosed()
              ? Promise.resolve()
              : popup.waitForEvent('close', { timeout: 10_000 }).catch(() => {})
            return popup
          })
          await trigger()
          const popup = await popupPromise
          if (closePromise && !popup.isClosed()) await closePromise
          return popup
        }

        // 1. access_denied callback error
        await triggerAndWaitPopupClose(() =>
          row.getByRole('button', { name: /登录|授权|Sign in|Authorize/i }).first().click(),
        )
        await row.getByText(/错误|拒绝|失败|Error|Denied/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assert.notEqual((await env.http.get(`/api/v1/mcp-servers/${serverId}`)).json.server.authStatus, 'authorized')

        // 2. Clear fault & authorize cleanly
        oauth.setFaults({ authorizeError: null })
        await triggerAndWaitPopupClose(() =>
          row.getByRole('button', { name: /登录|授权|重新授权|Sign in|Authorize|Re-authorize/i }).first().click(),
        )
        trackIssued()
        await row.getByText(/已授权|Authorized/i).first().waitFor({ state: 'visible', timeout: 10_000 })

        // 3. Inject invalid_grant + 401 -> reactive refresh fails -> needs_reauth
        oauth.setFaults({ forceInvalidGrant: true })
        mcp.setAuthMode('401')
        await row.getByRole('button', { name: /测试|Test/i }).first().click()
        await row.getByText(/需要重新授权|重新授权|Needs re-auth|Reconnect/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assert.equal((await env.http.get(`/api/v1/mcp-servers/${serverId}`)).json.server.authStatus, 'needs_reauth')
        await row.getByRole('button', { name: /重新授权|登录|Re-authorize|Sign in/i }).first().waitFor({ state: 'visible', timeout: 5000 })
        assertCleanPageErrors(pageWrap, 'T2-F24-06')
      } finally {
        trackIssued()
        await pageWrap.close()
      }
    },
  })

  // ── Feature 25: Web UI Built-in Exclusion Boundaries, Non-Bot Kinds & Edge Cases (Tier 2: 5 tests) ─

  suite.add({
    id: 'T2-F25-01',
    tier: 2,
    features: [25],
    title: 'Adversarial built-in worker isolation (ag_monitor, ag_reporter & custom IDs) across API & UI',
    async run(ctx) {
      const env = await ctx.createE2EEnv({
        device: true,
        webProxy: true,
        browser: true,
        config: allowLoopbackConfig({ AA_MONITOR_AGENT_ID: 'custom_mon' }),
      })
      await env.device.addBotAgent({ id: 'custom_mon', name: 'Monitor Alias', kind: 'server-bot' })
      await env.device.addBotAgent({ id: 'ag_monitor_2', name: '监控员', kind: 'server-bot' })

      const seed = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-adv',
        name: 'Adversarial Isolation Server',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/adv',
        authType: 'none',
      })
      assert.equal(seed.status, 201)
      const srvId = seed.json.server.id

      for (const target of ['ag_monitor', 'ag_reporter', 'custom_mon', 'ag_monitor_2']) {
        const res = await env.http.put(`/api/v1/mcp-servers/${srvId}/bindings/${target}`, { enabled: true })
        assert.ok(res.status === 403 || res.status === 409, `Expected 403/409 for ${target}, got ${res.status}`)
      }

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)
        const row = await findServerRow(page, 'Adversarial Isolation Server')
        const bindBtn = row.getByRole('button', { name: /绑定|授权|Agent|Binding/i }).first()
        if ((await bindBtn.count()) > 0) await bindBtn.click()
        await page.getByText(/Anywhere|chief/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assert.equal(await page.getByText(/信息源Bot|简报Bot|监控员|报告员|ag_monitor|ag_reporter|custom_mon|Monitor Alias/).count(), 0)

        await page.reload({ waitUntil: 'domcontentloaded' })
        await navigateToMcpSettings(page)
        assert.equal((await env.http.get(`/api/v1/mcp-servers/${srvId}/bindings`)).json.bindings.length, 0)
        assertCleanPageErrors(pageWrap, 'T2-F25-01')
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T2-F25-02',
    tier: 2,
    features: [25],
    title: 'Non-eligible agent kinds (cli, external) excluded from MCP binding selectors',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      await env.device.addBotAgent({ id: 'claude_cli', kind: 'cli', name: 'Claude Code' })
      await env.device.addBotAgent({ id: 'ext_agent', kind: 'external', name: 'External Bot' })
      await env.device.addBotAgent({ id: 'bot_ok', kind: 'server-bot', name: 'Eligible Bot' })

      await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-kind',
        name: 'Kind Filter Server',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/kind',
        authType: 'none',
      })

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)
        const row = await findServerRow(page, 'Kind Filter Server')
        const bindBtn = row.getByRole('button', { name: /绑定|授权|Agent|Binding/i }).first()
        if ((await bindBtn.count()) > 0) await bindBtn.click()

        await page.getByText('Eligible Bot').first().waitFor({ state: 'visible', timeout: 10_000 })
        await page.getByText(/Anywhere|chief/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assert.equal(await page.getByText('Claude Code').count(), 0, 'cli agent must not appear in MCP binding matrix')
        assert.equal(await page.getByText('External Bot').count(), 0, 'external agent must not appear in MCP binding matrix')

        await page.goto(`${env.webUrl}/?lang=zh#/settings/agents`, { waitUntil: 'domcontentloaded' })
        await page.getByText(/Eligible Bot|Anywhere/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        const cliRow = page.locator('tr, li, div').filter({ hasText: 'Claude Code' }).last()
        if ((await cliRow.count()) > 0) {
          assert.equal(await cliRow.getByRole('button', { name: /MCP/i }).count(), 0)
        }
        const extRow = page.locator('tr, li, div').filter({ hasText: 'External Bot' }).last()
        if ((await extRow.count()) > 0) {
          assert.equal(await extRow.getByRole('button', { name: /MCP/i }).count(), 0)
        }
        assertCleanPageErrors(pageWrap, 'T2-F25-02')
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T2-F25-03',
    tier: 2,
    features: [25],
    title: 'Empty-tools server (cachedTools: []) & allowedTools: [] vs null boundary in UI',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      const srvEmpty = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-empty',
        name: 'Empty Tools Server',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/empty',
        authType: 'none',
        cachedTools: [],
      })
      const srvTwo = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-two',
        name: 'Two Tools Server',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/two',
        authType: 'none',
        cachedTools: [{ name: 'echo' }, { name: 'add' }],
      })
      assert.equal(srvEmpty.status, 201)
      assert.equal(srvTwo.status, 201)

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)

        // Bind chief to empty-tools server cleanly
        const emptyRow = await findServerRow(page, 'Empty Tools Server')
        const bindEmptyBtn = emptyRow.getByRole('button', { name: /绑定|授权|Agent|Binding/i }).first()
        if ((await bindEmptyBtn.count()) > 0) await bindEmptyBtn.click()
        const chiefEmptyCb = page.locator('label, tr, li, div').filter({ hasText: /Anywhere|chief/i }).last().getByRole('checkbox').or(
          page.locator('label, tr, li, div').filter({ hasText: /Anywhere|chief/i }).last().getByRole('switch'),
        ).first()
        await Promise.all([
          page.waitForResponse((r) => r.url().includes(`/bindings/chief`) && r.request().method() === 'PUT'),
          chiefEmptyCb.click(),
        ])
        const bEmpty = await env.http.get(`/api/v1/mcp-servers/${srvEmpty.json.server.id}/bindings`)
        assert.equal(bEmpty.json.bindings[0].allowedTools, null)

        // Bind chief to Two Tools Server -> default allowedTools: null -> customize empty boundary
        const twoRow = await findServerRow(page, 'Two Tools Server')
        const bindTwoBtn = twoRow.getByRole('button', { name: /绑定|授权|Agent|Binding/i }).first()
        if ((await bindTwoBtn.count()) > 0) await bindTwoBtn.click()
        const chiefTwoRow = page.locator('label, tr, li, div').filter({ hasText: /Anywhere|chief/i }).last()
        const chiefTwoCb = chiefTwoRow.getByRole('checkbox').or(chiefTwoRow.getByRole('switch')).first()
        await Promise.all([
          page.waitForResponse((r) => r.url().includes(srvTwo.json.server.id) && r.request().method() === 'PUT'),
          chiefTwoCb.click(),
        ])
        assert.equal((await env.http.get(`/api/v1/mcp-servers/${srvTwo.json.server.id}/bindings`)).json.bindings[0].allowedTools, null)

        const custBtn = chiefTwoRow.getByRole('button', { name: /工具|白名单|自定义|Tools|Allowlist|Customize/i }).first()
        await custBtn.waitFor({ state: 'visible', timeout: 10_000 })
        await custBtn.click()
        for (const toolRe of [/\becho\b/i, /\badd\b/i]) {
          const cb = page.getByRole('checkbox', { name: toolRe }).first()
          await cb.waitFor({ state: 'visible', timeout: 10_000 })
          if (await cb.isChecked()) await cb.click()
        }
        const saveBtn = page.getByRole('button', { name: /保存|应用|Save|Apply/i }).first()
        await saveBtn.waitFor({ state: 'visible', timeout: 10_000 })
        if (await saveBtn.isDisabled()) {
          assert.equal(await saveBtn.isDisabled(), true, 'Save button must be disabled when 0 tools selected')
        } else {
          const putPromise = page
            .waitForResponse((r) => r.url().includes(`/bindings/chief`) && r.request().method() === 'PUT', { timeout: 5_000 })
            .catch(() => null)
          await saveBtn.click()
          const putRes = await putPromise
          if (putRes) {
            assert.equal(putRes.status(), 200, 'Saving allowedTools: [] should succeed with 200')
            const afterBindings = await env.http.get(`/api/v1/mcp-servers/${srvTwo.json.server.id}/bindings`)
            assert.equal(afterBindings.status, 200)
            const chiefBinding = (afterBindings.json.bindings ?? []).find((b) => b.agentId === 'chief')
            assert.ok(chiefBinding, 'Chief binding must still exist after saving allowedTools: []')
            assert.deepEqual(chiefBinding.allowedTools, [])
          } else {
            const hint = page.getByRole('alert').or(page.getByText(/至少|至少选择|select.*tool|empty|不能为空/i)).first()
            await hint.waitFor({ state: 'visible', timeout: 5_000 })
            const unchanged = await env.http.get(`/api/v1/mcp-servers/${srvTwo.json.server.id}/bindings`)
            assert.equal(unchanged.json.bindings[0].allowedTools, null)
          }
        }
        assertCleanPageErrors(pageWrap, 'T2-F25-03')
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T2-F25-04',
    tier: 2,
    features: [25],
    title: 'Deleting bound Bot or deleting bound MCP server cleanly removes stale bindings in UI',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      const botRes = await env.http.post('/api/v1/bots', { name: 'Bot Temp' })
      assert.equal(botRes.status, 201)
      const botId = botRes.json.agent.id

      const srvRes = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-del',
        name: 'Delete Cascade Server',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/del',
        authType: 'none',
      })
      assert.equal(srvRes.status, 201)
      const srvId = srvRes.json.server.id
      await env.http.put(`/api/v1/mcp-servers/${srvId}/bindings/${botId}`, { enabled: true })
      await env.http.put(`/api/v1/mcp-servers/${srvId}/bindings/chief`, { enabled: true })

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings/agents' })
      try {
        const { page } = pageWrap
        const botRow = await findServerRow(page, 'Bot Temp')
        await botRow.getByRole('button', { name: /删除|移除|Delete|Remove/i }).first().click()
        const dlg1 = page.getByRole('dialog').last()
        await Promise.all([
          page.waitForResponse((r) => r.url().includes(`/api/v1/bots/${botId}`) && r.request().method() === 'DELETE'),
          dlg1.getByRole('button', { name: /删除|确认|Delete|Confirm/i }).first().click(),
        ])

        await navigateToMcpSettings(page)
        const srvRow = await findServerRow(page, 'Delete Cascade Server')
        const bindBtn = srvRow.getByRole('button', { name: /绑定|授权|Agent|Binding/i }).first()
        if ((await bindBtn.count()) > 0) await bindBtn.click()
        assert.equal(await page.getByText('Bot Temp').count(), 0, 'Deleted Bot Temp must not remain in bindings UI')
        assert.equal((await env.http.get(`/api/v1/mcp-servers/${srvId}/bindings`)).json.bindings.length, 1)

        await srvRow.getByRole('button', { name: /删除|移除|Delete|Remove/i }).first().click()
        const dlg2 = page.getByRole('dialog').last()
        await Promise.all([
          page.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${srvId}`) && r.request().method() === 'DELETE'),
          dlg2.getByRole('button', { name: /删除|确认|Delete|Confirm/i }).first().click(),
        ])

        await page.goto(`${env.webUrl}/?lang=zh#/settings/agents`, { waitUntil: 'domcontentloaded' })
        assert.equal(await page.getByText('Delete Cascade Server').count(), 0)
        assertCleanPageErrors(pageWrap, 'T2-F25-04')
      } finally {
        await pageWrap.close()
      }
    },
  })

  suite.add({
    id: 'T2-F25-05',
    tier: 2,
    features: [25],
    title: 'Disabled MCP server binding warning & stale-server 404 binding API error handling',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      const seed = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-dis',
        name: 'Disabled Bind Server',
        enabled: false,
        transport: 'streamable-http',
        url: 'https://mcp.example.com/dis',
        authType: 'none',
      })
      assert.equal(seed.status, 201)
      const srvId = seed.json.server.id
      await env.http.put(`/api/v1/mcp-servers/${srvId}/bindings/chief`, { enabled: true })

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)
        const row = await findServerRow(page, 'Disabled Bind Server')
        await row.getByText(/禁用|已停用|Disabled/i).first().waitFor({ state: 'visible', timeout: 10_000 })

        const bindBtn = row.getByRole('button', { name: /绑定|授权|Agent|Binding/i }).first()
        if ((await bindBtn.count()) > 0) await bindBtn.click()

        // Delete server out-of-band so UI triggers 404 on next binding action
        assert.equal((await env.http.del(`/api/v1/mcp-servers/${srvId}`)).status, 200)

        const chiefToggle = page.locator('label, tr, li, div').filter({ hasText: /Anywhere|chief/i }).last().getByRole('checkbox').or(
          page.locator('label, tr, li, div').filter({ hasText: /Anywhere|chief/i }).last().getByRole('switch'),
        ).first()
        const [errRes] = await Promise.all([
          page.waitForResponse((r) => r.url().includes(srvId) && (r.request().method() === 'DELETE' || r.request().method() === 'PUT')),
          chiefToggle.click(),
        ])
        assert.equal(errRes.status(), 404)
        await page.getByRole('alert').or(page.getByRole('status')).first().waitFor({ state: 'visible', timeout: 5000 })
        assertCleanPageErrors(pageWrap, 'T2-F25-05')
      } finally {
        await pageWrap.close()
      }
    },
  })
}
