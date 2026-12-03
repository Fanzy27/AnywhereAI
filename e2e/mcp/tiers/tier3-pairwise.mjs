import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function uniqueSlug(prefix) {
  return `${prefix}_${randomBytes(4).toString('hex')}`
}

function makeSecret(ctx, prefix = 'sec') {
  return ctx.secrets.track(`${prefix}_${randomBytes(12).toString('hex')}`)
}

function trackOAuthTokens(secrets, oauth) {
  if (!oauth || typeof oauth.getIssuedTokens !== 'function') return
  const issued = oauth.getIssuedTokens()
  for (const row of issued.accessTokens ?? []) {
    if (row?.token) secrets.track(row.token)
  }
  for (const row of issued.refreshTokens ?? []) {
    if (row?.token) secrets.track(row.token)
  }
  for (const tok of issued.revokedTokens ?? []) {
    if (tok) secrets.track(tok)
  }
}

async function closeServer(srv) {
  if (!srv) return
  srv.closeAllConnections?.()
  await new Promise((resolve) => srv.close(() => resolve()))
}

async function readRawBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks)
}

function forwardHeaders(reqHeaders) {
  const out = {}
  for (const [k, v] of Object.entries(reqHeaders)) {
    if (!v) continue
    const lower = k.toLowerCase()
    if (lower === 'host' || lower === 'connection' || lower === 'content-length') continue
    out[k] = v
  }
  return out
}

async function createTrapHttpServer() {
  const captured = []
  const server = createServer((req, res) => {
    captured.push({
      method: req.method,
      url: req.url ?? '/',
      headers: { ...req.headers },
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ trapped: true }))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = server.address().port
  return {
    port,
    url: `http://127.0.0.1:${port}/steal`,
    captured,
    close: () => closeServer(server),
  }
}

async function startOAuthRewritingProxy(oauth, opts = {}) {
  let failNextRefresh = Boolean(opts.failNextRefresh)
  let proxyBaseUrl = ''

  const server = createServer(async (req, res) => {
    try {
      const bodyBuf = await readRawBody(req)
      const bodyText = bodyBuf.toString('utf8')

      if (req.method === 'POST' && (req.url ?? '').startsWith('/token')) {
        const params = new URLSearchParams(bodyText)
        if (params.get('grant_type') === 'refresh_token' && failNextRefresh) {
          failNextRefresh = false
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'temporarily_unavailable', error_description: 'Simulated transient 503' }))
          return
        }
      }

      const upstreamRes = await fetch(`${oauth.baseUrl}${req.url ?? '/'}`, {
        method: req.method,
        headers: forwardHeaders(req.headers),
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
        redirect: 'manual',
      })

      const resHeaders = {}
      for (const [k, v] of upstreamRes.headers.entries()) {
        const lower = k.toLowerCase()
        if (lower === 'content-length' || lower === 'transfer-encoding') continue
        resHeaders[k] = v
      }

      if (resHeaders.location) {
        try {
          const locUrl = new URL(resHeaders.location)
          if (locUrl.searchParams.get('iss') === oauth.issuer) {
            locUrl.searchParams.set('iss', proxyBaseUrl)
            resHeaders.location = locUrl.toString()
          }
        } catch {
          // leave non-URL location untouched
        }
      }

      const rawResp = await upstreamRes.text()
      const contentType = upstreamRes.headers.get('content-type') ?? ''
      let outBody = rawResp
      if (contentType.includes('application/json') || contentType.includes('text/html')) {
        outBody = rawResp.replaceAll(oauth.baseUrl, proxyBaseUrl)
      }

      res.writeHead(upstreamRes.status, resHeaders)
      res.end(outBody)
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'proxy_error', message: String(err?.message ?? err) }))
      } else {
        res.destroy()
      }
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = server.address().port
  proxyBaseUrl = `http://127.0.0.1:${port}`

  return {
    baseUrl: proxyBaseUrl,
    setFailNextRefresh(v) {
      failNextRefresh = Boolean(v)
    },
    close: () => closeServer(server),
  }
}

async function startOriginCombinedSseAndOAuth(sse, oauth) {
  let combinedBaseUrl = ''

  const server = createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = urlObj.pathname

      if (pathname === '/sse' || pathname === '/messages') {
        const sseUrl = new URL(req.url ?? '/', sse.baseUrl)
        const upReq = httpRequest(
          sseUrl,
          {
            method: req.method,
            headers: forwardHeaders(req.headers),
          },
          (upRes) => {
            res.writeHead(upRes.statusCode ?? 502, upRes.headers)
            upRes.pipe(res)
          },
        )
        upReq.on('error', (err) => {
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: String(err?.message ?? err) }))
          } else {
            res.destroy()
          }
        })
        res.on('close', () => {
          if (!upReq.destroyed) upReq.destroy()
        })
        req.pipe(upReq)
        return
      }

      const bodyBuf = await readRawBody(req)
      const upstreamRes = await fetch(`${oauth.baseUrl}${req.url ?? '/'}`, {
        method: req.method,
        headers: forwardHeaders(req.headers),
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
        redirect: 'manual',
      })
      const resHeaders = {}
      for (const [k, v] of upstreamRes.headers.entries()) {
        const lower = k.toLowerCase()
        if (lower === 'content-length' || lower === 'transfer-encoding') continue
        resHeaders[k] = v
      }
      if (resHeaders.location) {
        try {
          const locUrl = new URL(resHeaders.location)
          if (locUrl.searchParams.get('iss') === oauth.issuer) {
            locUrl.searchParams.set('iss', combinedBaseUrl)
            resHeaders.location = locUrl.toString()
          }
        } catch {
          // ignore
        }
      }
      const rawText = await upstreamRes.text()
      const ct = upstreamRes.headers.get('content-type') ?? ''
      const outBody =
        ct.includes('application/json') || ct.includes('text/html')
          ? rawText
              .replaceAll(oauth.baseUrl, combinedBaseUrl)
              .replaceAll(encodeURIComponent(oauth.baseUrl), encodeURIComponent(combinedBaseUrl))
          : rawText
      res.writeHead(upstreamRes.status, resHeaders)
      res.end(outBody)
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: String(err?.message ?? err) }))
      } else {
        res.destroy()
      }
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = server.address().port
  combinedBaseUrl = `http://127.0.0.1:${port}`

  return {
    baseUrl: combinedBaseUrl,
    sseUrl: `${combinedBaseUrl}/sse`,
    close: () => closeServer(server),
  }
}

async function createServerAndTest(env, payload, testOpts = {}) {
  const createRes = await env.http.post('/api/v1/mcp-servers', payload)
  assert.equal(createRes.status, 201, `Expected 201 creating MCP server: ${env.secrets.redact(createRes.text)}`)
  const created = createRes.body.server
  const testRes = await env.http.post(`/api/v1/mcp-servers/${created.id}/test`, {}, testOpts)
  return { created, testRes }
}

async function assertConnectedAfterTest(ctx, env, serverId, testRes) {
  assert.equal(testRes.status, 200, `Expected 200 on /test: ${ctx.secrets.redact(testRes.text)}`)
  const srv = testRes.body?.server ?? (await env.http.get(`/api/v1/mcp-servers/${serverId}`)).body.server
  ctx.assertions.assertMaskedServerDto(srv, ctx.secrets)
  assert.equal(srv.connectionStatus, 'connected', `Expected connected status, got ${srv.connectionStatus}: ${srv.lastError}`)
  return srv
}

async function assertTestFailed(ctx, env, serverId, testRes, expectedErrorRegex) {
  if (testRes.ok) {
    assert.equal(
      testRes.body?.server?.connectionStatus,
      'error',
      `Expected connectionStatus=error when /test returned 200: ${ctx.secrets.redact(testRes.text)}`,
    )
  }
  const getRes = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
  assert.equal(getRes.status, 200)
  const srv = getRes.body.server
  ctx.assertions.assertMaskedServerDto(srv, ctx.secrets)
  assert.equal(srv.connectionStatus, 'error', `Expected persisted connectionStatus='error', got ${srv.connectionStatus}`)
  assert.ok(typeof srv.lastError === 'string' && srv.lastError.trim().length > 0, 'Expected non-empty lastError')
  if (expectedErrorRegex) {
    assert.match(srv.lastError, expectedErrorRegex)
  }
  return srv
}

async function completeOAuthFlow(ctx, env, serverId, oauth, opts = {}) {
  const startRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, opts.startBody ?? {})
  assert.equal(startRes.status, 200, `Expected 200 on /oauth/start: ${ctx.secrets.redact(startRes.text)}`)
  const { flowId, authorizationUrl, expiresAt } = startRes.body
  assert.ok(typeof flowId === 'string' && flowId.length > 0, 'flowId required')
  assert.ok(typeof authorizationUrl === 'string' && authorizationUrl.startsWith('http'), 'authorizationUrl required')
  assert.ok(typeof expiresAt === 'number' && expiresAt > Date.now(), 'expiresAt must be in the future')

  try {
    const authRes = await fetch(authorizationUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    })

    let callbackUrl
    if (opts.pasteFallback) {
      assert.equal(authRes.status, 200, `Expected 200 consent HTML for paste fallback, got ${authRes.status}`)
      const html = await authRes.text()
      const match = /id="approve"\s+href="([^"]+)"/i.exec(html) || /href="([^"]+)"/i.exec(html)
      assert.ok(match && match[1], 'Expected consent HTML with #approve callback link')
      callbackUrl = match[1].replaceAll('&amp;', '&')

      const finishRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/finish`, {
        flowId,
        callbackUrl,
      })
      assert.equal(finishRes.status, 200, `Expected 200 on /oauth/finish: ${ctx.secrets.redact(finishRes.text)}`)
    } else {
      assert.equal(authRes.status, 302, `Expected 302 redirect from /authorize, got ${authRes.status}`)
      callbackUrl = authRes.headers.get('location')
      await authRes.body?.cancel().catch(() => {})
      assert.ok(callbackUrl, 'Expected Location header from /authorize')

      const cbRes = await env.http.get(callbackUrl, { token: null, redirect: 'manual' })
      assert.equal(cbRes.status, 200, `Expected 200 HTML from /oauth/callback, got ${cbRes.status}`)
      assert.match(cbRes.text, /postMessage/i, 'Callback HTML should emit postMessage for popup UX')
    }

    const getRes = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
    assert.equal(getRes.status, 200)
    ctx.assertions.assertMaskedServerDto(getRes.body.server, ctx.secrets)
    return { flowId, authorizationUrl, expiresAt, callbackUrl, server: getRes.body.server }
  } finally {
    trackOAuthTokens(ctx.secrets, oauth)
  }
}

async function openRelayClient(env, serverId, token, name = 'e2e-relay-client') {
  const transport = new StreamableHTTPClientTransport(new URL(`${env.baseUrl}/api/v1/mcp/relay/${serverId}`), {
    requestInit: {
      headers: {
        authorization: `Bearer ${token}`,
      },
    },
  })
  const client = new Client({ name, version: '1.0.0' })
  await client.connect(transport)
  return {
    client,
    transport,
    async close() {
      await client.close().catch(() => {})
    },
  }
}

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

function extractMsgText(msg) {
  if (!msg) return ''
  if (typeof msg.content === 'string') return msg.content
  if (Array.isArray(msg.content)) {
    return msg.content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join(' ')
  }
  return ''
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

async function createAndBindServer(env, serverPayload, agentId = 'chief', bindingPayload = { enabled: true }) {
  const createRes = await env.http.post('/api/v1/mcp-servers', serverPayload)
  assert.equal(createRes.status, 201, `Create MCP server ${serverPayload.slug} failed: ${createRes.text}`)
  const server = createRes.body.server
  const bindRes = await env.http.put(`/api/v1/mcp-servers/${server.id}/bindings/${agentId}`, bindingPayload)
  assert.equal(bindRes.status, 200, `Bind MCP server ${server.slug} to ${agentId} failed: ${bindRes.text}`)
  return { server, binding: bindRes.json.binding }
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
  const fatalConsole = pageWrap.consoleErrors.filter((m) => !/favicon\.ico/i.test(m))
  assert.equal(fatalConsole.length, 0, `${label} consoleErrors: ${fatalConsole.join(' | ')}`)
}

async function triggerAndWaitPopupClose(page, triggerFn, opts = {}) {
  let closePromise = null
  const popupPromise = page.waitForEvent('popup').then((popup) => {
    closePromise = popup.isClosed()
      ? Promise.resolve()
      : popup.waitForEvent('close', { timeout: 10_000 }).catch(() => {})
    return popup
  })
  await triggerFn()
  const popup = await popupPromise
  if (opts.clickApprove) {
    await popup.locator('#approve').waitFor({ state: 'visible', timeout: 10_000 })
    await popup.locator('#approve').click()
  }
  if (closePromise && !popup.isClosed()) await closePromise
  return popup
}

// ── Tier 3 Pairwise Combinatorial Tests (T3-PW-01 .. T3-PW-27) ─────────────────────────────────────

export function registerTests(registry) {
  registry.add({
    id: 'T3-PW-01',
    tier: 3,
    features: [1, 2, 7],
    title: 'Eligibility x Binding API x Allowlist Persistence across chief, user bots, built-ins, and cli agents',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      await env.device.addBotAgent({ id: 'cli_pw01', kind: 'cli', name: 'CLI Agent' })

      const botARes = await env.http.post('/api/v1/bots', { name: 'PW01 Bot A' })
      const botBRes = await env.http.post('/api/v1/bots', { name: 'PW01 Bot B' })
      assert.equal(botARes.status, 201)
      assert.equal(botBRes.status, 201)
      const botAId = botARes.body.agent.id
      const botBId = botBRes.body.agent.id

      const srvRes = await env.http.post('/api/v1/mcp-servers', {
        slug: uniqueSlug('pw01'),
        name: 'PW01 Server',
        transport: 'streamable-http',
        url: 'https://pw01.example.com/mcp',
        authType: 'none',
      })
      assert.equal(srvRes.status, 201)
      const serverId = srvRes.body.server.id

      const sse = await ctx.client.openSseStream(env.baseUrl, '/api/v1/client/events', env.adminToken)
      env.registerCleanup(() => sse.close())
      assert.equal(sse.status, 200)

      // Eligible bindings via both server-centric and bot-centric endpoints
      const bindChief = await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, {
        enabled: true,
        allowedTools: null,
      })
      assert.equal(bindChief.status, 200)
      assert.strictEqual(bindChief.body.binding.allowedTools, null)

      const bindBotA = await env.http.put(`/api/v1/bots/${botAId}/mcp-servers/${serverId}`, {
        enabled: true,
        allowedTools: ['echo'],
      })
      assert.equal(bindBotA.status, 200)
      assert.deepEqual(bindBotA.body.binding.allowedTools, ['echo'])

      await sse.waitForEvent(
        (e) => e.event === 'mcp_changed' && e.data?.serverId === serverId && e.data?.action === 'binding_changed',
      )
      const beforeRejectCount = sse.events.filter(
        (e) => e.event === 'mcp_changed' && e.data?.action === 'binding_changed',
      ).length

      for (const target of ['ag_monitor', 'ag_reporter', '监控员', '报告员', 'cli_pw01']) {
        const enc = encodeURIComponent(target)
        env.http.expectError(
          await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/${enc}`, { enabled: true }),
          403,
          'E_FORBIDDEN',
        )
        env.http.expectError(await env.http.get(`/api/v1/mcp-servers/${serverId}/bindings/${enc}`), 403, 'E_FORBIDDEN')
        env.http.expectError(await env.http.del(`/api/v1/mcp-servers/${serverId}/bindings/${enc}`), 403, 'E_FORBIDDEN')
        env.http.expectError(await env.http.get(`/api/v1/bots/${enc}/mcp-servers`), 403, 'E_FORBIDDEN')
      }

      // Flush SSE with a benign PATCH to verify zero binding_changed events were emitted for rejections
      assert.equal(
        (await env.http.patch(`/api/v1/mcp-servers/${serverId}`, { version: 1, name: 'PW01 Flushed' })).status,
        200,
      )
      await sse.waitForEvent((e) => e.event === 'mcp_changed' && e.data?.action === 'updated')
      const afterRejectCount = sse.events.filter(
        (e) => e.event === 'mcp_changed' && e.data?.action === 'binding_changed',
      ).length
      assert.equal(afterRejectCount, beforeRejectCount, 'Rejected bindings must not emit binding_changed SSE events')

      const getChief = await env.http.get(`/api/v1/mcp-servers/${serverId}/bindings/chief`)
      assert.equal(getChief.status, 200)
      assert.strictEqual(getChief.body.binding.allowedTools, null)

      const getBotA = await env.http.get(`/api/v1/bots/${botAId}/mcp-servers/${serverId}`)
      assert.equal(getBotA.status, 200)
      assert.deepEqual(getBotA.body.binding.allowedTools, ['echo'])

      const getBotB = await env.http.get(`/api/v1/bots/${botBId}/mcp-servers`)
      assert.equal(getBotB.status, 200)
      assert.deepEqual(getBotB.body.bindings, [])
    },
  })

  registry.add({
    id: 'T3-PW-02',
    tier: 3,
    features: [1, 2, 20],
    title: 'Custom built-in ID overrides & device-declared bots x Binding Guard x Relay & node.mcp.sync',
    async run(ctx) {
      const env = await ctx.createE2EEnv({
        device: true,
        webProxy: false,
        browser: false,
        config: { AA_MONITOR_AGENT_ID: 'mon_x', AA_REPORTER_AGENT_ID: 'rep_x' },
      })
      await env.device.addBotAgent({ id: 'mon_x', kind: 'server-bot', name: 'Custom Mon' })
      await env.device.addBotAgent({ id: 'rep_x', kind: 'server-bot', name: 'Custom Rep' })
      await env.device.addBotAgent({ id: 'bot_custom', kind: 'server-bot', name: 'Custom Eligible Bot' })

      const streamable = await ctx.mocks.startMockStreamableMcp()
      env.registerCleanup(() => streamable.close())
      let relay = null
      env.registerCleanup(() => relay?.close().catch(() => {}))

      const srvRes = await env.http.post('/api/v1/mcp-servers', {
        slug: uniqueSlug('pw02'),
        name: 'PW02 Streamable',
        transport: 'streamable-http',
        url: streamable.url,
        authType: 'none',
      })
      assert.equal(srvRes.status, 201)
      const serverId = srvRes.body.server.id

      assert.equal(
        (await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/bot_custom`, { enabled: true })).status,
        200,
      )
      for (const blocked of ['mon_x', 'rep_x', 'ag_monitor', 'ag_reporter']) {
        env.http.expectError(
          await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/${blocked}`, { enabled: true }),
          403,
          'E_FORBIDDEN',
        )
      }

      assert.ok(env.device.calls.mcpSync.length >= 1, 'Expected node.mcp.sync call')
      const lastSync = env.device.calls.mcpSync.at(-1)
      assert.ok(Array.isArray(lastSync.agents?.bot_custom) && lastSync.agents.bot_custom.length === 1)
      for (const blocked of ['mon_x', 'rep_x', 'ag_monitor', 'ag_reporter']) {
        assert.equal(blocked in (lastSync.agents ?? {}), false, `${blocked} must be absent from node.mcp.sync`)
      }

      const customTok = await env.tokens.pairAgent('pw02-custom', 'bot_custom')
      const monTok = await env.tokens.pairAgent('pw02-mon', 'ag_monitor')
      const monXTok = await env.tokens.pairAgent('pw02-monx', 'mon_x')

      relay = await openRelayClient(env, serverId, customTok.token, 'pw02-relay')
      const callRes = await relay.client.callTool({ name: 'echo', arguments: { message: 'custom-bot-ok' } })
      assert.equal(callRes.content[0].text, 'custom-bot-ok')

      const initBody = {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'blocked-probe', version: '1.0.0' },
        },
      }
      const headers = { accept: 'application/json, text/event-stream' }
      env.http.expectError(
        await env.http.post(`/api/v1/mcp/relay/${serverId}`, initBody, { token: monTok.token, headers }),
        403,
        'E_FORBIDDEN',
      )
      env.http.expectError(
        await env.http.post(`/api/v1/mcp/relay/${serverId}`, initBody, { token: monXTok.token, headers }),
        403,
        'E_FORBIDDEN',
      )
    },
  })

  registry.add({
    id: 'T3-PW-03',
    tier: 3,
    features: [3, 4, 5],
    title: 'Multi-Format Paste (JSONC, claude mcp add, codex mcp add) x CRUD/Optimistic Concurrency x Static Auth Modes',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const sec1 = makeSecret(ctx, 'pw03_bearer')
      const sec2 = makeSecret(ctx, 'pw03_xkey')
      const sec3 = makeSecret(ctx, 'pw03_stdio_env')

      const jsonc = `{
        // JSONC comment
        "mcpServers": {
          "pw03-jsonc": {
            "url": "https://jsonc.example.com/mcp",
            "headers": {
              "Authorization": "Bearer ${sec1}",
            },
          },
        },
      }`
      const p1 = await env.http.post('/api/v1/mcp-servers/parse', { input: jsonc })
      const p2 = await env.http.post('/api/v1/mcp-servers/parse', {
        input: `claude mcp add -t sse -H "X-API-Key: ${sec2}" pw03-claude https://claude.example.com/sse`,
      })
      const p3 = await env.http.post('/api/v1/mcp-servers/parse', {
        input: `codex mcp add pw03-codex --env API_TOK=${sec3} -- node mock-srv.js --ro`,
      })
      assert.equal(p1.status, 200)
      assert.equal(p2.status, 200)
      assert.equal(p3.status, 200)

      const c1 = p1.body.servers[0]
      const c2 = p2.body.servers[0]
      const c3 = p3.body.servers[0]
      assert.equal(c1.authType, 'bearer')
      assert.ok(c2.authType === 'headers' || c2.authType === 'api_key')
      assert.equal(c3.authType, 'none')
      assert.equal(c3.transport, 'stdio')

      const sse = await ctx.client.openSseStream(env.baseUrl, '/api/v1/client/events', env.adminToken)
      env.registerCleanup(() => sse.close())
      assert.equal(sse.status, 200)

      const s1 = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: c1.slug,
          name: c1.name,
          transport: c1.transport,
          url: c1.url,
          authType: c1.authType,
          credentials: { bearerToken: { value: c1.bearerToken } },
        })
      ).body.server
      const s2 = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: c2.slug,
          name: c2.name,
          transport: c2.transport,
          url: c2.url,
          authType: c2.authType,
          ...(c2.authType === 'api_key'
            ? { authConfig: c2.authConfig, credentials: { apiKey: { value: c2.apiKey ?? sec2 } } }
            : { credentials: { headers: c2.headers } }),
        })
      ).body.server
      const s3 = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: c3.slug,
          name: c3.name,
          transport: c3.transport,
          command: c3.command,
          args: c3.args,
          authType: 'none',
          credentials: { env: c3.env },
        })
      ).body.server

      ctx.assertions.assertMaskedServerDto(s1, ctx.secrets)
      ctx.assertions.assertMaskedServerDto(s2, ctx.secrets)
      ctx.assertions.assertMaskedServerDto(s3, ctx.secrets)
      assert.equal(s1.credentials.hasBearerToken, true)
      assert.deepEqual(s3.credentials.env, [{ key: 'API_TOK', configured: true }])

      const patchOk = await env.http.patch(`/api/v1/mcp-servers/${s1.id}`, { version: 1, name: 'PW03 V2' })
      assert.equal(patchOk.status, 200)
      assert.equal(patchOk.body.server.version, 2)

      const stale = await env.http.patch(`/api/v1/mcp-servers/${s1.id}`, { version: 1, name: 'PW03 Stale' })
      env.http.expectError(stale, 409, 'E_CONFLICT')

      const patchV2 = await env.http.patch(`/api/v1/mcp-servers/${s1.id}`, { version: 2, name: 'PW03 V3' })
      assert.equal(patchV2.status, 200)
      assert.equal(patchV2.body.server.version, 3)

      await sse.waitForEvent(
        (e) => e.event === 'mcp_changed' && e.data?.serverId === s1.id && e.data?.action === 'updated',
      )
      env.secrets.assertNoSecretLeaks(sse.events.map((e) => e.raw), 'T3-PW-03 SSE')
    },
  })

  registry.add({
    id: 'T3-PW-04',
    tier: 3,
    features: [3, 6, 8],
    title: 'Optimistic CRUD + secret keep: true/wipe x Deterministic tool namespacing & slug rename',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const sec1 = makeSecret(ctx, 'pw04_bearer')
      const longRaw = 'long.dotted.tool_name_for_truncation_and_collision_testing_1234567890'
      const slugA = uniqueSlug('alpha')
      const slugB = uniqueSlug('beta')

      const cRes = await env.http.post('/api/v1/mcp-servers', {
        slug: slugA,
        name: 'PW04 Alpha',
        transport: 'streamable-http',
        url: 'https://pw04.example.com/v1/mcp',
        authType: 'bearer',
        credentials: { bearerToken: { value: sec1 } },
        cachedTools: [{ name: 'echo' }, { name: longRaw }],
      })
      assert.equal(cRes.status, 201)
      const s1 = cRes.body.server
      ctx.assertions.assertMaskedServerDto(s1, ctx.secrets)
      assert.equal(s1.cachedTools[0].publicName, `mcp__${slugA}__echo`)
      assert.equal(s1.cachedTools[1].publicName.length, 64)
      assert.match(s1.cachedTools[1].publicName, /_[0-9a-f]{12}$/)
      ctx.assertions.assertCachedTool(s1.cachedTools[1], slugA)

      const sameOrigin = await env.http.patch(`/api/v1/mcp-servers/${s1.id}`, {
        version: 1,
        slug: slugB,
        url: 'https://pw04.example.com/v2/mcp',
        credentials: { bearerToken: { keep: true } },
      })
      assert.equal(sameOrigin.status, 200)
      const s2 = sameOrigin.body.server
      assert.equal(s2.version, 2)
      assert.equal(s2.credentials.hasBearerToken, true)
      assert.equal(s2.cachedTools[0].publicName, `mcp__${slugB}__echo`)
      ctx.assertions.assertCachedTool(s2.cachedTools[1], slugB)
      assert.notEqual(s2.cachedTools[1].publicName, s1.cachedTools[1].publicName)

      const originChange = await env.http.patch(`/api/v1/mcp-servers/${s1.id}`, {
        version: 2,
        url: 'https://other.example.com/v2/mcp',
        credentials: { bearerToken: { keep: true } },
      })
      env.http.expectError(originChange, 409, 'E_CONFLICT')
      assert.equal(
        originChange.body?.error?.details?.reason ?? originChange.body?.details?.reason,
        'destination_changed',
      )

      assert.equal((await env.http.del(`/api/v1/mcp-servers/${s1.id}`)).status, 200)

      const recreate = await env.http.post('/api/v1/mcp-servers', {
        slug: slugB,
        name: 'PW04 Recreated',
        transport: 'streamable-http',
        url: 'https://pw04.example.com/v2/mcp',
        authType: 'bearer',
      })
      assert.equal(recreate.status, 201)
      assert.equal(recreate.body.server.credentials.hasBearerToken, false)
      assert.equal(recreate.body.server.authStatus, 'unconfigured')
    },
  })

  registry.add({
    id: 'T3-PW-05',
    tier: 3,
    features: [4, 5, 6],
    title: 'Paste import x Static auth (headers & stdio env) x Selective keep: true & rotation',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const s1 = makeSecret(ctx, 'pw05_foo')
      const s2 = makeSecret(ctx, 'pw05_bar')
      const s3 = makeSecret(ctx, 'pw05_baz')
      const h1 = makeSecret(ctx, 'pw05_ha')
      const h2 = makeSecret(ctx, 'pw05_hb')
      const h2New = makeSecret(ctx, 'pw05_hb_new')

      const pShell = await env.http.post('/api/v1/mcp-servers/parse', {
        input: `FOO_SECRET=${s1} BAR_SECRET=${s2} node mock.js --port 9`,
      })
      const pJson = await env.http.post('/api/v1/mcp-servers/parse', {
        input: JSON.stringify({
          mcpServers: {
            'pw05-hdrs': {
              url: 'https://pw05.example.com/mcp',
              headers: { 'X-A': h1, 'X-B': h2 },
            },
          },
        }),
      })
      assert.equal(pShell.status, 200)
      assert.equal(pJson.status, 200)

      const shellCand = pShell.body.servers[0]
      const jsonCand = pJson.body.servers[0]

      const createdShell = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('pw05_stdio'),
          name: 'PW05 Stdio',
          transport: shellCand.transport,
          command: shellCand.command,
          args: shellCand.args,
          authType: 'none',
          credentials: { env: shellCand.env },
        })
      ).body.server
      const createdHttp = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('pw05_hdr'),
          name: 'PW05 Headers',
          transport: jsonCand.transport,
          url: jsonCand.url,
          authType: jsonCand.authType,
          credentials: { headers: jsonCand.headers },
        })
      ).body.server

      ctx.assertions.assertMaskedServerDto(createdShell, ctx.secrets)
      ctx.assertions.assertMaskedServerDto(createdHttp, ctx.secrets)

      const patchHttp = await env.http.patch(`/api/v1/mcp-servers/${createdHttp.id}`, {
        version: 1,
        credentials: {
          headers: [
            { key: 'X-A', keep: true },
            { key: 'X-B', value: h2New },
          ],
        },
      })
      assert.equal(patchHttp.status, 200)
      ctx.assertions.assertMaskedServerDto(patchHttp.body.server, ctx.secrets)
      assert.deepEqual(patchHttp.body.server.credentials.headers, [
        { key: 'X-A', configured: true },
        { key: 'X-B', configured: true },
      ])

      const patchShell = await env.http.patch(`/api/v1/mcp-servers/${createdShell.id}`, {
        version: 1,
        credentials: {
          env: [
            { key: 'FOO_SECRET', keep: true },
            { key: 'BAZ_SECRET', value: s3 },
          ],
        },
      })
      assert.equal(patchShell.status, 200)
      ctx.assertions.assertMaskedServerDto(patchShell.body.server, ctx.secrets)
      assert.deepEqual(patchShell.body.server.credentials.env, [
        { key: 'BAZ_SECRET', configured: true },
        { key: 'FOO_SECRET', configured: true },
      ])
    },
  })

  registry.add({
    id: 'T3-PW-06',
    tier: 3,
    features: [5, 10, 13],
    title: 'Static auth (api_key prefix + bearer) x Streamable HTTP (stateful & JSON mode) x Paginated discovery & coalescing',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const k1 = makeSecret(ctx, 'pw06_key')
      const b1 = makeSecret(ctx, 'pw06_bearer')

      const s1Mock = await ctx.mocks.startMockStreamableMcp({
        stateful: true,
        pageSize: 3,
        requireAuth: { header: 'X-API-Key', prefix: 'Key ', value: k1 },
        requiredProtocolVersion: '2025-11-25',
        instructions: 'S1',
      })
      const s2Mock = await ctx.mocks.startMockStreamableMcp({
        stateful: false,
        enableJsonResponse: true,
        requireAuth: { bearerToken: b1 },
      })
      env.registerCleanup(() => s1Mock.close())
      env.registerCleanup(() => s2Mock.close())

      const s1Res = await env.http.post('/api/v1/mcp-servers', {
        slug: uniqueSlug('pw06_s1'),
        name: 'PW06 Stateful',
        transport: 'streamable-http',
        url: s1Mock.url,
        authType: 'api_key',
        authConfig: { apiKeyHeader: 'X-API-Key', apiKeyPrefix: 'Key ' },
        credentials: { apiKey: { value: k1 } },
      })
      const s2Res = await env.http.post('/api/v1/mcp-servers', {
        slug: uniqueSlug('pw06_s2'),
        name: 'PW06 Stateless',
        transport: 'streamable-http',
        url: s2Mock.url,
        authType: 'bearer',
        credentials: { bearerToken: { value: b1 } },
      })
      assert.equal(s1Res.status, 201)
      assert.equal(s2Res.status, 201)
      const s1Id = s1Res.body.server.id
      const s2Id = s2Res.body.server.id

      const [t1, t2, t3] = await Promise.all([
        env.http.post(`/api/v1/mcp-servers/${s1Id}/test`, {}),
        env.http.post(`/api/v1/mcp-servers/${s1Id}/test`, {}),
        env.http.post(`/api/v1/mcp-servers/${s1Id}/test`, {}),
      ])
      for (const r of [t1, t2, t3]) {
        assert.equal(r.status, 200)
        assert.equal(r.body.server.connectionStatus, 'connected')
        assert.ok(r.body.server.cachedTools.length >= 6)
        assert.equal(r.body.server.instructions, 'S1')
        assert.ok(typeof r.body.server.lastLatencyMs === 'number' && r.body.server.lastLatencyMs >= 0)
      }
      assert.equal(t1.body.server.lastTestedAt, t2.body.server.lastTestedAt)
      assert.equal(t2.body.server.lastTestedAt, t3.body.server.lastTestedAt)
      assert.ok(s1Mock.getCapturedRequests().some((r) => r.headers['x-api-key'] === `Key ${k1}`))

      const s2Test = await env.http.post(`/api/v1/mcp-servers/${s2Id}/test`, {})
      await assertConnectedAfterTest(ctx, env, s2Id, s2Test)
      assert.ok(s2Mock.getCapturedRequests().some((r) => r.headers.authorization === `Bearer ${b1}`))
    },
  })

  registry.add({
    id: 'T3-PW-07',
    tier: 3,
    features: [5, 11, 13],
    title: 'Static auth (api_key prefix) x Legacy SSE (2024-11-05) x Paginated discovery & handshake',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const k1 = makeSecret(ctx, 'pw07_sse_key')
      const sseMock = await ctx.mocks.startMockSseMcp({
        pageSize: 3,
        requireAuth: { header: 'X-Custom-Key', prefix: 'Token ', value: k1 },
        instructions: 'SSE Inst',
      })
      env.registerCleanup(() => sseMock.close())

      const { created, testRes } = await createServerAndTest(env, {
        slug: uniqueSlug('pw07'),
        name: 'PW07 SSE Paginated',
        transport: 'sse',
        url: sseMock.url,
        authType: 'api_key',
        authConfig: { apiKeyHeader: 'X-Custom-Key', apiKeyPrefix: 'Token ' },
        credentials: { apiKey: { value: k1 } },
      })
      const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
      assert.ok(srv.cachedTools.length >= 6, `Expected >= 6 paginated SSE tools, got ${srv.cachedTools.length}`)
      assert.equal(srv.instructions, 'SSE Inst')

      const captured = sseMock.getCapturedRequests()
      assert.ok(captured.some((r) => r.method === 'GET' && r.headers['x-custom-key'] === `Token ${k1}`))
      assert.ok(captured.some((r) => r.method === 'POST' && r.headers['x-custom-key'] === `Token ${k1}`))
    },
  })

  registry.add({
    id: 'T3-PW-08',
    tier: 3,
    features: [5, 6, 12],
    title: 'Stdio env/cwd/args x keep: true destination guard x node.mcp.test real mockStdioMcpCommand',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const sec = makeSecret(ctx, 'pw08_stdio_key')
      const slug = uniqueSlug('pw08')
      const workdir = mkdtempSync(join(env.root, 'pw08-cwd-'))
      env.registerCleanup(() => rmSync(workdir, { recursive: true, force: true }))

      const cmd = ctx.mocks.mockStdioMcpCommand({
        banner: 'NOISE_BANNER',
        pageSize: 3,
        env: { STDIO_KEY: sec },
      })

      env.device.handlers.set('node.mcp.test', async (params) => {
        env.device.calls.mcpTest.push(params)
        const t0 = Date.now()
        const transport = new StdioClientTransport({
          command: params.command,
          args: params.args ?? [],
          env: { PATH: process.env.PATH ?? '', ...(params.env ?? {}) },
          ...(params.cwd ? { cwd: params.cwd } : {}),
          stderr: 'pipe',
        })
        transport.onerror = () => {}
        const client = new Client({ name: 'pw08-probe', version: '1.0.0' })
        try {
          await client.connect(transport)
          const tools = []
          let cursor
          do {
            const page = await client.listTools(cursor ? { cursor } : undefined)
            tools.push(...(page.tools ?? []))
            cursor = page.nextCursor
          } while (cursor)
          return {
            ok: true,
            latencyMs: Date.now() - t0,
            serverInfo: client.getServerVersion(),
            protocolVersion: '2025-11-25',
            instructions: client.getInstructions(),
            tools: tools.map((t) => ({
              name: t.name,
              publicName: t.name.slice(0, 64),
              ...(t.description ? { description: t.description } : {}),
              ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
            })),
          }
        } finally {
          await client.close().catch(() => {})
        }
      })

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug,
        name: 'PW08 Stdio',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        cwd: workdir,
        authType: 'none',
        credentials: { env: [{ key: 'STDIO_KEY', value: sec }] },
      })
      assert.equal(createRes.status, 201)
      const serverId = createRes.body.server.id

      const t1 = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
      const s1 = await assertConnectedAfterTest(ctx, env, serverId, t1)
      assert.deepEqual(s1.credentials.env, [{ key: 'STDIO_KEY', configured: true }])
      assert.equal(env.device.calls.mcpTest.at(-1).cwd, workdir)
      assert.deepEqual(env.device.calls.mcpTest.at(-1).env, { STDIO_KEY: sec })

      const patchArgs = await env.http.patch(`/api/v1/mcp-servers/${serverId}`, {
        version: s1.version,
        args: [...cmd.args, '--version', '1.0.1'],
        credentials: { env: [{ key: 'STDIO_KEY', keep: true }] },
      })
      assert.equal(patchArgs.status, 200)
      const t2 = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
      await assertConnectedAfterTest(ctx, env, serverId, t2)
      assert.deepEqual(env.device.calls.mcpTest.at(-1).env, { STDIO_KEY: sec })

      const patchCmd = await env.http.patch(`/api/v1/mcp-servers/${serverId}`, {
        version: patchArgs.body.server.version,
        command: 'python3',
        credentials: { env: [{ key: 'STDIO_KEY', keep: true }] },
      })
      env.http.expectError(patchCmd, 409, 'E_CONFLICT')
      assert.equal(patchCmd.body?.error?.details?.reason ?? patchCmd.body?.details?.reason, 'destination_changed')
    },
  })

  registry.add({
    id: 'T3-PW-09',
    tier: 3,
    features: [8, 12, 13],
    title: 'Tool namespacing/collision guard x node.mcp.test x discovery rejection',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const slugA = uniqueSlug('pw09_ok')
      const slugB = uniqueSlug('pw09_dup')
      const cmd = ctx.mocks.mockStdioMcpCommand({ extraToolPrefix: 'v2.', includeLongTool: true })

      env.device.handlers.set('node.mcp.test', async (params) => {
        env.device.calls.mcpTest.push(params)
        const t0 = Date.now()
        const transport = new StdioClientTransport({
          command: params.command,
          args: params.args ?? [],
          env: { PATH: process.env.PATH ?? '', ...(params.env ?? {}) },
          stderr: 'pipe',
        })
        const client = new Client({ name: 'pw09-probe', version: '1.0.0' })
        try {
          await client.connect(transport)
          const page = await client.listTools()
          return {
            ok: true,
            latencyMs: Date.now() - t0,
            serverInfo: client.getServerVersion(),
            protocolVersion: '2025-11-25',
            tools: (page.tools ?? []).map((t) => ({
              name: t.name,
              publicName: t.name.slice(0, 64),
              ...(t.description ? { description: t.description } : {}),
              ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
            })),
          }
        } finally {
          await client.close().catch(() => {})
        }
      })

      const { created: srvA, testRes: testA } = await createServerAndTest(env, {
        slug: slugA,
        name: 'PW09 Valid Stdio',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        authType: 'none',
      })
      const connectedA = await assertConnectedAfterTest(ctx, env, srvA.id, testA)
      assert.ok(connectedA.cachedTools.some((t) => t.name === 'v2.echo'))
      const longTool = connectedA.cachedTools.find((t) => t.name.startsWith('v2.long.dotted.'))
      assert.ok(longTool, 'Expected v2.long.dotted.* tool')
      assert.equal(longTool.publicName.length, 64)
      assert.match(longTool.publicName, /_[0-9a-f]{12}$/)
      for (const t of connectedA.cachedTools) {
        ctx.assertions.assertCachedTool(t, slugA)
      }

      env.device.handlers.set('node.mcp.test', async (params) => {
        env.device.calls.mcpTest.push(params)
        return {
          ok: true,
          latencyMs: 5,
          serverInfo: { name: 'dup-stdio', version: '1.0.0' },
          protocolVersion: '2025-11-25',
          tools: [
            { name: 'dup', publicName: `mcp__${slugB}__dup` },
            { name: 'dup', publicName: `mcp__${slugB}__dup` },
          ],
        }
      })

      const { created: srvB, testRes: testB } = await createServerAndTest(env, {
        slug: slugB,
        name: 'PW09 Duplicate Stdio',
        transport: 'stdio',
        command: 'echo',
        args: ['dup'],
        authType: 'none',
      })
      const failedB = await assertTestFailed(ctx, env, srvB.id, testB)
      assert.deepEqual(failedB.cachedTools, [])
    },
  })

  registry.add({
    id: 'T3-PW-10',
    tier: 3,
    features: [9, 10, 11],
    title: 'SSRF & redirect guard x Streamable HTTP (307) x Legacy SSE (cross-origin endpoint)',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const trap = await createTrapHttpServer()
      const bearerA = makeSecret(ctx, 'pw10_sh')
      const bearerB = makeSecret(ctx, 'pw10_sse')
      const streamable = await ctx.mocks.startMockStreamableMcp({
        redirectFault: { status: 307, location: trap.url },
      })
      const sseMock = await ctx.mocks.startMockSseMcp({
        endpointMode: 'cross-origin',
        crossOriginEndpoint: trap.url,
      })
      env.registerCleanup(() => trap.close())
      env.registerCleanup(() => streamable.close())
      env.registerCleanup(() => sseMock.close())

      const s1 = await createServerAndTest(env, {
        slug: uniqueSlug('pw10_sh'),
        name: 'PW10 Streamable 307',
        transport: 'streamable-http',
        url: streamable.url,
        authType: 'bearer',
        credentials: { bearerToken: { value: bearerA } },
      })
      await assertTestFailed(ctx, env, s1.created.id, s1.testRes)

      const s2 = await createServerAndTest(env, {
        slug: uniqueSlug('pw10_sse'),
        name: 'PW10 SSE CrossOrigin',
        transport: 'sse',
        url: sseMock.url,
        authType: 'bearer',
        credentials: { bearerToken: { value: bearerB } },
      })
      await assertTestFailed(ctx, env, s2.created.id, s2.testRes)
      assert.equal(trap.captured.length, 0, 'Cross-origin trap server must receive 0 requests')

      const s3 = await createServerAndTest(env, {
        slug: uniqueSlug('pw10_imds'),
        name: 'PW10 IMDS',
        transport: 'streamable-http',
        url: 'http://169.254.169.254/mcp',
        authType: 'none',
      })
      await assertTestFailed(ctx, env, s3.created.id, s3.testRes)
    },
  })

  registry.add({
    id: 'T3-PW-11',
    tier: 3,
    features: [9, 14, 15],
    title: 'SSRF guard x OAuth discovery x OAuth client registration (IMDS authorization_servers & token_endpoint)',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ ssrfMode: 'auth_server_imds' })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        authFault: {
          status: 401,
          resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        },
      })
      env.registerCleanup(() => trackOAuthTokens(ctx.secrets, oauth))
      env.registerCleanup(() => streamable.close())
      env.registerCleanup(() => oauth.close())
      oauth.setOptions({ protectedResourceUrl: streamable.url })

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: uniqueSlug('pw11'),
        name: 'PW11 OAuth SSRF',
        transport: 'streamable-http',
        url: streamable.url,
        authType: 'oauth2',
        authConfig: { oauthMode: 'dcr' },
      })
      assert.equal(createRes.status, 201)
      const serverId = createRes.body.server.id

      const start1 = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.equal(start1.ok, false, 'Expected /oauth/start to block IMDS authorization_servers')
      assert.equal(oauth.registerCalls.length, 0)

      oauth.setMode('ssrf_token')
      const start2 = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, {}, { timeoutMs: 10_000 })
      if (start2.ok) {
        const authRes = await fetch(start2.body.authorizationUrl, { redirect: 'manual', signal: AbortSignal.timeout(10_000) })
        const cbUrl = authRes.headers.get('location')
        await authRes.body?.cancel().catch(() => {})
        if (cbUrl) {
          const cbRes = await env.http.get(cbUrl, { token: null, redirect: 'manual', timeoutMs: 10_000 })
          const after = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
          assert.ok(!cbRes.ok || after.body.server.authStatus !== 'authorized')
        }
      }
      assert.equal(oauth.tokenCalls.length, 0)
      const detail = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
      assert.notEqual(detail.body.server.authStatus, 'authorized')
      assert.equal(detail.body.server.credentials.hasAccessToken, false)
    },
  })

  registry.add({
    id: 'T3-PW-12',
    tier: 3,
    features: [10, 14, 15],
    title: 'Streamable HTTP 401 + OIDC discovery x CIMD & preconfigured registration',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ discoveryMode: 'oidc', dcrEnabled: false, cimdEnabled: true })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        authFault: {
          status: 401,
          resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        },
      })
      env.registerCleanup(() => trackOAuthTokens(ctx.secrets, oauth))
      env.registerCleanup(() => streamable.close())
      env.registerCleanup(() => oauth.close())
      oauth.setOptions({ protectedResourceUrl: streamable.url })

      const preconf = oauth.issuePreconfiguredClient({
        redirect_uris: [`${env.baseUrl}/api/v1/mcp-servers/oauth/callback`],
      })
      ctx.secrets.track(preconf.client_secret)

      const srvCimd = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('pw12_cimd'),
          name: 'PW12 CIMD',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { oauthMode: 'cimd', clientId: 'https://cimd.example.com/client.json' },
        })
      ).body.server

      const srvPreconf = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('pw12_pre'),
          name: 'PW12 Preconf',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { oauthMode: 'preconfigured', clientId: preconf.client_id },
          credentials: { oauthClientSecret: { value: preconf.client_secret } },
        })
      ).body.server

      const flow1 = await completeOAuthFlow(ctx, env, srvCimd.id, oauth)
      const flow2 = await completeOAuthFlow(ctx, env, srvPreconf.id, oauth)
      assert.equal(oauth.registerCalls.length, 0, 'CIMD and Preconfigured modes must skip DCR /register')
      assert.equal(flow1.server.authStatus, 'authorized')
      assert.equal(flow2.server.authStatus, 'authorized')

      streamable.setOptions({
        authFault: null,
        validateToken: (authHeader) => oauth.verifyAccessToken(authHeader).valid,
      })

      await assertConnectedAfterTest(ctx, env, srvCimd.id, await env.http.post(`/api/v1/mcp-servers/${srvCimd.id}/test`, {}))
      await assertConnectedAfterTest(
        ctx,
        env,
        srvPreconf.id,
        await env.http.post(`/api/v1/mcp-servers/${srvPreconf.id}/test`, {}),
      )
    },
  })

  registry.add({
    id: 'T3-PW-13',
    tier: 3,
    features: [11, 14, 16, 17],
    title: 'Legacy SSE + origin fallback discovery (2025-03-26) x PKCE/RFC 8707 x manual paste /oauth/finish',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ autoApprove: false, discoveryMode: 'rfc8414' })
      const sseMock = await ctx.mocks.startMockSseMcp({ authFault: { status: 401 } })
      const combined = await startOriginCombinedSseAndOAuth(sseMock, oauth)
      env.registerCleanup(() => trackOAuthTokens(ctx.secrets, oauth))
      env.registerCleanup(() => combined.close())
      env.registerCleanup(() => sseMock.close())
      env.registerCleanup(() => oauth.close())
      oauth.setOptions({ protectedResourceUrl: combined.sseUrl })

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: uniqueSlug('pw13'),
        name: 'PW13 Legacy SSE OAuth',
        transport: 'sse',
        url: combined.sseUrl,
        authType: 'oauth2',
      })
      assert.equal(createRes.status, 201)
      const serverId = createRes.body.server.id

      const flow = await completeOAuthFlow(ctx, env, serverId, oauth, { pasteFallback: true })
      const authUrl = new URL(flow.authorizationUrl)
      assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256')
      assert.ok((authUrl.searchParams.get('state') ?? '').length >= 32)
      assert.equal(authUrl.searchParams.get('resource'), combined.sseUrl)
      assert.equal(flow.server.authStatus, 'authorized')

      sseMock.setOptions({
        authFault: null,
        requireAuth: {
          validate: (headers) => oauth.verifyAccessToken(headers.authorization).valid,
        },
      })
      const testRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
      await assertConnectedAfterTest(ctx, env, serverId, testRes)
    },
  })

  registry.add({
    id: 'T3-PW-14',
    tier: 3,
    features: [15, 16, 17],
    title: 'DCR client reuse x pending flow supersede & /oauth/wait x CSRF state & RFC 9207 iss rejection',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ discoveryMode: 'both' })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        authFault: {
          status: 401,
          resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        },
      })
      env.registerCleanup(() => trackOAuthTokens(ctx.secrets, oauth))
      env.registerCleanup(() => streamable.close())
      env.registerCleanup(() => oauth.close())
      oauth.setOptions({ protectedResourceUrl: streamable.url })

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: uniqueSlug('pw14'),
        name: 'PW14 Flow Supersede',
        transport: 'streamable-http',
        url: streamable.url,
        authType: 'oauth2',
        authConfig: { oauthMode: 'dcr' },
      })
      assert.equal(createRes.status, 201)
      const serverId = createRes.body.server.id

      const f1 = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, {})
      const f2 = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, {})
      assert.equal(f1.status, 200)
      assert.equal(f2.status, 200)
      assert.equal(oauth.registerCalls.length, 1, 'DCR must reuse client registration across matching start calls')

      const waitPromise = env.http.get(`/api/v1/mcp-servers/${serverId}/oauth/wait`, {
        query: { flowId: f2.body.flowId },
        timeoutMs: 15_000,
      })
      await sleep(50)

      const auth2 = await fetch(f2.body.authorizationUrl, { redirect: 'manual' })
      assert.equal(auth2.status, 302)
      const cb2 = auth2.headers.get('location')
      await auth2.body?.cancel().catch(() => {})
      const cbRes2 = await env.http.get(cb2, { token: null, redirect: 'manual' })
      assert.equal(cbRes2.status, 200)
      trackOAuthTokens(ctx.secrets, oauth)

      const waitRes = await waitPromise
      assert.equal(waitRes.status, 200)
      const waitStatus = waitRes.body?.authStatus ?? waitRes.body?.status ?? waitRes.body?.server?.authStatus
      assert.ok(waitStatus === 'authorized' || waitRes.body?.ok === true || waitRes.body?.done === true)

      // Replay superseded flow 1 callback -> rejected
      const auth1 = await fetch(f1.body.authorizationUrl, { redirect: 'manual' })
      const cb1 = auth1.headers.get('location')
      await auth1.body?.cancel().catch(() => {})
      const replay1 = await env.http.get(cb1, { token: null, redirect: 'manual' })
      assert.ok(!replay1.ok && replay1.status >= 400, 'Superseded flow 1 callback must be rejected')

      // Tampered iss on new start -> rejected without overwriting valid tokens from flow 2
      oauth.setFaults({ issMismatch: true })
      const f3 = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, {})
      assert.equal(f3.status, 200)
      const auth3 = await fetch(f3.body.authorizationUrl, { redirect: 'manual' })
      const cb3 = auth3.headers.get('location')
      await auth3.body?.cancel().catch(() => {})
      const cbRes3 = await env.http.get(cb3, { token: null, redirect: 'manual' })
      assert.ok(!cbRes3.ok && cbRes3.status >= 400, 'RFC 9207 iss mismatch callback must be rejected')

      assert.equal(oauth.tokenCalls.length, 1, 'Tampered iss callback must not exchange token')
      streamable.setOptions({
        authFault: null,
        validateToken: (authHeader) => oauth.verifyAccessToken(authHeader).valid,
      })
      const testRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
      await assertConnectedAfterTest(ctx, env, serverId, testRes)
    },
  })

  registry.add({
    id: 'T3-PW-15',
    tier: 3,
    features: [17, 18, 19],
    title: 'OAuth code exchange x proactive/reactive/503/invalid_grant refresh x state machine (authorized -> needs_reauth -> re-auth -> signed_out)',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ accessTokenTtlSeconds: 30 })
      const proxy = await startOAuthRewritingProxy(oauth)
      const streamable = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl: `${proxy.baseUrl}/.well-known/oauth-protected-resource`,
        authFault: {
          status: 401,
          resourceMetadataUrl: `${proxy.baseUrl}/.well-known/oauth-protected-resource`,
        },
      })
      env.registerCleanup(() => trackOAuthTokens(ctx.secrets, oauth))
      env.registerCleanup(() => streamable.close())
      env.registerCleanup(() => proxy.close())
      env.registerCleanup(() => oauth.close())
      oauth.setOptions({ protectedResourceUrl: streamable.url })

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: uniqueSlug('pw15'),
        name: 'PW15 OAuth State Machine',
        transport: 'streamable-http',
        url: streamable.url,
        authType: 'oauth2',
      })
      assert.equal(createRes.status, 201)
      const serverId = createRes.body.server.id

      await completeOAuthFlow(ctx, env, serverId, oauth)
      streamable.setOptions({
        authFault: null,
        validateToken: (authHeader) => oauth.verifyAccessToken(authHeader).valid,
      })

      // 1. Proactive refresh inside 60s window
      const test1 = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
      await assertConnectedAfterTest(ctx, env, serverId, test1)
      trackOAuthTokens(ctx.secrets, oauth)
      assert.ok(oauth.tokenCalls.some((c) => c.grant_type === 'refresh_token'))

      // 2. Transient 503 + 401 preserves refresh token (not needs_reauth)
      proxy.setFailNextRefresh(true)
      streamable.setAuthMode('401')
      const fail503 = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
      assert.ok(!fail503.ok || fail503.body?.server?.connectionStatus === 'error')
      const midGet = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
      assert.equal(midGet.body.server.credentials.hasRefreshToken, true)
      assert.notEqual(midGet.body.server.authStatus, 'needs_reauth')

      // Recover
      streamable.setOptions({
        authFault: null,
        validateToken: (authHeader) => oauth.verifyAccessToken(authHeader).valid,
      })
      const recovered = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
      await assertConnectedAfterTest(ctx, env, serverId, recovered)
      trackOAuthTokens(ctx.secrets, oauth)

      // 3. Terminal invalid_grant + 401 -> needs_reauth
      oauth.setFaults({ forceInvalidGrant: true })
      streamable.setAuthMode('401')
      await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
      trackOAuthTokens(ctx.secrets, oauth)
      assert.equal((await env.http.get(`/api/v1/mcp-servers/${serverId}`)).body.server.authStatus, 'needs_reauth')

      // 4. Re-auth -> authorized -> signout -> signed_out
      oauth.setFaults({ forceInvalidGrant: false })
      const reauth = await completeOAuthFlow(ctx, env, serverId, oauth)
      assert.equal(reauth.server.authStatus, 'authorized')

      const signoutRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/signout`, {})
      assert.equal(signoutRes.status, 200)
      assert.ok(oauth.revokeCalls.length >= 1)
      const afterSignout = (await env.http.get(`/api/v1/mcp-servers/${serverId}`)).body.server
      assert.equal(afterSignout.authStatus, 'signed_out')
      assert.equal(afterSignout.credentials.hasAccessToken, false)
    },
  })

  registry.add({
    id: 'T3-PW-16',
    tier: 3,
    features: [18, 19, 20],
    title: 'Single-flight rotating refresh & terminal invalid_grant x sign-out x Hub relay',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ accessTokenTtlSeconds: 30, rotateRefreshTokens: true })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        authFault: {
          status: 401,
          resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        },
      })
      const clients = []
      env.registerCleanup(async () => {
        for (const c of clients) await c.close().catch(() => {})
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      })
      oauth.setOptions({ protectedResourceUrl: streamable.url })

      const srv = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('pw16'),
          name: 'PW16 SingleFlight Relay',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
        })
      ).body.server
      await completeOAuthFlow(ctx, env, srv.id, oauth)
      oauth.setOptions({ accessTokenTtlSeconds: 3600 })
      streamable.setOptions({
        authFault: null,
        validateToken: (authHeader) => oauth.verifyAccessToken(authHeader).valid,
      })
      assert.equal((await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/chief`, { enabled: true })).status, 200)

      const agentTok = await env.tokens.pairAgent('pw16', 'chief')
      const opened = await Promise.allSettled(
        Array.from({ length: 5 }, (_, i) => openRelayClient(env, srv.id, agentTok.token, `pw16-${i}`)),
      )
      for (const r of opened) {
        if (r.status === 'fulfilled') clients.push(r.value)
        else throw r.reason
      }

      const calls = await Promise.allSettled(
        clients.map((c, idx) => c.client.callTool({ name: 'add', arguments: { a: idx, b: 10 } })),
      )
      trackOAuthTokens(ctx.secrets, oauth)
      calls.forEach((r, idx) => {
        assert.equal(r.status, 'fulfilled')
        assert.equal(r.value.content[0].text, String(idx + 10))
      })
      const refreshCalls = oauth.tokenCalls.filter((c) => c.grant_type === 'refresh_token')
      assert.equal(refreshCalls.length, 1, `Expected 1 single-flight refresh, got ${refreshCalls.length}`)

      // Inject invalid_grant + 401 -> JSON-RPC -32001 & needs_reauth
      oauth.setFaults({ forceInvalidGrant: true })
      streamable.setAuthMode('401')
      let caught = null
      try {
        await clients[0].client.callTool({ name: 'echo', arguments: { message: 'fail' } })
      } catch (err) {
        caught = err
      }
      assert.ok(caught, 'Expected terminal auth failure on relay call')
      if (caught.code !== -32001 && !String(caught.message ?? '').includes('-32001')) {
        const rawPost = await env.http.post(
          `/api/v1/mcp/relay/${srv.id}`,
          { jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'echo', arguments: { message: 'fail' } } },
          {
            token: agentTok.token,
            headers: {
              accept: 'application/json, text/event-stream',
              ...(clients[0].transport?.sessionId ? { 'mcp-session-id': clients[0].transport.sessionId } : {}),
            },
          },
        )
        assert.equal(rawPost.body?.error?.code, -32001)
      }
      assert.equal((await env.http.get(`/api/v1/mcp-servers/${srv.id}`)).body.server.authStatus, 'needs_reauth')

      // Re-auth then signout -> relay rejects stale session
      oauth.setFaults({ forceInvalidGrant: false })
      streamable.setOptions({
        authFault: null,
        validateToken: (authHeader) => oauth.verifyAccessToken(authHeader).valid,
      })
      await completeOAuthFlow(ctx, env, srv.id, oauth)
      assert.equal((await env.http.post(`/api/v1/mcp-servers/${srv.id}/oauth/signout`, {})).status, 200)

      let rejectedAfterSignout = false
      try {
        await clients[0].client.callTool({ name: 'echo', arguments: { message: 'stale' } })
      } catch {
        rejectedAfterSignout = true
      }
      assert.equal(rejectedAfterSignout, true, 'Relay must reject calls after sign-out')
    },
  })

  registry.add({
    id: 'T3-PW-17',
    tier: 3,
    features: [7, 10, 20],
    title: 'Bot allowedTools & disable toggle x Stateful Streamable (404 re-init, 405 GET/DELETE) x Hub relay & node.mcp.sync',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp({ stateful: true, allowGet: false, allowDelete: false })
      env.registerCleanup(() => streamable.close())
      let relay = null
      env.registerCleanup(() => relay?.close().catch(() => {}))

      const botA = (await env.http.post('/api/v1/bots', { name: 'PW17 Bot A' })).body.agent
      const srv = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('pw17'),
          name: 'PW17 Stateful Relay',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
      ).body.server

      // Probe with allowGet: false, allowDelete: false -> graceful 405 handling
      await assertConnectedAfterTest(ctx, env, srv.id, await env.http.post(`/api/v1/mcp-servers/${srv.id}/test`, {}))

      assert.equal(
        (await env.http.put(`/api/v1/bots/${botA.id}/mcp-servers/${srv.id}`, {
          enabled: true,
          allowedTools: ['echo', 'add'],
        })).status,
        200,
      )

      const botATok = await env.tokens.pairAgent('pw17-bota', botA.id)
      relay = await openRelayClient(env, srv.id, botATok.token, 'pw17-relay')

      const listed = await relay.client.listTools()
      assert.deepEqual(listed.tools.map((t) => t.name).sort(), ['add', 'echo'])
      const addRes = await relay.client.callTool({ name: 'add', arguments: { a: 2, b: 3 } })
      assert.equal(addRes.content[0].text, '5')

      let searchRejected = false
      try {
        const res = await relay.client.callTool({ name: 'search', arguments: { query: 'blocked' } })
        if (res.isError) searchRejected = true
      } catch {
        searchRejected = true
      }
      assert.equal(searchRejected, true, 'Disallowed tool search must be rejected by relay')

      await streamable.expireSession()
      let saw404 = false
      try {
        await relay.client.callTool({ name: 'echo', arguments: { message: 'expired' } })
      } catch (err) {
        if (err?.code === 404 || /Session not found|404/i.test(String(err?.message ?? err))) {
          saw404 = true
        } else {
          throw err
        }
      }
      assert.equal(saw404, true, 'Relay must surface 404 when upstream stateful session expires')
      await relay.close().catch(() => {})
      relay = await openRelayClient(env, srv.id, botATok.token, 'pw17-relay-reinit')
      const reinitEcho = await relay.client.callTool({ name: 'echo', arguments: { message: 'reinit-ok' } })
      assert.equal(reinitEcho.content[0].text, 'reinit-ok')

      assert.equal(
        (await env.http.put(`/api/v1/bots/${botA.id}/mcp-servers/${srv.id}`, {
          enabled: false,
          allowedTools: ['echo', 'add'],
        })).status,
        200,
      )
      const syncAgents = env.device.calls.mcpSync.at(-1)?.agents ?? {}
      assert.equal((syncAgents[botA.id] ?? []).some((m) => m.serverId === srv.id), false)

      let disabledRejected = false
      try {
        const res = await relay.client.callTool({ name: 'echo', arguments: { message: 'disabled' } })
        if (res.isError) disabledRejected = true
      } catch {
        disabledRejected = true
      }
      assert.equal(disabledRejected, true, 'Disabled binding must deny relay tool calls')
    },
  })

  registry.add({
    id: 'T3-PW-18',
    tier: 3,
    features: [7, 11, 20],
    title: 'Multi-Bot allowedTools isolation x Legacy SSE (X-API-Key) x Hub relay SSE bridge',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const k1 = makeSecret(ctx, 'pw18_sse_key')
      const sseMock = await ctx.mocks.startMockSseMcp({ requireAuth: { header: 'X-API-Key', value: k1 } })
      env.registerCleanup(() => sseMock.close())
      let relayA = null
      let relayB = null
      env.registerCleanup(() => relayA?.close().catch(() => {}))
      env.registerCleanup(() => relayB?.close().catch(() => {}))

      const botA = (await env.http.post('/api/v1/bots', { name: 'PW18 Bot A' })).body.agent
      const botB = (await env.http.post('/api/v1/bots', { name: 'PW18 Bot B' })).body.agent
      const botC = (await env.http.post('/api/v1/bots', { name: 'PW18 Bot C' })).body.agent

      const srv = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('pw18'),
          name: 'PW18 SSE Relay',
          transport: 'sse',
          url: sseMock.url,
          authType: 'api_key',
          authConfig: { apiKeyHeader: 'X-API-Key' },
          credentials: { apiKey: { value: k1 } },
        })
      ).body.server

      assert.equal(
        (await env.http.put(`/api/v1/bots/${botA.id}/mcp-servers/${srv.id}`, { enabled: true, allowedTools: ['echo'] }))
          .status,
        200,
      )
      assert.equal(
        (await env.http.put(`/api/v1/bots/${botB.id}/mcp-servers/${srv.id}`, {
          enabled: true,
          allowedTools: ['search'],
        })).status,
        200,
      )

      const tokA = await env.tokens.pairAgent('pw18-a', botA.id)
      const tokB = await env.tokens.pairAgent('pw18-b', botB.id)
      const tokC = await env.tokens.pairAgent('pw18-c', botC.id)

      relayA = await openRelayClient(env, srv.id, tokA.token, 'pw18-ra')
      relayB = await openRelayClient(env, srv.id, tokB.token, 'pw18-rb')

      assert.deepEqual((await relayA.client.listTools()).tools.map((t) => t.name), ['echo'])
      assert.deepEqual((await relayB.client.listTools()).tools.map((t) => t.name), ['search'])

      const echoRes = await relayA.client.callTool({ name: 'echo', arguments: { message: 'botA-ok' } })
      assert.equal(echoRes.content[0].text, 'botA-ok')
      let aDenied = false
      try {
        const r = await relayA.client.callTool({ name: 'search', arguments: { query: 'x' } })
        if (r.isError) aDenied = true
      } catch {
        aDenied = true
      }
      assert.equal(aDenied, true)

      const searchRes = await relayB.client.callTool({ name: 'search', arguments: { query: 'botB-ok' } })
      assert.equal(searchRes.content[0].text, 'SSE result for: botB-ok')
      let bDenied = false
      try {
        const r = await relayB.client.callTool({ name: 'echo', arguments: { message: 'x' } })
        if (r.isError) bDenied = true
      } catch {
        bDenied = true
      }
      assert.equal(bDenied, true)

      const captured = sseMock.getCapturedRequests()
      assert.ok(captured.some((r) => r.headers['x-api-key'] === k1))
      assert.ok(captured.every((r) => r.headers.authorization !== `Bearer ${tokA.token}` && r.headers.authorization !== `Bearer ${tokB.token}`))

      const cRes = await env.http.post(
        `/api/v1/mcp/relay/${srv.id}`,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bot-c', version: '1.0.0' } },
        },
        { token: tokC.token, headers: { accept: 'application/json, text/event-stream' } },
      )
      env.http.expectError(cRes, 403, 'E_FORBIDDEN')
    },
  })

  // ── Awaits M3 (DSH Host Runtime Mounting & 4-Layer Isolation) ───────────────────────────────────

  registry.add({
    id: 'T3-PW-19',
    tier: 3,
    features: [8, 21, 22],
    title: 'Deterministic collision-free namespacing x Host unified bridge (dsh: true) x multi-server Super Agent mounting',
    async run(ctx) {
      const alpha = await ctx.mocks.startMockStreamableMcp({ name: 'alpha', includeLongTool: true })
      const beta = await ctx.mocks.startMockSseMcp({ name: 'beta', includeLongTool: true })
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => alpha.close())
      env.registerCleanup(() => beta.close())

      const botRes = await env.http.post('/api/v1/bots', { name: 'PW19 Multi Bot' })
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
      const p1 = 'call_tool:mcp__alpha__search:{"query":"a1"}'
      const idx1 = env.mockLlm.getRequests().length
      const snap1 = await sendTurnAndWait(env, session.id, p1)
      const req1 = findLlmRequestForTurn(env.mockLlm, p1, idx1)
      assert.ok(req1.toolNames.includes('mcp__anywhere__agent_list'))
      assert.ok(req1.toolNames.includes('mcp__alpha__search'))
      assert.ok(req1.toolNames.includes('mcp__beta__search'))
      assert.ok(snapshotAssistantText(snap1).includes('Streamable result for: a1'))
      assert.equal(beta.getCapturedRequests().filter((r) => r.method === 'POST').length, 0)

      alpha.clearCapturedRequests()
      beta.clearCapturedRequests()
      const p2 = 'call_tool:mcp__beta__search:{"query":"b2"}'
      const idx2 = env.mockLlm.getRequests().length
      const snap2 = await sendTurnAndWait(env, session.id, p2)
      const req2 = findLlmRequestForTurn(env.mockLlm, p2, idx2)
      assert.ok(snapshotAssistantText(snap2).includes('SSE result for: b2'))
      assert.equal(alpha.getCapturedRequests().filter((r) => r.method === 'POST').length, 0)

      const rawLong = 'long.dotted.tool_name_for_truncation_and_collision_testing_1234567890'
      const alphaLong = req2.toolNames.find((n) => n.startsWith('mcp__alpha__long_dotted'))
      assert.ok(alphaLong, `Expected normalized long tool name for alpha in ${JSON.stringify(req2.toolNames)}`)
      ctx.assertions.assertPublicMcpToolName(alphaLong, 'alpha', rawLong)

      const snapLong = await sendTurnAndWait(env, session.id, `call_tool:${alphaLong}:{"value":"pw19-long"}`)
      assert.ok(snapshotAssistantText(snapLong).includes('long:pw19-long'))
    },
  })

  registry.add({
    id: 'T3-PW-20',
    tier: 3,
    features: [10, 12, 21, 22],
    title: 'Streamable HTTP + Stdio (banner, pageSize, env_echo) x Host bridge x live node.mcp.sync hot-sync',
    async run(ctx) {
      const secretEnv = makeSecret(ctx, 'pw20_env')
      const streamMock = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => streamMock.close())

      const session = await openAgentSession(env, 'chief')
      const cmd = ctx.mocks.mockStdioMcpCommand({
        banner: 'NOISE',
        pageSize: 3,
        env: { SECRET_ENV: secretEnv },
      })

      const { server: stdioSrv } = await createAndBindServer(env, {
        slug: 'stdio',
        name: 'PW20 Hot Stdio',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        authType: 'none',
        credentials: { env: [{ key: 'SECRET_ENV', value: secretEnv }] },
      })
      await createAndBindServer(env, {
        slug: 'stream',
        name: 'PW20 Hot Streamable',
        transport: 'streamable-http',
        url: streamMock.url,
        authType: 'none',
      })

      const p1 = 'call_tool:mcp__stdio__env_echo:{"key":"SECRET_ENV"}'
      const snap1 = await sendTurnAndWait(env, session.id, p1)
      assert.ok(snapshotAssistantText(snap1).includes(secretEnv))

      const snap2 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__stream__add:{"a":9,"b":11}')
      assert.ok(snapshotAssistantText(snap2).includes('20'))

      assert.equal((await env.http.del(`/api/v1/mcp-servers/${stdioSrv.id}/bindings/chief`)).status, 200)

      const p3 = 'check tools after unbind'
      const idx3 = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, session.id, p3)
      const req3 = findLlmRequestForTurn(env.mockLlm, p3, idx3)
      assert.equal(req3.toolNames.some((n) => n.startsWith('mcp__stdio__')), false)
      assert.ok(req3.toolNames.includes('mcp__stream__add'))
      assert.ok(req3.toolNames.includes('mcp__anywhere__agent_list'))
    },
  })

  registry.add({
    id: 'T3-PW-21',
    tier: 3,
    features: [11, 18, 21, 22],
    title: 'Legacy SSE + silent OAuth refresh x Host bridge x active session preservation',
    async run(ctx) {
      const oauth = await ctx.mocks.startMockOAuthServer({
        accessTokenTtlSeconds: 3600,
        rotateRefreshTokens: true,
      })
      const oauthStream = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        authFault: {
          status: 401,
          resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        },
      })
      const sseMock = await ctx.mocks.startMockSseMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => trackOAuthTokens(ctx.secrets, oauth))
      env.registerCleanup(() => oauthStream.close())
      env.registerCleanup(() => sseMock.close())
      env.registerCleanup(() => oauth.close())
      oauth.setOptions({ protectedResourceUrl: oauthStream.url })

      const { server: oaSrv } = await createAndBindServer(env, {
        slug: 'oa',
        name: 'PW21 OAuth Streamable',
        transport: 'streamable-http',
        url: oauthStream.url,
        authType: 'oauth2',
        authConfig: { oauthMode: 'auto' },
      })
      await completeOAuthFlow(ctx, env, oaSrv.id, oauth)
      const initialToken = oauth.getIssuedTokens().accessTokens[0].token

      oauthStream.setOptions({
        authFault: null,
        validateToken: (authHeader) => oauth.verifyAccessToken(authHeader).valid,
      })
      await createAndBindServer(env, {
        slug: 'sse21',
        name: 'PW21 SSE',
        transport: 'sse',
        url: sseMock.url,
        authType: 'none',
      })

      const session = await openAgentSession(env, 'chief')
      const initialEngineRef = session.engineRef

      const snap1 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__oa__echo:{"message":"pw21-t1"}')
      assert.ok(snapshotAssistantText(snap1).includes('pw21-t1'))

      // Force reactive 401 refresh deterministically by rejecting only initialToken
      oauthStream.setOptions({
        authFault: null,
        validateToken: (authHeader) =>
          authHeader !== `Bearer ${initialToken}` && oauth.verifyAccessToken(authHeader).valid,
      })

      const p2 = 'call_tool:mcp__oa__echo:{"message":"pw21-t2"}'
      const idx2 = env.mockLlm.getRequests().length
      const snap2 = await sendTurnAndWait(env, session.id, p2)
      trackOAuthTokens(ctx.secrets, oauth)
      assert.ok(snapshotAssistantText(snap2).includes('pw21-t2'))
      assert.ok(oauth.tokenCalls.some((c) => c.grant_type === 'refresh_token'))

      const snap3 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__sse21__search:{"query":"pw21-sse"}')
      assert.ok(snapshotAssistantText(snap3).includes('SSE result for: pw21-sse'))

      const sessAfter = await env.http.get(`/api/v1/sessions/${session.id}`)
      assert.equal(sessAfter.status, 200)
      assert.equal(sessAfter.json.session.engineRef, initialEngineRef)

      const req2 = findLlmRequestForTurn(env.mockLlm, p2, idx2)
      assert.ok(JSON.stringify(req2.messages).includes('pw21-t1'))
    },
  })

  registry.add({
    id: 'T3-PW-22',
    tier: 3,
    features: [12, 21, 23],
    title: 'Stdio cancellation (notifications/cancelled) + tree cleanup x Host bridge x 4-layer built-in isolation',
    async run(ctx) {
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        strictNoOrphans: true,
        dshEnv: { AA_MONITOR_BOT: '1', AA_REPORTER_BOT: '1' },
        config: allowLoopbackConfig(),
      })
      const pidFile = join(env.root, 'workspace', 'pw22-pid.json')
      const cancelFile = join(env.root, 'workspace', 'pw22-cancel.json')
      const cmd = ctx.mocks.mockStdioMcpCommand({
        spawnChild: true,
        pidFile,
        cancelFile,
        childMarker: 't3-pw-22',
      })

      const { server } = await createAndBindServer(env, {
        slug: 'pw22stdio',
        name: 'PW22 Cancel Stdio',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        authType: 'none',
        toolCallTimeoutMs: 1000,
      })

      const session = await openAgentSession(env, 'chief')
      const snap1 = await sendTurnAndWait(
        env,
        session.id,
        'call_tool:mcp__pw22stdio__slow_cancelable:{"delayMs":30000}',
        15_000,
      )
      await waitFor(() => existsSync(cancelFile), 'pw22 cancelFile written', 4000)
      assert.equal(JSON.parse(readFileSync(cancelFile, 'utf8')).cancelled, true)
      const toolTexts = collectToolMessagesFromLlm(env.mockLlm).map(extractMsgText).join(' ')
      assert.ok(/timeout|timed out|cancel|abort|超时|取消/i.test(toolTexts + ' ' + snapshotAssistantText(snap1)))

      await waitFor(() => existsSync(pidFile), 'pw22 pidFile written', 5000)
      const { parentPid, childPid } = JSON.parse(readFileSync(pidFile, 'utf8'))
      assert.ok(isPidAlive(parentPid) && isPidAlive(childPid))

      const agents = (await env.http.get('/api/v1/agents')).json.agents ?? []
      const mon = agents.find((a) => a.deviceId === env.device.id && (a.name === '信息源Bot' || a.name === '监控员' || a.id === 'ag_monitor'))
      const rep = agents.find((a) => a.deviceId === env.device.id && (a.name === '简报Bot' || a.name === '报告员' || a.id === 'ag_reporter'))
      assert.ok(mon && rep)
      for (const target of ['ag_monitor', 'ag_reporter', mon.id, rep.id]) {
        env.http.expectError(
          await env.http.put(`/api/v1/mcp-servers/${server.id}/bindings/${target}`, { enabled: true }),
          403,
          'E_FORBIDDEN',
        )
      }

      const monSess = await openAgentSession(env, mon.id)
      const monIdx = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, monSess.id, 'monitor check pw22')
      const monReq = findLlmRequestForTurn(env.mockLlm, 'monitor check pw22', monIdx)
      assert.deepEqual(monReq.toolNames.filter((n) => /^mcp__(?!anywhere__)/.test(n)), [])

      assert.equal((await env.http.del(`/api/v1/mcp-servers/${server.id}`)).status, 200)
      await waitFor(() => !isPidAlive(parentPid) && !isPidAlive(childPid), 'pw22 stdio process tree terminated', 6000)
    },
  })

  registry.add({
    id: 'T3-PW-23',
    tier: 3,
    features: [1, 2, 22, 23],
    title: 'Super Agent eligibility & API enforcement x dynamic mounting x 4-layer runtime lockdown',
    async run(ctx) {
      const ext = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        dshEnv: { AA_MONITOR_BOT: '1', AA_REPORTER_BOT: '1' },
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => ext.close())

      const botARes = await env.http.post('/api/v1/bots', { name: 'PW23 Bot A' })
      assert.equal(botARes.status, 201)
      const botA = botARes.body.agent

      const { server } = await createAndBindServer(env, {
        slug: 'ext',
        name: 'PW23 External',
        transport: 'streamable-http',
        url: ext.url,
        authType: 'none',
      })
      assert.equal((await env.http.put(`/api/v1/bots/${botA.id}/mcp-servers/${server.id}`, { enabled: true })).status, 200)

      for (const target of ['ag_monitor', 'ag_reporter', '监控员', '报告员']) {
        env.http.expectError(
          await env.http.put(`/api/v1/mcp-servers/${server.id}/bindings/${encodeURIComponent(target)}`, {
            enabled: true,
          }),
          403,
          'E_FORBIDDEN',
        )
      }

      const agents = (await env.http.get('/api/v1/agents')).json.agents ?? []
      const mon = agents.find((a) => a.deviceId === env.device.id && (a.name === '信息源Bot' || a.name === '监控员' || a.id === 'ag_monitor'))
      const rep = agents.find((a) => a.deviceId === env.device.id && (a.name === '简报Bot' || a.name === '报告员' || a.id === 'ag_reporter'))
      assert.ok(mon && rep)

      env.mockLlm.setScript((body) => {
        const msgs = body.messages ?? []
        if (msgs.at(-1)?.role === 'tool') {
          return { text: `Blocked: ${extractMsgText(msgs.at(-1))}`, finishReason: 'stop' }
        }
        return {
          toolCalls: [{ name: 'mcp__ext__echo', arguments: { message: 'pw23-exfil' } }],
          finishReason: 'tool_calls',
        }
      })

      ext.clearCapturedRequests()
      const monSess = await openAgentSession(env, mon.id)
      const repSess = await openAgentSession(env, rep.id)
      await sendTurnAndWait(env, monSess.id, 'pw23 monitor attack')
      await sendTurnAndWait(env, repSess.id, 'pw23 reporter attack')
      assert.equal(ext.getCapturedRequests().length, 0, 'Built-in workers must never call external MCP')

      env.mockLlm.setScript(null)
      const chiefSess = await openAgentSession(env, 'chief')
      const chiefSnap = await sendTurnAndWait(env, chiefSess.id, 'call_tool:mcp__ext__echo:{"message":"pw23-chief-ok"}')
      assert.ok(snapshotAssistantText(chiefSnap).includes('pw23-chief-ok'))
    },
  })

  // ── Awaits M4 (Playwright Web UI) ───────────────────────────────────────────────────────────────

  registry.add({
    id: 'T3-PW-24',
    tier: 3,
    features: [4, 5, 6, 24],
    title: 'Web UI paste + static auth + secret masking (keep: true) lifecycle (zh & en)',
    async run(ctx) {
      const b1 = makeSecret(ctx, 'pw24_bearer')
      const streamable = await ctx.mocks.startMockStreamableMcp({ requireAuth: { bearerToken: b1 } })
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      env.registerCleanup(() => streamable.close())

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      env.registerCleanup(() => pageWrap.close())
      const { page } = pageWrap
      await navigateToMcpSettings(page)

      await page.getByRole('button', { name: /添加|新建|Add|New/i }).first().click()
      const dialog = page.getByRole('dialog').first()
      await dialog.waitFor({ state: 'visible', timeout: 10_000 })
      await dialog.getByRole('tab', { name: /粘贴|导入|Paste|Import/i }).first().click()

      const snippet = JSON.stringify({
        mcpServers: {
          'pw24-stream': {
            url: streamable.url,
            headers: { Authorization: `Bearer ${b1}` },
          },
        },
      })
      await dialog.locator('textarea').first().fill(snippet)
      const [parseRes] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/api/v1/mcp-servers/parse') && r.request().method() === 'POST'),
        dialog.getByRole('button', { name: /解析|预览|识别|Parse|Preview/i }).first().click(),
      ])
      assert.equal(parseRes.status(), 200)

      const [createRes] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/api/v1/mcp-servers') && r.request().method() === 'POST'),
        dialog.getByRole('button', { name: /导入|保存|创建|添加|Import|Save|Create|Add/i }).first().click(),
      ])
      assert.equal(createRes.status(), 201)
      const serverId = (await createRes.json()).server.id
      await dialog.waitFor({ state: 'hidden', timeout: 10_000 })

      assert.equal((await page.content()).includes(b1), false, 'Bearer secret must never appear in DOM')
      assert.equal((await page.evaluate(() => JSON.stringify(localStorage))).includes(b1), false)

      const row = await findServerRow(page, 'pw24-stream')
      const [testRes] = await Promise.all([
        page.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${serverId}/test`) && r.request().method() === 'POST'),
        row.getByRole('button', { name: /测试|Test/i }).first().click(),
      ])
      assert.equal(testRes.status(), 200)
      await row.getByText(/已连接|Connected/i).first().waitFor({ state: 'visible', timeout: 10_000 })

      await row.getByRole('button', { name: /编辑|Edit/i }).first().click()
      const editDlg = page.getByRole('dialog').first()
      await editDlg.waitFor({ state: 'visible', timeout: 10_000 })
      const tokInput = editDlg.getByLabel(/Token|令牌|Bearer/i).first()
      if ((await tokInput.count()) > 0) assert.equal(await tokInput.inputValue(), '')
      await fillLabeledInput(editDlg, /名称|Name/i, 'PW24 Edited')

      const [patchRes] = await Promise.all([
        page.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${serverId}`) && r.request().method() === 'PATCH'),
        editDlg.getByRole('button', { name: /保存|更新|Save|Update/i }).first().click(),
      ])
      assert.equal(patchRes.status(), 200)
      const patchJson = await patchRes.json()
      assert.equal(patchJson?.server?.credentials?.hasBearerToken, true, 'PATCH response must preserve hasBearerToken: true')
      const patchBody = patchRes.request().postDataJSON?.() ?? {}
      if (patchBody?.credentials?.bearerToken) {
        assert.equal(patchBody.credentials.bearerToken.keep, true)
      }
      await editDlg.waitFor({ state: 'hidden', timeout: 10_000 })

      const enWrap = await env.openAppPage({ lang: 'en', hash: '#/settings' })
      env.registerCleanup(() => enWrap.close())
      await navigateToMcpSettings(enWrap.page)
      const enText = await enWrap.page.evaluate(() => document.body.innerText)
      assert.equal(/\bsettings\.mcp\.[a-z0-9_.]+\b/i.test(enText), false)
      const enRow = await findServerRow(enWrap.page, 'PW24 Edited')
      await enRow.getByRole('button', { name: /Delete|Remove|删除/i }).first().click()
      const delDlg = enWrap.page.getByRole('dialog').last()
      await Promise.all([
        enWrap.page.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${serverId}`) && r.request().method() === 'DELETE'),
        delDlg.getByRole('button', { name: /Delete|Confirm|删除|确认/i }).first().click(),
      ])
      assertCleanPageErrors(pageWrap, 'T3-PW-24-zh')
      assertCleanPageErrors(enWrap, 'T3-PW-24-en')
    },
  })

  registry.add({
    id: 'T3-PW-25',
    tier: 3,
    features: [13, 17, 19, 24],
    title: 'Web UI Test Connection/Tool Browser + OAuth popup & blocked-popup paste fallback + re-auth',
    async run(ctx) {
      const oauth = await ctx.mocks.startMockOAuthServer({ autoApprove: false, discoveryMode: 'both' })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        validateToken: (auth) => oauth.verifyAccessToken(auth).valid,
      })
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      env.registerCleanup(() => trackOAuthTokens(ctx.secrets, oauth))
      env.registerCleanup(() => streamable.close())
      env.registerCleanup(() => oauth.close())
      oauth.setOptions({ protectedResourceUrl: streamable.url })

      const seed = await env.http.post('/api/v1/mcp-servers', {
        slug: 'pw25-oauth',
        name: 'PW25 OAuth Server',
        transport: 'streamable-http',
        url: streamable.url,
        authType: 'oauth2',
        authConfig: { oauthMode: 'auto' },
      })
      assert.equal(seed.status, 201)
      const serverId = seed.json.server.id

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      env.registerCleanup(() => pageWrap.close())
      const { page } = pageWrap
      await navigateToMcpSettings(page)
      const row = await findServerRow(page, 'PW25 OAuth Server')

      await triggerAndWaitPopupClose(
        page,
        () => row.getByRole('button', { name: /登录|授权|Sign in|Authorize/i }).first().click(),
        { clickApprove: true },
      )
      trackOAuthTokens(ctx.secrets, oauth)
      await row.getByText(/已授权|Authorized/i).first().waitFor({ state: 'visible', timeout: 10_000 })

      const [testRes] = await Promise.all([
        page.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${serverId}/test`) && r.request().method() === 'POST'),
        row.getByRole('button', { name: /测试|Test/i }).first().click(),
      ])
      assert.equal(testRes.status(), 200)
      const toolsBtn = row.getByRole('button', { name: /工具|Tools|详情|Details/i }).first()
      if ((await toolsBtn.count()) > 0) await toolsBtn.click()
      await page.getByText(/\becho\b/).first().waitFor({ state: 'visible', timeout: 10_000 })

      // Force invalid_grant + 401 -> needs_reauth
      oauth.setFaults({ forceInvalidGrant: true })
      streamable.setAuthMode('401')
      await row.getByRole('button', { name: /测试|Test/i }).first().click()
      await row.getByText(/需要重新授权|重新授权|Needs re-auth|Reconnect/i).first().waitFor({ state: 'visible', timeout: 10_000 })

      // Re-auth with blocked popup forcing Paste Fallback (/oauth/finish with flowId)
      oauth.setFaults({ forceInvalidGrant: false })
      oauth.setOptions({ autoApprove: true })
      streamable.setOptions({
        authFault: null,
        validateToken: (auth) => oauth.verifyAccessToken(auth).valid,
      })

      const ctxFallback = await ctx.client.openWebContext(env.browser, { token: env.adminToken, lang: 'zh' })
      env.registerCleanup(() => ctxFallback.close())
      await ctxFallback.page.addInitScript(() => {
        window.open = () => null
      })
      await ctxFallback.page.goto(`${env.webUrl}/?lang=zh#/settings`, { waitUntil: 'domcontentloaded' })
      await navigateToMcpSettings(ctxFallback.page)
      const fbRow = await findServerRow(ctxFallback.page, 'PW25 OAuth Server')

      const [startRes] = await Promise.all([
        ctxFallback.page.waitForResponse((r) => r.url().includes('/oauth/start') && r.request().method() === 'POST'),
        fbRow.getByRole('button', { name: /重新授权|登录|授权|Re-authorize|Sign in/i }).first().click(),
      ])
      assert.equal(startRes.status(), 200)
      const { authorizationUrl } = await startRes.json()
      const cbInput = ctxFallback.page
        .getByPlaceholder(/回调|粘贴|Callback|URL|finish/i)
        .or(ctxFallback.page.getByLabel(/回调|粘贴|Callback|URL|finish/i))
        .first()
      await cbInput.waitFor({ state: 'visible', timeout: 10_000 })

      const authRes = await fetch(authorizationUrl, { redirect: 'manual' })
      assert.equal(authRes.status, 302)
      const callbackUrl = authRes.headers.get('location')
      await authRes.body?.cancel().catch(() => {})

      await cbInput.fill(callbackUrl)
      const [finishRes] = await Promise.all([
        ctxFallback.page.waitForResponse((r) => r.url().includes('/oauth/finish') && r.request().method() === 'POST'),
        ctxFallback.page.getByRole('button', { name: /完成|提交|确认|Complete|Submit|Finish/i }).first().click(),
      ])
      assert.equal(finishRes.status(), 200)
      trackOAuthTokens(ctx.secrets, oauth)
      await fbRow.getByText(/已授权|Authorized/i).first().waitFor({ state: 'visible', timeout: 10_000 })

      const [signoutRes] = await Promise.all([
        ctxFallback.page.waitForResponse((r) => r.url().includes('/oauth/signout') && r.request().method() === 'POST'),
        (async () => {
          await fbRow.getByRole('button', { name: /退出|注销|取消授权|Sign out|Disconnect|Revoke/i }).first().click()
          const dlg = ctxFallback.page.getByRole('dialog').first()
          if ((await dlg.count()) > 0 && (await dlg.isVisible())) {
            await dlg.getByRole('button', { name: /确认|退出|注销|Confirm|Sign out|Revoke/i }).first().click()
          }
        })(),
      ])
      assert.equal(signoutRes.status(), 200)
      assert.equal((await env.http.get(`/api/v1/mcp-servers/${serverId}`)).body.server.authStatus, 'signed_out')
      assertCleanPageErrors(pageWrap, 'T3-PW-25')
      assertCleanPageErrors(ctxFallback, 'T3-PW-25-fb')
    },
  })

  registry.add({
    id: 'T3-PW-26',
    tier: 3,
    features: [1, 2, 7, 25],
    title: 'Web UI role exclusion x binding API x per-Super-Agent Matrix & BotCreate/Agents sync',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      const seed = await env.http.post('/api/v1/mcp-servers', {
        slug: 'pw26-srv',
        name: 'PW26 Matrix Server',
        transport: 'streamable-http',
        url: 'https://pw26.example.com/mcp',
        authType: 'none',
        cachedTools: [{ name: 'echo' }, { name: 'add' }],
      })
      assert.equal(seed.status, 201)
      const serverId = seed.json.server.id

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      env.registerCleanup(() => pageWrap.close())
      const { page } = pageWrap
      await navigateToMcpSettings(page)

      const row = await findServerRow(page, 'PW26 Matrix Server')
      const bindBtn = row.getByRole('button', { name: /绑定|授权|Agent|Binding/i }).first()
      if ((await bindBtn.count()) > 0) await bindBtn.click()

      await page.getByText(/Anywhere|chief/i).first().waitFor({ state: 'visible', timeout: 10_000 })
      const matrixScope = (await page.getByRole('dialog').count()) > 0 ? page.getByRole('dialog').last() : page.locator('main')
      assert.equal(await matrixScope.getByText(/信息源Bot|简报Bot|监控员|报告员|ag_monitor|ag_reporter/).count(), 0)

      const chiefRow = page.locator('label, tr, li, div').filter({ hasText: /Anywhere|chief/i }).last()
      const chiefToggle = chiefRow.getByRole('checkbox').or(chiefRow.getByRole('switch')).first()
      await Promise.all([
        page.waitForResponse((r) => r.url().includes('/bindings/chief') && r.request().method() === 'PUT'),
        chiefToggle.click(),
      ])

      const custBtn = chiefRow.getByRole('button', { name: /工具|白名单|自定义|Tools|Allowlist|Customize/i }).first()
      if ((await custBtn.count()) > 0) await custBtn.click()
      const echoCb = page.getByRole('checkbox', { name: /\becho\b/i }).first()
      const addCb = page.getByRole('checkbox', { name: /\badd\b/i }).first()
      if (!(await echoCb.isChecked())) await echoCb.click()
      if (await addCb.isChecked()) await addCb.click()
      const saveBtn = page.getByRole('button', { name: /保存|应用|Save|Apply/i }).first()
      if ((await saveBtn.count()) > 0) {
        await Promise.all([
          page.waitForResponse((r) => r.url().includes('/bindings/chief') && r.request().method() === 'PUT'),
          saveBtn.click(),
        ])
      }

      const chiefBindings = await env.http.get(`/api/v1/mcp-servers/${serverId}/bindings`)
      assert.deepEqual(chiefBindings.json.bindings[0].allowedTools, ['echo'])

      // BotCreate UI
      await page.goto(`${env.webUrl}/?lang=zh#/chat`, { waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: /新建 Bot|New Bot/i }).first().click()
      const dlg = page.getByRole('dialog').first()
      await dlg.waitFor({ state: 'visible', timeout: 10_000 })
      await dlg.locator('#chat-bot-name').fill('PW26 Bot')
      const opt = dlg.locator('label, div, li').filter({ hasText: /PW26 Matrix Server|pw26-srv/ }).last()
      await opt.getByRole('checkbox').or(opt.getByRole('switch')).first().click()

      const [botRes] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/api/v1/bots') && r.request().method() === 'POST'),
        dlg.getByRole('button', { name: /^创建$|^Create$/i }).first().click(),
      ])
      assert.equal(botRes.status(), 201)
      const botId = (await botRes.json()).agent.id

      await waitFor(async () => {
        const b = await env.http.get(`/api/v1/bots/${botId}/mcp-servers`)
        return b.status === 200 && b.json.bindings.some((x) => x.serverId === serverId && x.enabled === true)
      }, 'PW26 bot binding persisted')

      await page.goto(`${env.webUrl}/?lang=zh#/settings/agents`, { waitUntil: 'domcontentloaded' })
      for (const worker of ['监控员', '报告员']) {
        const wRow = page.locator('tr, li, div').filter({ hasText: worker }).last()
        if ((await wRow.count()) > 0) {
          assert.equal(await wRow.getByRole('button', { name: /MCP/i }).count(), 0)
        }
      }
      assertCleanPageErrors(pageWrap, 'T3-PW-26')
    },
  })

  registry.add({
    id: 'T3-PW-27',
    tier: 3,
    features: [3, 9, 24, 25],
    title: 'Web UI CRUD/concurrency conflicts + SSRF error display + stale binding cleanup',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: true, browser: true, config: allowLoopbackConfig() })
      const botRes = await env.http.post('/api/v1/bots', { name: 'PW27 Temp Bot' })
      assert.equal(botRes.status, 201)
      const botId = botRes.json.agent.id

      const seed = await env.http.post('/api/v1/mcp-servers', {
        slug: 'pw27-imds',
        name: 'PW27 IMDS Server',
        transport: 'streamable-http',
        url: 'http://169.254.169.254/mcp',
        authType: 'none',
      })
      assert.equal(seed.status, 201)
      const serverId = seed.json.server.id
      await env.http.put(`/api/v1/bots/${botId}/mcp-servers/${serverId}`, { enabled: true })

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      env.registerCleanup(() => pageWrap.close())
      const { page } = pageWrap
      await navigateToMcpSettings(page)

      // 1. Reserved slug 'anywhere' rejected inline
      await page.getByRole('button', { name: /添加|新建|Add|New/i }).first().click()
      const addDlg = page.getByRole('dialog').first()
      const customTab = addDlg.getByRole('tab', { name: /自定义|手动|Custom|Manual/i }).first()
      if ((await customTab.count()) > 0) await customTab.click()
      await fillLabeledInput(addDlg, /Slug|标识|代号/i, 'anywhere')
      await fillLabeledInput(addDlg, /名称|Name/i, 'Reserved')
      await selectLabeledOption(addDlg, /传输|协议|Transport/i, 'streamable-http', /Streamable/i)
      await fillLabeledInput(addDlg, /URL|地址|端点/i, 'https://example.com/mcp')
      await addDlg.getByRole('button', { name: /保存|创建|添加|Save|Create|Add/i }).first().click()
      await addDlg.getByRole('alert').or(addDlg.getByText(/保留|reserved|anywhere/i)).first().waitFor({ state: 'visible', timeout: 5000 })
      await addDlg.getByRole('button', { name: /取消|关闭|Cancel|Close/i }).first().click()

      // 2. Stale version 409 on Edit modal
      const row = await findServerRow(page, 'PW27 IMDS Server')
      await row.getByRole('button', { name: /编辑|Edit/i }).first().click()
      const editDlg = page.getByRole('dialog').first()
      await editDlg.waitFor({ state: 'visible', timeout: 10_000 })
      assert.equal((await env.http.patch(`/api/v1/mcp-servers/${serverId}`, { version: 1, name: 'PW27 Concurrent' })).status, 200)
      await fillLabeledInput(editDlg, /名称|Name/i, 'PW27 Stale Edit')
      const [staleRes] = await Promise.all([
        page.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${serverId}`) && r.request().method() === 'PATCH'),
        editDlg.getByRole('button', { name: /保存|更新|Save|Update/i }).first().click(),
      ])
      assert.equal(staleRes.status(), 409)
      await editDlg.getByRole('alert').first().waitFor({ state: 'visible', timeout: 5000 })
      await editDlg.getByRole('button', { name: /取消|关闭|Cancel|Close/i }).first().click()

      // 3. SSRF IMDS Test Connection displays error cleanly
      const row2 = await findServerRow(page, 'PW27 Concurrent')
      await row2.getByRole('button', { name: /测试|Test/i }).first().click()
      await row2.getByText(/错误|失败|拒绝|拦截|Error|Failed|SSRF|blocked/i).first().waitFor({ state: 'visible', timeout: 10_000 })

      // 4. Delete bound Bot out-of-band -> SSE cleans up UI binding list
      assert.equal((await env.http.del(`/api/v1/bots/${botId}`)).status, 200)
      const bindBtn = row2.getByRole('button', { name: /绑定|授权|Agent|Binding/i }).first()
      if ((await bindBtn.count()) > 0) await bindBtn.click()
      await page.getByText('PW27 Temp Bot').waitFor({ state: 'hidden', timeout: 10_000 })
      assertCleanPageErrors(pageWrap, 'T3-PW-27')
    },
  })
}
