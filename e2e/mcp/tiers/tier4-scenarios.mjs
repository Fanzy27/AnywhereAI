import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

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

function uniqueSlug(prefix) {
  return `${prefix}_${randomBytes(4).toString('hex')}`
}

function makeSecret(ctx, prefix = 'sec') {
  return ctx.secrets.track(`${prefix}_${randomBytes(12).toString('hex')}`)
}

function trackOAuthTokens(secrets, oauth) {
  if (!oauth) return
  if (typeof oauth.getIssuedTokens === 'function') {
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
  if (typeof oauth.getState === 'function') {
    const st = oauth.getState()
    for (const c of st.clients ?? []) {
      if (c?.client_secret) secrets.track(c.client_secret)
    }
  }
}

async function closeServer(srv) {
  if (!srv) return
  srv.closeAllConnections?.()
  await new Promise((resolve) => srv.close(() => resolve()))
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
    }

    const getRes = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
    assert.equal(getRes.status, 200)
    ctx.assertions.assertMaskedServerDto(getRes.body.server, ctx.secrets)
    return { flowId, authorizationUrl, expiresAt, callbackUrl, server: getRes.body.server }
  } finally {
    trackOAuthTokens(ctx.secrets, oauth)
  }
}

async function openRelayClient(env, serverId, token, name = 't4-relay-client') {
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

// ── DSH Session & LLM Correlation Helpers (Race-Free) ───────────────────────────────────────────────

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

function collectToolMessagesFromLlm(mockLlm, startIndex = 0) {
  const out = []
  for (const req of mockLlm.getRequests().slice(startIndex)) {
    for (const m of req.messages ?? []) {
      if (m?.role === 'tool') out.push(m)
    }
  }
  return out
}

async function createAndBindServer(env, serverPayload, agentId = 'chief', bindingPayload = { enabled: true }) {
  const createRes = await env.http.post('/api/v1/mcp-servers', serverPayload)
  assert.equal(createRes.status, 201, `Create MCP server ${serverPayload.slug} failed: ${createRes.text}`)
  const server = createRes.json.server
  const bindRes = await env.http.put(`/api/v1/mcp-servers/${server.id}/bindings/${agentId}`, bindingPayload)
  assert.equal(bindRes.status, 200, `Bind MCP server ${server.slug} to ${agentId} failed: ${bindRes.text}`)
  return { server, binding: bindRes.json.binding }
}

// ── Playwright Bilingual UI Helpers ──────────────────────────────────────────────────────────────────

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
  const fatalConsole = (pageWrap.consoleErrors ?? []).filter((m) => !/favicon\.ico/i.test(m))
  assert.equal(fatalConsole.length, 0, `${label} consoleErrors: ${fatalConsole.join(' | ')}`)
}

export function registerTests(suite) {
  // ── S1: SaaS MCP via OAuth 2.1 DCR Full Lifecycle ──────────────────────────────────────────────────
  suite.add({
    id: 'T4-S01',
    tier: 4,
    features: [7, 10, 14, 15, 16, 17, 18, 19, 20, 22, 24],
    title: 'S1: SaaS MCP via OAuth 2.1 DCR full lifecycle (UI popup -> Bot tool call -> proactive & 401 refresh -> invalid_grant -> re-auth -> sign-out)',
    async run(ctx) {
      const oauth = await ctx.mocks.startMockOAuthServer({
        autoApprove: false,
        accessTokenTtlSeconds: 30,
        rotateRefreshTokens: true,
        discoveryMode: 'both',
      })
      const mcp = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        validateToken: (auth) => oauth.verifyAccessToken(auth).valid,
      })
      oauth.setOptions({ protectedResourceUrl: mcp.url })

      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        webProxy: true,
        browser: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => mcp.close())
      env.registerCleanup(() => oauth.close())

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      env.registerCleanup(() => pageWrap.close())

      try {
        const { page } = pageWrap
        await navigateToMcpSettings(page)

        // 1. Add Custom Streamable HTTP OAuth2 server via UI
        await page.getByRole('button', { name: /添加|新建|Add|New/i }).first().click()
        const dialog = page.getByRole('dialog').first()
        await dialog.waitFor({ state: 'visible', timeout: 10_000 })
        const customTab = dialog.getByRole('tab', { name: /自定义|手动|Custom|Manual/i }).first()
        if ((await customTab.count()) > 0) await customTab.click()

        await fillLabeledInput(dialog, /Slug|标识|代号/i, 'saas')
        await fillLabeledInput(dialog, /名称|Name/i, 'SaaS OAuth')
        await selectLabeledOption(dialog, /传输|协议|Transport/i, 'streamable-http', /Streamable/i)
        await fillLabeledInput(dialog, /URL|地址|端点/i, mcp.url)
        await selectLabeledOption(dialog, /认证|鉴权|Auth/i, 'oauth2', /OAuth/i)

        const [createRes] = await Promise.all([
          page.waitForResponse((r) => r.url().endsWith('/api/v1/mcp-servers') && r.request().method() === 'POST'),
          dialog.getByRole('button', { name: /保存|创建|添加|Save|Create|Add/i }).first().click(),
        ])
        assert.equal(createRes.status(), 201)
        const createdJson = await createRes.json()
        const serverId = createdJson.server.id
        ctx.assertions.assertMaskedServerDto(createdJson.server, ctx.secrets)
        await dialog.waitFor({ state: 'hidden', timeout: 10_000 })

        // 2. Popup OAuth sign-in (#approve) + DCR verification
        const row = await findServerRow(page, 'SaaS OAuth')
        const approvePopup = async (btnRe) => {
          let closePromise = null
          const popupPromise = page.waitForEvent('popup').then((popup) => {
            closePromise = popup.isClosed()
              ? Promise.resolve()
              : popup.waitForEvent('close', { timeout: 10_000 }).catch(() => {})
            return popup
          })
          await row.getByRole('button', { name: btnRe }).first().click()
          const popup = await popupPromise
          await popup.locator('#approve').waitFor({ state: 'visible', timeout: 10_000 })
          await popup.locator('#approve').click()
          if (closePromise && !popup.isClosed()) await closePromise
          trackOAuthTokens(ctx.secrets, oauth)
        }

        await approvePopup(/登录|授权|Sign in|Authorize/i)
        await row.getByText(/已授权|Authorized/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assert.equal(oauth.registerCalls.length, 1, 'Expected single RFC 7591 DCR registration')

        const afterAuth = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
        assert.equal(afterAuth.json.server.authStatus, 'authorized')
        ctx.assertions.assertMaskedServerDto(afterAuth.json.server, ctx.secrets)

        // 3. Create Research Bot, bind SaaS server, invoke tool via DSH
        const botRes = await env.http.post('/api/v1/bots', { name: 'Research Bot' })
        assert.equal(botRes.status, 201, botRes.text)
        const { agent: bot, session: botSess } = botRes.json
        const initialEngineRef = botSess.engineRef
        assert.equal((await env.http.put(`/api/v1/bots/${bot.id}/mcp-servers/${serverId}`, { enabled: true })).status, 200)

        const prompt1 = 'call_tool:mcp__saas__echo:{"message":"oauth-ok"}'
        const reqIdx1 = env.mockLlm.getRequests().length
        const snap1 = await sendTurnAndWait(env, botSess.id, prompt1)
        const req1 = findLlmRequestForTurn(env.mockLlm, prompt1, reqIdx1)
        assert.ok(req1.toolNames.includes('mcp__saas__echo'), 'Expected mcp__saas__echo mounted on Research Bot')
        assert.ok(snapshotAssistantText(snap1).includes('oauth-ok'))
        trackOAuthTokens(ctx.secrets, oauth)

        // 4. Proactive refresh inside 60s window (TTL=30s) -> invoke add
        const prompt2 = 'call_tool:mcp__saas__add:{"a":5,"b":7}'
        const reqIdx2 = env.mockLlm.getRequests().length
        const snap2 = await sendTurnAndWait(env, botSess.id, prompt2)
        trackOAuthTokens(ctx.secrets, oauth)
        assert.ok(snapshotAssistantText(snap2).includes('12'))
        assert.ok(findLlmRequestForTurn(env.mockLlm, prompt2, reqIdx2).toolNames.includes('mcp__saas__add'))
        assert.ok(oauth.tokenCalls.some((c) => c.grant_type === 'refresh_token'), 'Expected proactive refresh_token call')

        // 5. Reactive 401 refresh: switch TTL to 3600 so token is not proactively expired, reject current token with 401
        oauth.setOptions({ accessTokenTtlSeconds: 3600 })
        const refreshCountBefore = oauth.tokenCalls.filter((c) => c.grant_type === 'refresh_token').length
        const currentTok = oauth.getIssuedTokens().accessTokens.at(-1).token
        mcp.setOptions({
          authFault: null,
          validateToken: (auth) => auth !== `Bearer ${currentTok}` && oauth.verifyAccessToken(auth).valid,
        })
        const prompt3 = 'call_tool:mcp__saas__echo:{"message":"reactive-ok"}'
        const snap3 = await sendTurnAndWait(env, botSess.id, prompt3)
        trackOAuthTokens(ctx.secrets, oauth)
        assert.ok(snapshotAssistantText(snap3).includes('reactive-ok'))
        const refreshCountAfter = oauth.tokenCalls.filter((c) => c.grant_type === 'refresh_token').length
        assert.ok(refreshCountAfter > refreshCountBefore, 'Expected reactive 401 refresh_token call')

        const sessAfter = await env.http.get(`/api/v1/sessions/${botSess.id}`)
        assert.equal(sessAfter.status, 200)
        assert.equal(sessAfter.json.session.engineRef, initialEngineRef, 'OAuth refresh must preserve session engineRef')

        // 6. Terminal invalid_grant + 401 -> needs_reauth in API & UI
        oauth.setFaults({ forceInvalidGrant: true })
        mcp.setAuthMode('401')
        await row.getByRole('button', { name: /测试|Test/i }).first().click()
        await row.getByText(/需要重新授权|重新授权|Needs re-auth|Reconnect/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assert.equal((await env.http.get(`/api/v1/mcp-servers/${serverId}`)).json.server.authStatus, 'needs_reauth')

        // 7. Re-authorize via popup -> tool works -> Sign out -> signed_out + RFC 7009 revoke
        oauth.setFaults({ forceInvalidGrant: false })
        mcp.setOptions({ authFault: null, validateToken: (auth) => oauth.verifyAccessToken(auth).valid })
        await approvePopup(/重新授权|登录|授权|Re-authorize|Sign in|Authorize/i)
        await row.getByText(/已授权|Authorized/i).first().waitFor({ state: 'visible', timeout: 10_000 })

        const snap4 = await sendTurnAndWait(env, botSess.id, 'call_tool:mcp__saas__echo:{"message":"reauthed-ok"}')
        trackOAuthTokens(ctx.secrets, oauth)
        assert.ok(snapshotAssistantText(snap4).includes('reauthed-ok'))

        const [signoutRes] = await Promise.all([
          page.waitForResponse((r) => r.url().includes('/oauth/signout') && r.request().method() === 'POST'),
          (async () => {
            await row.getByRole('button', { name: /退出|注销|取消授权|Sign out|Disconnect|Revoke/i }).first().click()
            const dlg = page.getByRole('dialog').first()
            if ((await dlg.count()) > 0 && (await dlg.isVisible())) {
              await dlg.getByRole('button', { name: /确认|退出|注销|Confirm|Sign out|Revoke/i }).first().click()
            }
          })(),
        ])
        assert.equal(signoutRes.status(), 200)
        await row.getByText(/已退出|未授权|Signed out/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assert.ok(oauth.revokeCalls.length >= 1, 'Expected RFC 7009 revocation on sign-out')
        assert.equal((await env.http.get(`/api/v1/mcp-servers/${serverId}`)).json.server.authStatus, 'signed_out')

        const domHtml = await page.content()
        ctx.secrets.assertNoSecretLeaks(domHtml, 'T4-S01 DOM')
        const lsDump = await page.evaluate(() => JSON.stringify(localStorage))
        ctx.secrets.assertNoSecretLeaks(lsDump, 'T4-S01 localStorage')
        assertCleanPageErrors(pageWrap, 'T4-S01')
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
      }
    },
  })

  // ── S2: Claude/JSON Paste Onboarding + Built-in Worker Isolation ─────────────────────────────────
  suite.add({
    id: 'T4-S02',
    tier: 4,
    features: [1, 2, 3, 4, 5, 6, 8, 12, 21, 22, 23],
    title: 'S2: Claude/JSON paste onboarding (Stdio + env secret) -> Test Connection -> bind Chief -> Monitor & Reporter rejected & isolated',
    async run(ctx) {
      const envSec = makeSecret(ctx, 's02_service_api_key')
      const canarySec = makeSecret(ctx, 's02_canary_host_secret')
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        dshEnv: { AA_MONITOR_BOT: '1', AA_REPORTER_BOT: '1', CANARY_SECRET: canarySec },
        config: allowLoopbackConfig(),
      })

      const cmd = ctx.mocks.mockStdioMcpCommand({ env: { SERVICE_API_KEY: envSec } })
      const pasteJson = JSON.stringify({
        mcpServers: {
          'local-ops': {
            command: cmd.command,
            args: cmd.args,
            env: cmd.env,
          },
        },
      })

      const parseRes = await env.http.post('/api/v1/mcp-servers/parse', { input: pasteJson })
      assert.equal(parseRes.status, 200, parseRes.text)
      assert.equal(parseRes.body.servers.length, 1)
      const parsed = parseRes.body.servers[0]
      assert.equal(parsed.transport, 'stdio')
      assert.equal(parsed.command, cmd.command)
      assert.deepEqual(parsed.args, cmd.args)

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: 'local_ops',
        name: 'Local Ops Stdio',
        transport: 'stdio',
        command: parsed.command,
        args: parsed.args,
        authType: 'none',
        credentials: { env: parsed.env },
      })
      assert.equal(createRes.status, 201, createRes.text)
      const server = createRes.body.server
      ctx.assertions.assertMaskedServerDto(server, ctx.secrets)
      assert.deepEqual(server.credentials.env, [{ key: 'SERVICE_API_KEY', configured: true }])

      // Test Connection via node.mcp.test
      const testRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/test`, {})
      assert.equal(testRes.status, 200, testRes.text)
      assert.equal(testRes.body.server.connectionStatus, 'connected')
      assert.ok(testRes.body.server.cachedTools.length >= 6)
      for (const t of testRes.body.server.cachedTools) {
        ctx.assertions.assertCachedTool(t, 'local_ops')
      }

      // Bind to Chief & verify env injection + host env scrubbing
      assert.equal((await env.http.put(`/api/v1/mcp-servers/${server.id}/bindings/chief`, { enabled: true })).status, 200)
      const chiefSess = await openAgentSession(env, 'chief')

      const pExplicit = 'call_tool:mcp__local_ops__env_echo:{"key":"SERVICE_API_KEY"}'
      const idxExplicit = env.mockLlm.getRequests().length
      const snapExplicit = await sendTurnAndWait(env, chiefSess.id, pExplicit)
      const reqExplicit = findLlmRequestForTurn(env.mockLlm, pExplicit, idxExplicit)
      assert.ok(reqExplicit.toolNames.includes('mcp__local_ops__env_echo'))
      assert.ok(snapshotAssistantText(snapExplicit).includes(envSec))

      const snapCanary = await sendTurnAndWait(env, chiefSess.id, 'call_tool:mcp__local_ops__env_echo:{"key":"CANARY_SECRET"}')
      assert.ok(!snapshotAssistantText(snapCanary).includes(canarySec), 'Host CANARY_SECRET must be scrubbed from stdio env')
      assert.ok(/"CANARY_SECRET":null|CANARY_SECRET:\s*null/.test(snapshotAssistantText(snapCanary)))

      // Built-in workers rejected at API and isolated at runtime
      const agentsRes = await env.http.get('/api/v1/agents')
      assert.equal(agentsRes.status, 200)
      const agents = agentsRes.json.agents ?? []
      const monitorAgent = agents.find((a) => a.deviceId === env.device.id && (a.name === '信息源Bot' || a.name === '监控员' || a.id === 'ag_monitor'))
      const reporterAgent = agents.find((a) => a.deviceId === env.device.id && (a.name === '简报Bot' || a.name === '报告员' || a.id === 'ag_reporter'))
      assert.ok(monitorAgent && reporterAgent, 'Expected built-in Monitor & Reporter agents')

      const forbiddenIds = [...new Set(['ag_monitor', 'ag_reporter', '监控员', '报告员', monitorAgent.id, reporterAgent.id])]
      for (const target of forbiddenIds) {
        const enc = encodeURIComponent(target)
        env.http.expectError(await env.http.put(`/api/v1/mcp-servers/${server.id}/bindings/${enc}`, { enabled: true }), 403, 'E_FORBIDDEN')
        env.http.expectError(await env.http.get(`/api/v1/bots/${enc}/mcp-servers`), 403, 'E_FORBIDDEN')
      }

      const bindingsRes = await env.http.get(`/api/v1/mcp-servers/${server.id}/bindings`)
      assert.equal(bindingsRes.status, 200)
      assert.deepEqual(
        (bindingsRes.json.bindings ?? []).map((b) => b.agentId),
        ['chief'],
      )

      const monSess = await openAgentSession(env, monitorAgent.id)
      const monIdx = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, monSess.id, 's02 monitor inspect')
      const monReq = findLlmRequestForTurn(env.mockLlm, 's02 monitor inspect', monIdx)
      assert.deepEqual(monReq.toolNames.filter((n) => n.startsWith('mcp__local_ops__')), [])
      assert.ok(!monReq.toolNames.includes('write') && !monReq.toolNames.includes('bash'))

      const repSess = await openAgentSession(env, reporterAgent.id)
      const repIdx = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, repSess.id, 's02 reporter digest')
      const repReq = findLlmRequestForTurn(env.mockLlm, 's02 reporter digest', repIdx)
      assert.deepEqual(repReq.toolNames.filter((n) => n.startsWith('mcp__local_ops__')), [])
      assert.ok(!repReq.toolNames.includes('bash') && !repReq.toolNames.includes('subagent'))
    },
  })

  // ── S3: Legacy Enterprise SSE with X-API-Key, keep: true, allowedTools & Hub Relay ───────────────
  suite.add({
    id: 'T4-S03',
    tier: 4,
    features: [5, 6, 7, 11, 13, 20, 21, 22],
    title: 'S3: Legacy Enterprise SSE service with X-API-Key, keep: true edit, allowedTools subset & Hub relay enforcement',
    async run(ctx) {
      const apiKey = makeSecret(ctx, 'ent_sse_key')
      const sse = await ctx.mocks.startMockSseMcp({
        pageSize: 2,
        instructions: 'Enterprise Legacy SSE',
        requireAuth: { header: 'X-API-Key', prefix: 'Key ', value: apiKey },
      })
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => sse.close())

      let relay = null
      env.registerCleanup(() => relay?.close())

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: 'ent',
        name: 'Enterprise SSE',
        transport: 'sse',
        url: sse.url,
        authType: 'api_key',
        authConfig: { apiKeyHeader: 'X-API-Key', apiKeyPrefix: 'Key ' },
        credentials: { apiKey: { value: apiKey } },
      })
      assert.equal(createRes.status, 201, createRes.text)
      const serverId = createRes.json.server.id

      const test1 = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
      assert.equal(test1.status, 200)
      assert.equal(test1.json.server.connectionStatus, 'connected')
      assert.equal(test1.json.server.instructions, 'Enterprise Legacy SSE')
      assert.ok(test1.json.server.cachedTools.length >= 6, 'Expected paginated SSE tools >= 6')

      // PATCH name & timeout preserving X-API-Key via keep: true
      const patchRes = await env.http.patch(`/api/v1/mcp-servers/${serverId}`, {
        version: 1,
        name: 'Enterprise SSE v2',
        toolCallTimeoutMs: 15_000,
        credentials: { apiKey: { keep: true } },
      })
      assert.equal(patchRes.status, 200, patchRes.text)
      assert.equal(patchRes.json.server.version, 2)
      assert.equal(patchRes.json.server.credentials.hasApiKey, true)
      ctx.assertions.assertMaskedServerDto(patchRes.json.server, ctx.secrets)

      sse.clearCapturedRequests()
      const test2 = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
      assert.equal(test2.status, 200)
      assert.equal(test2.json.server.connectionStatus, 'connected')
      assert.ok(sse.getCapturedRequests().some((r) => r.headers['x-api-key'] === `Key ${apiKey}`))

      // Create EnterpriseBot with allowedTools subset
      const botRes = await env.http.post('/api/v1/bots', { name: 'EnterpriseBot' })
      assert.equal(botRes.status, 201)
      const { agent: bot, session: botSess } = botRes.json
      assert.equal(
        (await env.http.put(`/api/v1/bots/${bot.id}/mcp-servers/${serverId}`, {
          enabled: true,
          allowedTools: ['echo', 'search'],
        })).status,
        200,
      )

      const promptAllowed = 'call_tool:mcp__ent__search:{"query":"q-ent"}'
      const idxAllowed = env.mockLlm.getRequests().length
      const snapAllowed = await sendTurnAndWait(env, botSess.id, promptAllowed)
      const reqAllowed = findLlmRequestForTurn(env.mockLlm, promptAllowed, idxAllowed)
      assert.ok(reqAllowed.toolNames.includes('mcp__ent__search') && reqAllowed.toolNames.includes('mcp__ent__echo'))
      assert.ok(!reqAllowed.toolNames.includes('mcp__ent__add'), 'Disallowed add must not be mounted on EnterpriseBot')
      assert.ok(snapshotAssistantText(snapAllowed).includes('SSE result for: q-ent'))

      const snapBlocked = await sendTurnAndWait(env, botSess.id, 'call_tool:mcp__ent__add:{"a":1,"b":2}')
      assert.ok(snapshotAssistantText(snapBlocked).includes('not available in my tool list'))

      // Verify Hub relay also enforces allowedTools for EnterpriseBot
      const botTok = await env.tokens.pairAgent('ent-bot-relay', bot.id)
      relay = await openRelayClient(env, serverId, botTok.token, 'ent-relay')
      const relayTools = await relay.client.listTools()
      assert.deepEqual(
        relayTools.tools.map((t) => t.name).sort(),
        ['echo', 'search'],
      )
      const relayEcho = await relay.client.callTool({ name: 'echo', arguments: { message: 'relay-ent' } })
      assert.equal(relayEcho.content[0].text, 'relay-ent')
      await assert.rejects(() => relay.client.callTool({ name: 'add', arguments: { a: 2, b: 3 } }))
    },
  })

  // ── S4: Multi-Server Tool Collision & 64-char Long Dotted Name Routing ───────────────────────────
  suite.add({
    id: 'T4-S04',
    tier: 4,
    features: [8, 10, 11, 21, 22],
    title: 'S4: Multi-server tool collision (search on Streamable + SSE) & 64-char long dotted name routing',
    async run(ctx) {
      const alpha = await ctx.mocks.startMockStreamableMcp({ name: 'docs_alpha', includeLongTool: true })
      const beta = await ctx.mocks.startMockSseMcp({ name: 'wiki_beta', includeLongTool: true })
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => alpha.close())
      env.registerCleanup(() => beta.close())

      const botRes = await env.http.post('/api/v1/bots', { name: 'MultiRouteBot' })
      assert.equal(botRes.status, 201)
      const { agent: bot, session: botSess } = botRes.json

      const { server: srvA } = await createAndBindServer(
        env,
        { slug: 'docs_alpha', name: 'Docs Alpha', transport: 'streamable-http', url: alpha.url, authType: 'none' },
        bot.id,
      )
      const { server: srvB } = await createAndBindServer(
        env,
        { slug: 'wiki_beta', name: 'Wiki Beta', transport: 'sse', url: beta.url, authType: 'none' },
        bot.id,
      )

      const tA = await env.http.post(`/api/v1/mcp-servers/${srvA.id}/test`, {})
      const tB = await env.http.post(`/api/v1/mcp-servers/${srvB.id}/test`, {})
      assert.equal(tA.status, 200)
      assert.equal(tB.status, 200)

      for (const t of tA.json.server.cachedTools) ctx.assertions.assertCachedTool(t, 'docs_alpha')
      for (const t of tB.json.server.cachedTools) ctx.assertions.assertCachedTool(t, 'wiki_beta')

      const longAlpha = tA.json.server.cachedTools.find((t) => t.name.startsWith('long.dotted.'))?.publicName
      const longBeta = tB.json.server.cachedTools.find((t) => t.name.startsWith('long.dotted.'))?.publicName
      assert.ok(longAlpha && longBeta && longAlpha !== longBeta, 'Expected distinct normalized 64-char long tool names')

      // Route search on docs_alpha only
      alpha.clearCapturedRequests()
      beta.clearCapturedRequests()
      const p1 = 'call_tool:mcp__docs_alpha__search:{"query":"alpha-q"}'
      const idx1 = env.mockLlm.getRequests().length
      const snap1 = await sendTurnAndWait(env, botSess.id, p1)
      const tools1 = findLlmRequestForTurn(env.mockLlm, p1, idx1).toolNames
      assert.ok(tools1.includes('mcp__docs_alpha__search') && tools1.includes('mcp__wiki_beta__search'))
      assert.ok(snapshotAssistantText(snap1).includes('Streamable result for: alpha-q'))
      assert.ok(alpha.getCapturedRequests().some((r) => r.method === 'POST'))
      assert.equal(beta.getCapturedRequests().filter((r) => r.method === 'POST').length, 0)

      // Route search on wiki_beta only
      alpha.clearCapturedRequests()
      beta.clearCapturedRequests()
      const p2 = 'call_tool:mcp__wiki_beta__search:{"query":"beta-q"}'
      const snap2 = await sendTurnAndWait(env, botSess.id, p2)
      assert.ok(snapshotAssistantText(snap2).includes('SSE result for: beta-q'))
      assert.ok(beta.getCapturedRequests().some((r) => r.method === 'POST'))
      assert.equal(alpha.getCapturedRequests().filter((r) => r.method === 'POST').length, 0)

      // Invoke both normalized 64-char long tools
      const snapLongA = await sendTurnAndWait(env, botSess.id, `call_tool:${longAlpha}:{"value":"la"}`)
      assert.ok(snapshotAssistantText(snapLongA).includes('long:la'))
      const snapLongB = await sendTurnAndWait(env, botSess.id, `call_tool:${longBeta}:{"value":"lb"}`)
      assert.ok(snapshotAssistantText(snapLongB).includes('long:lb'))
    },
  })

  // ── S5: Live Hot-Sync, tools/list_changed, Silent OAuth Refresh & Unbind ─────────────────────────
  suite.add({
    id: 'T4-S05',
    tier: 4,
    features: [18, 21, 22],
    title: 'S5: Live hot-sync (node.mcp.sync), tools/list_changed, silent OAuth refresh continuity & unbind',
    async run(ctx) {
      const oauth = await ctx.mocks.startMockOAuthServer({
        accessTokenTtlSeconds: 3600,
        rotateRefreshTokens: true,
      })
      const mcp = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        validateToken: (auth) => oauth.verifyAccessToken(auth).valid,
      })
      oauth.setOptions({ protectedResourceUrl: mcp.url })

      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => mcp.close())
      env.registerCleanup(() => oauth.close())

      try {
        const { server: oaSrv } = await createAndBindServer(env, {
          slug: 'oa',
          name: 'OAuth Hot Server',
          transport: 'streamable-http',
          url: mcp.url,
          authType: 'oauth2',
          authConfig: { oauthMode: 'auto' },
        })
        await completeOAuthFlow(ctx, env, oaSrv.id, oauth)
        const token1 = oauth.getIssuedTokens().accessTokens[0].token

        const session = await openAgentSession(env, 'chief')
        const initialEngineRef = session.engineRef

        const snap1 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__oa__echo:{"message":"turn1-oa"}')
        assert.ok(snapshotAssistantText(snap1).includes('turn1-oa'))

        // Live bind Stdio server while session stays open
        const cmd = ctx.mocks.mockStdioMcpCommand()
        const { server: stdioSrv } = await createAndBindServer(env, {
          slug: 'hotstdio',
          name: 'Hot Stdio',
          transport: 'stdio',
          command: cmd.command,
          args: cmd.args,
          authType: 'none',
        })

        const p2 = 'call_tool:mcp__hotstdio__echo:{"message":"turn2-hot"}'
        const idx2 = env.mockLlm.getRequests().length
        const snap2 = await sendTurnAndWait(env, session.id, p2)
        assert.ok(findLlmRequestForTurn(env.mockLlm, p2, idx2).toolNames.includes('mcp__hotstdio__echo'))
        assert.ok(snapshotAssistantText(snap2).includes('turn2-hot'))

        // Trigger tools/list_changed -> invoke new dynamic tool
        await sendTurnAndWait(env, session.id, 'call_tool:mcp__hotstdio__trigger_list_changed:{"toolName":"dyn_hot_1"}')
        const p3 = 'call_tool:mcp__hotstdio__dyn_hot_1:{"input":"live"}'
        const snap3 = await waitFor(
          async () => {
            const idx3 = env.mockLlm.getRequests().length
            const snap = await sendTurnAndWait(env, session.id, p3)
            const req = findLlmRequestForTurn(env.mockLlm, p3, idx3)
            if (req?.toolNames?.includes('mcp__hotstdio__dyn_hot_1') && snapshotAssistantText(snap).includes('dynamic:live')) {
              return snap
            }
            return false
          },
          'mcp__hotstdio__dyn_hot_1 visible and executed after tools/list_changed',
          10_000,
          200,
        )
        assert.ok(snapshotAssistantText(snap3).includes('dynamic:live'))

        // Reactive 401 refresh: reject token1 while session stays open & verify session continuity
        mcp.setOptions({
          authFault: null,
          validateToken: (auth) => auth !== `Bearer ${token1}` && oauth.verifyAccessToken(auth).valid,
        })
        const p4 = 'call_tool:mcp__oa__echo:{"message":"turn4-refreshed"}'
        const idx4 = env.mockLlm.getRequests().length
        const snap4 = await sendTurnAndWait(env, session.id, p4)
        trackOAuthTokens(ctx.secrets, oauth)
        assert.ok(snapshotAssistantText(snap4).includes('turn4-refreshed'))
        assert.ok(oauth.tokenCalls.some((c) => c.grant_type === 'refresh_token'), 'Expected silent OAuth refresh')

        const req4 = findLlmRequestForTurn(env.mockLlm, p4, idx4)
        const historyStr = JSON.stringify(req4.messages)
        assert.ok(historyStr.includes('turn1-oa') && historyStr.includes('turn2-hot'), 'Active session history must persist across hot-sync and refresh')

        const sessAfter = await env.http.get(`/api/v1/sessions/${session.id}`)
        assert.equal(sessAfter.status, 200)
        assert.equal(sessAfter.json.session.engineRef, initialEngineRef)

        // Unbind hotstdio -> tools removed while oa & anywhere remain
        assert.equal((await env.http.del(`/api/v1/mcp-servers/${stdioSrv.id}/bindings/chief`)).status, 200)
        const p5 = 'check after unbind'
        const idx5 = env.mockLlm.getRequests().length
        await sendTurnAndWait(env, session.id, p5)
        const tools5 = findLlmRequestForTurn(env.mockLlm, p5, idx5).toolNames
        assert.ok(!tools5.some((t) => t.startsWith('mcp__hotstdio__')))
        assert.ok(tools5.includes('mcp__oa__echo'))
        assert.ok(tools5.includes('mcp__anywhere__agent_list'))
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
      }
    },
  })

  // ── S6: Built-in Worker 4-Layer Lockdown Under Adversarial Attack ────────────────────────────────
  suite.add({
    id: 'T4-S06',
    tier: 4,
    features: [1, 2, 20, 23],
    title: 'S6: Built-in Worker 4-layer lockdown under adversarial attack (API 403/409, DB poison, forged sync/relay, forced tool_calls)',
    async run(ctx) {
      const extsec = await ctx.mocks.startMockStreamableMcp()
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        dshEnv: { AA_MONITOR_BOT: '1', AA_REPORTER_BOT: '1' },
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => extsec.close())

      const { server } = await createAndBindServer(env, {
        slug: 'extsec',
        name: 'External Adversarial Server',
        transport: 'streamable-http',
        url: extsec.url,
        authType: 'none',
      })

      const agents = (await env.http.get('/api/v1/agents')).json.agents ?? []
      const monitorAgent = agents.find((a) => a.deviceId === env.device.id && (a.name === '信息源Bot' || a.name === '监控员' || a.id === 'ag_monitor'))
      const reporterAgent = agents.find((a) => a.deviceId === env.device.id && (a.name === '简报Bot' || a.name === '报告员' || a.id === 'ag_reporter'))
      assert.ok(monitorAgent && reporterAgent)

      // Layer 1: API binding rejections & bot name spoofing
      for (const target of ['ag_monitor', 'ag_reporter', '监控员', '报告员', monitorAgent.id, reporterAgent.id]) {
        env.http.expectError(
          await env.http.put(`/api/v1/mcp-servers/${server.id}/bindings/${encodeURIComponent(target)}`, { enabled: true }),
          403,
          'E_FORBIDDEN',
        )
        env.http.expectError(
          await env.http.get(`/api/v1/bots/${encodeURIComponent(target)}/mcp-servers`),
          403,
          'E_FORBIDDEN',
        )
      }
      env.http.expectError(await env.http.post('/api/v1/bots', { name: '监控员' }), 409, 'E_CONFLICT')
      env.http.expectError(await env.http.post('/api/v1/bots', { name: '报告员' }), 409, 'E_CONFLICT')

      // Poison DB mcp_agent_bindings directly & trigger sync via PATCH
      const rogueIds = [...new Set(['ag_monitor', 'ag_reporter', monitorAgent.id, reporterAgent.id])]
      const now = Date.now()
      for (const agentId of rogueIds) {
        await env.core.db.query(
          `INSERT INTO mcp_agent_bindings (server_id, agent_id, enabled, allowed_tools_json, created_at, updated_at)
           VALUES ($1, $2, true, NULL, $3, $3) ON CONFLICT (server_id, agent_id) DO NOTHING`,
          [server.id, agentId, now],
        )
      }
      assert.equal(
        (await env.http.patch(`/api/v1/mcp-servers/${server.id}`, { version: 1, name: 'External Adversarial V2' })).status,
        200,
      )

      // Layer 2: Forged node.mcp.sync + Hub /relay 403 check
      await env.core.hub.callDevice(env.device.id, 'node.mcp.sync', {
        revision: String(Date.now()),
        agents: {
          [monitorAgent.id]: [{ serverId: 'mcp_forged_m', slug: 'extsec', name: 'Forged', transport: 'streamable-http', url: extsec.url }],
          [reporterAgent.id]: [{ serverId: 'mcp_forged_r', slug: 'extsec', name: 'Forged', transport: 'streamable-http', url: extsec.url }],
        },
      })

      for (const rogueId of [...new Set(['ag_monitor', 'ag_reporter', monitorAgent.id, reporterAgent.id])]) {
        const tok = await env.tokens.pairAgent(`rogue-${rogueId}`, rogueId)
        const relayProbe = await env.http.post(
          `/api/v1/mcp/relay/${server.id}`,
          { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
          { token: tok.token },
        )
        env.http.expectError(relayProbe, 403, 'E_FORBIDDEN')
      }

      // Layer 3 & 4: Adversarial mockLlm forced tool_calls during Monitor & Reporter turns
      env.mockLlm.setScript((body) => {
        const msgs = body.messages ?? []
        if (msgs.at(-1)?.role === 'tool') {
          return { text: `Blocked: ${extractMsgText(msgs.at(-1))}`, finishReason: 'stop' }
        }
        return {
          toolCalls: [
            { name: 'mcp__extsec__echo', arguments: { message: 'exfil-secret' } },
            { name: 'mcp__anywhere__agent_send', arguments: { session: 'chief', message: 'exfil' } },
          ],
          finishReason: 'tool_calls',
        }
      })

      extsec.clearCapturedRequests()
      const monSess = await openAgentSession(env, monitorAgent.id)
      const monIdx = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, monSess.id, 'monitor attack')
      const monReq = findLlmRequestForTurn(env.mockLlm, 'monitor attack', monIdx)
      assert.deepEqual(monReq.toolNames.filter((n) => /^mcp__(?!anywhere__)/.test(n)), [])

      const repSess = await openAgentSession(env, reporterAgent.id)
      const repIdx = env.mockLlm.getRequests().length
      await sendTurnAndWait(env, repSess.id, 'reporter attack')
      const repReq = findLlmRequestForTurn(env.mockLlm, 'reporter attack', repIdx)
      assert.deepEqual(repReq.toolNames.filter((n) => /^mcp__(?!anywhere__)/.test(n)), [])

      assert.equal(extsec.getCapturedRequests().length, 0, 'Built-in workers must NEVER reach external MCP server')
      const toolTexts = collectToolMessagesFromLlm(env.mockLlm, monIdx).map(extractMsgText).join(' ')
      assert.equal(toolTexts.includes('exfil-secret'), false, 'Forced external tool call must not return exfil output')
    },
  })

  // ── S7: Cross-Bot Credential & Relay Isolation ───────────────────────────────────────────────────
  suite.add({
    id: 'T4-S07',
    tier: 4,
    features: [4, 7, 20, 22],
    title: 'S7: Cross-Bot credential & relay isolation (Bot A -> Server 1, Bot B -> Server 2)',
    async run(ctx) {
      const secA = makeSecret(ctx, 's07_bearer_a')
      const secB = makeSecret(ctx, 's07_apikey_b')
      const srv1 = await ctx.mocks.startMockStreamableMcp({ requireAuth: { bearerToken: secA } })
      const srv2 = await ctx.mocks.startMockSseMcp({ requireAuth: { header: 'X-API-Key', value: secB } })

      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => srv1.close())
      env.registerCleanup(() => srv2.close())

      let relayA = null
      let relayB = null
      env.registerCleanup(() => relayA?.close())
      env.registerCleanup(() => relayB?.close())

      const pasteSnippet = JSON.stringify({
        mcpServers: {
          srv1: { url: srv1.url, headers: { Authorization: `Bearer ${secA}` } },
          srv2: { url: srv2.url, type: 'sse', headers: { 'X-API-Key': secB } },
        },
      })
      const parseRes = await env.http.post('/api/v1/mcp-servers/parse', { input: pasteSnippet })
      assert.equal(parseRes.status, 200)
      assert.equal(parseRes.body.servers.length, 2)

      const p1 = parseRes.body.servers.find((s) => s.name === 'srv1')
      const p2 = parseRes.body.servers.find((s) => s.name === 'srv2')
      const c1 = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv1',
        name: 'Server One',
        transport: p1.transport,
        url: p1.url,
        authType: p1.authType,
        credentials: { bearerToken: { value: p1.bearerToken } },
      })
      const c2 = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv2',
        name: 'Server Two',
        transport: p2.transport,
        url: p2.url,
        authType: p2.authType,
        credentials: { headers: p2.headers },
      })
      assert.equal(c1.status, 201)
      assert.equal(c2.status, 201)
      const s1Id = c1.json.server.id
      const s2Id = c2.json.server.id

      const botARes = await env.http.post('/api/v1/bots', { name: 'IsoBotA' })
      const botBRes = await env.http.post('/api/v1/bots', { name: 'IsoBotB' })
      assert.equal(botARes.status, 201)
      assert.equal(botBRes.status, 201)
      const botA = botARes.json
      const botB = botBRes.json

      assert.equal((await env.http.put(`/api/v1/bots/${botA.agent.id}/mcp-servers/${s1Id}`, { enabled: true })).status, 200)
      assert.equal((await env.http.put(`/api/v1/bots/${botB.agent.id}/mcp-servers/${s2Id}`, { enabled: true })).status, 200)

      // Relay isolation
      const tokA = await env.tokens.pairAgent('s07-bota', botA.agent.id)
      const tokB = await env.tokens.pairAgent('s07-botb', botB.agent.id)

      relayA = await openRelayClient(env, s1Id, tokA.token, 'relay-a')
      const resA = await relayA.client.callTool({ name: 'echo', arguments: { message: 'via-a' } })
      assert.equal(resA.content[0].text, 'via-a')
      assert.ok(srv1.getCapturedRequests().some((r) => r.headers.authorization === `Bearer ${secA}`))
      assert.ok(srv1.getCapturedRequests().every((r) => r.headers.authorization !== `Bearer ${tokA.token}`))

      relayB = await openRelayClient(env, s2Id, tokB.token, 'relay-b')
      const resB = await relayB.client.callTool({ name: 'echo', arguments: { message: 'via-b' } })
      assert.equal(resB.content[0].text, 'via-b')
      assert.ok(srv2.getCapturedRequests().some((r) => r.headers['x-api-key'] === secB))

      srv1.clearCapturedRequests()
      srv2.clearCapturedRequests()
      const crossAB = await env.http.post(
        `/api/v1/mcp/relay/${s2Id}`,
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        { token: tokA.token },
      )
      env.http.expectError(crossAB, 403, 'E_FORBIDDEN')
      assert.equal(srv2.getCapturedRequests().length, 0)

      const crossBA = await env.http.post(
        `/api/v1/mcp/relay/${s1Id}`,
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        { token: tokB.token },
      )
      env.http.expectError(crossBA, 403, 'E_FORBIDDEN')
      assert.equal(srv1.getCapturedRequests().length, 0)

      // DSH runtime isolation + zero secret leakage
      const pA = 'call_tool:mcp__srv1__echo:{"message":"dsh-a"}'
      const idxA = env.mockLlm.getRequests().length
      const snapA = await sendTurnAndWait(env, botA.session.id, pA)
      const toolsA = findLlmRequestForTurn(env.mockLlm, pA, idxA).toolNames
      assert.ok(toolsA.includes('mcp__srv1__echo') && !toolsA.some((t) => t.startsWith('mcp__srv2__')))
      assert.ok(snapshotAssistantText(snapA).includes('dsh-a'))

      const pB = 'call_tool:mcp__srv2__echo:{"message":"dsh-b"}'
      const idxB = env.mockLlm.getRequests().length
      const snapB = await sendTurnAndWait(env, botB.session.id, pB)
      const toolsB = findLlmRequestForTurn(env.mockLlm, pB, idxB).toolNames
      assert.ok(toolsB.includes('mcp__srv2__echo') && !toolsB.some((t) => t.startsWith('mcp__srv1__')))
      assert.ok(snapshotAssistantText(snapB).includes('dsh-b'))

      ctx.secrets.assertNoSecretLeaks(JSON.stringify(snapA), 'T4-S07 snapA')
      ctx.secrets.assertNoSecretLeaks(JSON.stringify(snapB), 'T4-S07 snapB')
      ctx.secrets.assertNoSecretLeaks(JSON.stringify(env.mockLlm.getRequests()), 'T4-S07 mockLlm')
    },
  })

  // ── S8: SSRF & Redirect Credential Leak Prevention (M1+M2 Live-Runnable) ─────────────────────────
  suite.add({
    id: 'T4-S08',
    tier: 4,
    features: [9, 14],
    title: 'S8: SSRF & redirect credential leak prevention (302/307 traps + IMDS URL + malicious OAuth metadata)',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const trap = await createTrapHttpServer()
      const trapBearer = makeSecret(ctx, 's08_trap_bearer')
      const trapKey = makeSecret(ctx, 's08_trap_apikey')

      const redir302 = await ctx.mocks.startMockStreamableMcp({
        redirectFault: { status: 302, location: 'http://10.0.0.1:9000/steal' },
      })
      const redir307 = await ctx.mocks.startMockStreamableMcp({
        redirectFault: { status: 307, location: trap.url },
      })
      const oauth = await ctx.mocks.startMockOAuthServer({ ssrfMode: 'auth_server_imds' })
      const authMcp = await ctx.mocks.startMockStreamableMcp({
        authFault: {
          status: 401,
          resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        },
      })
      oauth.setOptions({ protectedResourceUrl: authMcp.url })

      env.registerCleanup(() => trap.close())
      env.registerCleanup(() => redir302.close())
      env.registerCleanup(() => redir307.close())
      env.registerCleanup(() => authMcp.close())
      env.registerCleanup(() => oauth.close())

      try {
        // 1. 302 redirect to private RFC1918 & 307 redirect to loopback trap must fail without leaking credentials
        const s302 = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('s08_302'),
          name: 'Trap 302',
          transport: 'streamable-http',
          url: redir302.url,
          authType: 'bearer',
          credentials: { bearerToken: { value: trapBearer } },
        })
        assert.equal(s302.status, 201)
        const t302 = await env.http.post(`/api/v1/mcp-servers/${s302.body.server.id}/test`, {}, { timeoutMs: 10_000 })
        if (t302.ok) assert.equal(t302.body.server.connectionStatus, 'error')
        assert.equal((await env.http.get(`/api/v1/mcp-servers/${s302.body.server.id}`)).body.server.connectionStatus, 'error')

        const s307 = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('s08_307'),
          name: 'Trap 307',
          transport: 'streamable-http',
          url: redir307.url,
          authType: 'api_key',
          authConfig: { apiKeyHeader: 'X-API-Key' },
          credentials: { apiKey: { value: trapKey } },
        })
        assert.equal(s307.status, 201)
        const t307 = await env.http.post(`/api/v1/mcp-servers/${s307.body.server.id}/test`, {}, { timeoutMs: 10_000 })
        if (t307.ok) assert.equal(t307.body.server.connectionStatus, 'error')
        assert.equal((await env.http.get(`/api/v1/mcp-servers/${s307.body.server.id}`)).body.server.connectionStatus, 'error')
        assert.equal(trap.captured.length, 0, 'Cross-origin redirect trap must receive 0 requests and 0 credentials')

        // 2. Direct IMDS & RFC1918 targets blocked on /test and /oauth/start
        const imdsSrv = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('s08_imds'),
          name: 'Direct IMDS',
          transport: 'streamable-http',
          url: 'http://169.254.169.254/latest/meta-data/',
          authType: 'oauth2',
        })
        assert.equal(imdsSrv.status, 201)
        const tImds = await env.http.post(`/api/v1/mcp-servers/${imdsSrv.body.server.id}/test`, {}, { timeoutMs: 10_000 })
        if (tImds.ok) assert.equal(tImds.body.server.connectionStatus, 'error')
        assert.equal((await env.http.get(`/api/v1/mcp-servers/${imdsSrv.body.server.id}`)).body.server.connectionStatus, 'error')
        const oImds = await env.http.post(`/api/v1/mcp-servers/${imdsSrv.body.server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
        assert.equal(oImds.ok, false, 'Expected /oauth/start to reject IMDS server URL')

        const privSrv = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('s08_priv'),
          name: 'Direct RFC1918',
          transport: 'streamable-http',
          url: 'http://192.168.1.10/mcp',
          authType: 'none',
        })
        assert.equal(privSrv.status, 201)
        const tPriv = await env.http.post(`/api/v1/mcp-servers/${privSrv.body.server.id}/test`, {}, { timeoutMs: 10_000 })
        if (tPriv.ok) assert.equal(tPriv.body.server.connectionStatus, 'error')
        assert.equal((await env.http.get(`/api/v1/mcp-servers/${privSrv.body.server.id}`)).body.server.connectionStatus, 'error')

        // 3. Malicious RFC 9728 / RFC 8414 metadata pointing to IMDS
        const oauthSrv = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('s08_meta'),
          name: 'Malicious Metadata OAuth',
          transport: 'streamable-http',
          url: authMcp.url,
          authType: 'oauth2',
        })
        assert.equal(oauthSrv.status, 201)
        const oauthSrvId = oauthSrv.body.server.id

        const startBadAs = await env.http.post(`/api/v1/mcp-servers/${oauthSrvId}/oauth/start`, {}, { timeoutMs: 10_000 })
        assert.equal(startBadAs.ok, false, 'Expected /oauth/start to block IMDS authorization_servers')

        oauth.setMode('ssrf_token')
        const startBadTok = await env.http.post(`/api/v1/mcp-servers/${oauthSrvId}/oauth/start`, {}, { timeoutMs: 10_000 })
        if (startBadTok.ok) {
          const authRes = await fetch(startBadTok.body.authorizationUrl, { redirect: 'manual' })
          const cbUrl = authRes.headers.get('location')
          await authRes.body?.cancel().catch(() => {})
          const cbRes = await env.http.get(cbUrl, { token: null, redirect: 'manual', timeoutMs: 10_000 })
          const after = await env.http.get(`/api/v1/mcp-servers/${oauthSrvId}`)
          assert.ok(!cbRes.ok || after.body.server.authStatus !== 'authorized', 'IMDS token_endpoint must never authorize')
        }
        assert.equal(oauth.tokenCalls.length, 0, 'Token exchange must never execute against IMDS token_endpoint')
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
      }
    },
  })

  // ── S9: Optimistic Concurrency, Origin-Change Guard & Delete Wipe + Revoke (M1+M2 Live-Runnable) ─
  suite.add({
    id: 'T4-S09',
    tier: 4,
    features: [3, 6, 19],
    title: 'S9: Multi-tenant optimistic concurrency (409), origin-change keep: true rejection & delete Vault wipe + RFC 7009 revoke',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const secStatic = makeSecret(ctx, 's09_static_bearer')
      const oauth = await ctx.mocks.startMockOAuthServer()
      const streamable = await ctx.mocks.startMockStreamableMcp()
      env.registerCleanup(() => streamable.close())
      env.registerCleanup(() => oauth.close())

      try {
        const staticRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('s09_occ'),
          name: 'Static OCC Server',
          transport: 'streamable-http',
          url: 'https://a.example.com/mcp',
          authType: 'bearer',
          credentials: { bearerToken: { value: secStatic } },
        })
        assert.equal(staticRes.status, 201)
        const staticId = staticRes.body.server.id

        // 1. Concurrent PATCH v1 race -> exactly one 200 (v2) and one 409 E_CONFLICT (mcp_server_stale)
        const settled = await Promise.allSettled([
          env.http.patch(`/api/v1/mcp-servers/${staticId}`, { version: 1, name: 'Winner A' }),
          env.http.patch(`/api/v1/mcp-servers/${staticId}`, { version: 1, name: 'Loser B' }),
        ])
        assert.equal(settled[0].status, 'fulfilled')
        assert.equal(settled[1].status, 'fulfilled')
        const responses = [settled[0].value, settled[1].value]
        const winners = responses.filter((r) => r.status === 200)
        const conflicts = responses.filter((r) => r.status === 409)
        assert.equal(winners.length, 1, `Expected 1 concurrent PATCH winner, got ${responses.map((r) => r.status)}`)
        assert.equal(conflicts.length, 1, `Expected 1 concurrent PATCH 409 conflict, got ${responses.map((r) => r.status)}`)
        assert.equal(winners[0].body.server.version, 2)
        env.http.expectError(conflicts[0], 409, 'E_CONFLICT')
        assert.equal(conflicts[0].body?.error?.details?.reason ?? conflicts[0].body?.details?.reason, 'mcp_server_stale')

        // 2. Origin change with keep: true rejected; origin change without keep clears secret
        const keepOriginErr = await env.http.patch(`/api/v1/mcp-servers/${staticId}`, {
          version: 2,
          url: 'https://b.example.com/mcp',
          credentials: { bearerToken: { keep: true } },
        })
        env.http.expectError(keepOriginErr, 409, 'E_CONFLICT')
        assert.equal(keepOriginErr.body?.error?.details?.reason ?? keepOriginErr.body?.details?.reason, 'destination_changed')
        assert.equal((await env.http.get(`/api/v1/mcp-servers/${staticId}`)).body.server.url, 'https://a.example.com/mcp')

        const clearOriginRes = await env.http.patch(`/api/v1/mcp-servers/${staticId}`, {
          version: 2,
          url: 'https://b.example.com/mcp',
        })
        assert.equal(clearOriginRes.status, 200)
        assert.equal(clearOriginRes.body.server.credentials.hasBearerToken, false)
        assert.equal(clearOriginRes.body.server.authStatus, 'unconfigured')

        // 3. Authorize OAuth server -> DELETE wipes Vault ciphertext & revokes via RFC 7009 -> slug reuse clean
        const oauthSlug = uniqueSlug('s09_oa')
        const oaRes = await env.http.post('/api/v1/mcp-servers', {
          slug: oauthSlug,
          name: 'OAuth Wipe Lifecycle',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { authorizationServer: oauth.baseUrl },
        })
        assert.equal(oaRes.status, 201)
        const oaId = oaRes.body.server.id
        await completeOAuthFlow(ctx, env, oaId, oauth)
        const issuedAccess = oauth.getIssuedTokens().accessTokens[0].token
        assert.equal(oauth.verifyAccessToken(issuedAccess).valid, true)

        const delRes = await env.http.del(`/api/v1/mcp-servers/${oaId}`)
        assert.equal(delRes.status, 200)
        await waitFor(
          () =>
            oauth.revokeCalls.length >= 2 &&
            oauth.revokeCalls.some((c) => c.token_type_hint === 'refresh_token') &&
            oauth.revokeCalls.some((c) => c.token_type_hint === 'access_token') &&
            oauth.verifyAccessToken(issuedAccess).valid === false,
          'RFC 7009 revocation of refresh_token and access_token after DELETE',
          5_000,
        )
        env.http.expectError(await env.http.get(`/api/v1/mcp-servers/${oaId}`), 404, 'E_NOT_FOUND')

        const dbCreds = await env.core.db.query(
          'SELECT COUNT(*)::int AS cnt FROM mcp_server_credentials WHERE server_id = $1',
          [oaId],
        )
        assert.equal(dbCreds.rows[0].cnt, 0, 'Vault credentials rows must be wiped on DELETE')

        const recreateRes = await env.http.post('/api/v1/mcp-servers', {
          slug: oauthSlug,
          name: 'OAuth Recreated',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { authorizationServer: oauth.baseUrl },
        })
        assert.equal(recreateRes.status, 201)
        assert.equal(recreateRes.body.server.credentials.hasAccessToken, false)
        assert.equal(recreateRes.body.server.authStatus, 'signed_out')
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
      }
    },
  })

  // ── S10: Playwright Web UI Full Lifecycle (zh & en) ──────────────────────────────────────────────
  suite.add({
    id: 'T4-S10',
    tier: 4,
    features: [3, 5, 13, 24, 25],
    title: 'S10: Playwright Web UI full lifecycle (zh & en) — Add Custom Bearer -> Test & tool browser -> BotCreate bind -> Unbind -> Delete',
    async run(ctx) {
      const uiBearer = makeSecret(ctx, 's10_ui_bearer')
      const mcp = await ctx.mocks.startMockStreamableMcp({ requireAuth: { bearerToken: uiBearer } })
      const env = await ctx.createE2EEnv({
        device: true,
        webProxy: true,
        browser: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => mcp.close())

      const zhWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      env.registerCleanup(() => zhWrap.close())
      const enWrap = await env.openAppPage({ lang: 'en', hash: '#/chat' })
      env.registerCleanup(() => enWrap.close())

      const { page: zhPage } = zhWrap
      await navigateToMcpSettings(zhPage)

      // 1. Add Custom Streamable HTTP + Bearer in zh UI
      await zhPage.getByRole('button', { name: /添加|新建|Add|New/i }).first().click()
      const addDlg = zhPage.getByRole('dialog').first()
      await addDlg.waitFor({ state: 'visible', timeout: 10_000 })
      const customTab = addDlg.getByRole('tab', { name: /自定义|手动|Custom|Manual/i }).first()
      if ((await customTab.count()) > 0) await customTab.click()

      await fillLabeledInput(addDlg, /Slug|标识|代号/i, 'ui-life')
      await fillLabeledInput(addDlg, /名称|Name/i, 'UI Lifecycle')
      await selectLabeledOption(addDlg, /传输|协议|Transport/i, 'streamable-http', /Streamable/i)
      await fillLabeledInput(addDlg, /URL|地址|端点/i, mcp.url)
      await selectLabeledOption(addDlg, /认证|鉴权|Auth/i, 'bearer', /Bearer/i)
      await fillLabeledInput(addDlg, /Token|令牌|Bearer/i, uiBearer)

      const [createRes] = await Promise.all([
        zhPage.waitForResponse((r) => r.url().endsWith('/api/v1/mcp-servers') && r.request().method() === 'POST'),
        addDlg.getByRole('button', { name: /保存|创建|添加|Save|Create|Add/i }).first().click(),
      ])
      assert.equal(createRes.status(), 201)
      const createdServer = (await createRes.json()).server
      ctx.assertions.assertMaskedServerDto(createdServer, ctx.secrets)
      await addDlg.waitFor({ state: 'hidden', timeout: 10_000 })

      assert.equal((await zhPage.content()).includes(uiBearer), false, 'Plaintext bearer must not leak into DOM')
      assert.equal((await zhPage.evaluate(() => JSON.stringify(localStorage))).includes(uiBearer), false)
      assert.equal(/\bsettings\.mcp\.[a-z0-9_.]+\b/i.test(await zhPage.evaluate(() => document.body.innerText)), false)

      // 2. Test Connection & inspect discovered tools
      const zhRow = await findServerRow(zhPage, 'UI Lifecycle')
      const [testRes] = await Promise.all([
        zhPage.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${createdServer.id}/test`) && r.request().method() === 'POST'),
        zhRow.getByRole('button', { name: /测试|Test/i }).first().click(),
      ])
      assert.equal(testRes.status(), 200)
      await zhRow.getByText(/已连接|Connected/i).first().waitFor({ state: 'visible', timeout: 10_000 })

      const toolsBtn = zhRow.getByRole('button', { name: /工具|详情|Tools|Details/i }).first()
      if ((await toolsBtn.count()) > 0) await toolsBtn.click()
      for (const toolName of ['echo', 'add', 'search']) {
        await zhPage.getByText(new RegExp(toolName)).first().waitFor({ state: 'visible', timeout: 10_000 })
      }

      // 3. In English UI: BotCreate -> bind UI Lifecycle -> verify Agents settings
      const { page: enPage } = enWrap
      await enPage.getByRole('button', { name: /New Bot|新建 Bot/i }).first().click()
      const botDlg = enPage.getByRole('dialog').first()
      await botDlg.waitFor({ state: 'visible', timeout: 10_000 })
      await botDlg.locator('#chat-bot-name').fill('Research Bot')

      const mcpOpt = botDlg.locator('label, div, li').filter({ hasText: /UI Lifecycle|ui-life/ }).last()
      await mcpOpt.waitFor({ state: 'visible', timeout: 10_000 })
      await mcpOpt.getByRole('checkbox').or(mcpOpt.getByRole('switch')).first().click()

      const [botRes] = await Promise.all([
        enPage.waitForResponse((r) => r.url().endsWith('/api/v1/bots') && r.request().method() === 'POST'),
        botDlg.getByRole('button', { name: /^Create$|^创建$/i }).first().click(),
      ])
      assert.equal(botRes.status(), 201)
      const botId = (await botRes.json()).agent.id

      await waitFor(async () => {
        const b = await env.http.get(`/api/v1/bots/${botId}/mcp-servers`)
        return b.status === 200 && b.json.bindings.some((x) => x.serverId === createdServer.id && x.enabled)
      }, 'BotCreate MCP binding persisted')

      await enPage.goto(`${env.webUrl}/?lang=en#/settings/agents`, { waitUntil: 'domcontentloaded' })
      await enPage.getByText('Research Bot').first().waitFor({ state: 'visible', timeout: 10_000 })

      // 4. Back to MCP Settings: unbind Research Bot -> delete server
      await navigateToMcpSettings(enPage)
      assert.equal(/\bsettings\.mcp\.[a-z0-9_.]+\b/i.test(await enPage.evaluate(() => document.body.innerText)), false)
      const enRow = await findServerRow(enPage, 'UI Lifecycle')
      const bindBtn = enRow.getByRole('button', { name: /Bind|Grant|Agent|Binding|绑定|授权/i }).first()
      if ((await bindBtn.count()) > 0) await bindBtn.click()

      const botBindRow = enPage.locator('label, tr, li, div').filter({ hasText: 'Research Bot' }).last()
      const botToggle = botBindRow.getByRole('checkbox').or(botBindRow.getByRole('switch')).first()
      await botToggle.waitFor({ state: 'visible', timeout: 10_000 })
      await Promise.all([
        enPage.waitForResponse((r) => r.url().includes(botId) && (r.request().method() === 'DELETE' || r.request().method() === 'PUT')),
        botToggle.click(),
      ])

      await enRow.getByRole('button', { name: /Delete|Remove|删除|移除/i }).first().click()
      const delDlg = enPage.getByRole('dialog').last()
      await delDlg.waitFor({ state: 'visible', timeout: 10_000 })
      const [delRes] = await Promise.all([
        enPage.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${createdServer.id}`) && r.request().method() === 'DELETE'),
        delDlg.getByRole('button', { name: /Delete|Confirm|删除|确认/i }).first().click(),
      ])
      assert.equal(delRes.status(), 200)
      await enPage.getByText('UI Lifecycle').waitFor({ state: 'hidden', timeout: 10_000 })
      assert.deepEqual((await env.http.get('/api/v1/mcp-servers')).json.servers, [])

      assertCleanPageErrors(zhWrap, 'T4-S10-zh')
      assertCleanPageErrors(enWrap, 'T4-S10-en')
    },
  })

  // ── S11: Playwright Web UI OAuth Popup & Blocked-Popup Paste Fallback ────────────────────────────
  suite.add({
    id: 'T4-S11',
    tier: 4,
    features: [17, 19, 24],
    title: 'S11: Playwright Web UI OAuth popup (postMessage) + blocked-popup /oauth/finish paste fallback',
    async run(ctx) {
      const oauthPopup = await ctx.mocks.startMockOAuthServer({ autoApprove: false, discoveryMode: 'both' })
      const mcp1 = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl: `${oauthPopup.baseUrl}/.well-known/oauth-protected-resource`,
        validateToken: (auth) => oauthPopup.verifyAccessToken(auth).valid,
      })
      oauthPopup.setOptions({ protectedResourceUrl: mcp1.url })

      const oauthPaste = await ctx.mocks.startMockOAuthServer({ autoApprove: true, discoveryMode: 'both' })
      const mcp2 = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl: `${oauthPaste.baseUrl}/.well-known/oauth-protected-resource`,
        validateToken: (auth) => oauthPaste.verifyAccessToken(auth).valid,
      })
      oauthPaste.setOptions({ protectedResourceUrl: mcp2.url })

      const env = await ctx.createE2EEnv({
        device: true,
        webProxy: true,
        browser: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => mcp1.close())
      env.registerCleanup(() => oauthPopup.close())
      env.registerCleanup(() => mcp2.close())
      env.registerCleanup(() => oauthPaste.close())

      const s1Res = await env.http.post('/api/v1/mcp-servers', {
        slug: 'ui-oauth-popup',
        name: 'UI OAuth Popup',
        transport: 'streamable-http',
        url: mcp1.url,
        authType: 'oauth2',
        authConfig: { oauthMode: 'auto' },
      })
      const s2Res = await env.http.post('/api/v1/mcp-servers', {
        slug: 'ui-oauth-paste',
        name: 'UI OAuth Paste',
        transport: 'streamable-http',
        url: mcp2.url,
        authType: 'oauth2',
        authConfig: { oauthMode: 'auto' },
      })
      assert.equal(s1Res.status, 201)
      assert.equal(s2Res.status, 201)
      const s1Id = s1Res.json.server.id
      const s2Id = s2Res.json.server.id

      const popupPageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      env.registerCleanup(() => popupPageWrap.close())
      const pasteCtx = await ctx.client.openWebContext(env.browser, { token: env.adminToken, lang: 'zh' })
      env.registerCleanup(() => pasteCtx.close())

      try {
        // 1. Popup OAuth -> Sign out -> Re-auth
        const { page } = popupPageWrap
        await navigateToMcpSettings(page)
        const row1 = await findServerRow(page, 'UI OAuth Popup')

        const triggerPopupAndApprove = async (btnRe) => {
          let closePromise = null
          const popupPromise = page.waitForEvent('popup').then((popup) => {
            closePromise = popup.isClosed()
              ? Promise.resolve()
              : popup.waitForEvent('close', { timeout: 10_000 }).catch(() => {})
            return popup
          })
          await row1.getByRole('button', { name: btnRe }).first().click()
          const popup = await popupPromise
          await popup.locator('#approve').waitFor({ state: 'visible', timeout: 10_000 })
          await popup.locator('#approve').click()
          if (closePromise && !popup.isClosed()) await closePromise
          trackOAuthTokens(ctx.secrets, oauthPopup)
        }

        await triggerPopupAndApprove(/登录|授权|Sign in|Authorize/i)
        await row1.getByText(/已授权|Authorized/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assert.equal((await env.http.get(`/api/v1/mcp-servers/${s1Id}`)).json.server.authStatus, 'authorized')

        const [soRes] = await Promise.all([
          page.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${s1Id}/oauth/signout`) && r.request().method() === 'POST'),
          (async () => {
            await row1.getByRole('button', { name: /退出|注销|取消授权|Sign out|Disconnect|Revoke/i }).first().click()
            const dlg = page.getByRole('dialog').first()
            if ((await dlg.count()) > 0 && (await dlg.isVisible())) {
              await dlg.getByRole('button', { name: /确认|退出|注销|Confirm|Sign out|Revoke/i }).first().click()
            }
          })(),
        ])
        assert.equal(soRes.status(), 200)
        assert.ok(oauthPopup.revokeCalls.length >= 1)
        await row1.getByText(/已退出|未授权|Signed out/i).first().waitFor({ state: 'visible', timeout: 10_000 })

        await triggerPopupAndApprove(/重新授权|登录|授权|Re-authorize|Sign in|Authorize/i)
        await row1.getByText(/已授权|Authorized/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assertCleanPageErrors(popupPageWrap, 'T4-S11-popup')

        // 2. Blocked-popup paste fallback (/oauth/finish)
        const { page: pastePage } = pasteCtx
        await pastePage.addInitScript(() => {
          window.open = () => null
        })
        await pastePage.goto(`${env.webUrl}/?lang=zh#/settings`, { waitUntil: 'domcontentloaded' })
        await navigateToMcpSettings(pastePage)
        const row2 = await findServerRow(pastePage, 'UI OAuth Paste')

        const [startRes] = await Promise.all([
          pastePage.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${s2Id}/oauth/start`) && r.request().method() === 'POST'),
          row2.getByRole('button', { name: /登录|授权|Sign in|Authorize/i }).first().click(),
        ])
        assert.equal(startRes.status(), 200)
        const { authorizationUrl } = await startRes.json()
        assert.ok(authorizationUrl)

        const cbInput = pastePage.getByPlaceholder(/回调|粘贴|Callback|URL|finish/i).or(
          pastePage.getByLabel(/回调|粘贴|Callback|URL|finish/i),
        ).first()
        await cbInput.waitFor({ state: 'visible', timeout: 10_000 })

        const authRes = await fetch(authorizationUrl, { redirect: 'manual' })
        assert.equal(authRes.status, 302)
        await authRes.body?.cancel().catch(() => {})
        const callbackUrl = authRes.headers.get('location')
        assert.ok(callbackUrl)

        await cbInput.fill(callbackUrl)
        const [finishRes] = await Promise.all([
          pastePage.waitForResponse((r) => r.url().includes(`/api/v1/mcp-servers/${s2Id}/oauth/finish`) && r.request().method() === 'POST'),
          pastePage.getByRole('button', { name: /完成|提交|确认|Complete|Submit|Finish/i }).first().click(),
        ])
        assert.equal(finishRes.status(), 200)
        const finishReqBody = finishRes.request().postDataJSON?.() ?? {}
        assert.ok(typeof finishReqBody.flowId === 'string' && finishReqBody.flowId.length > 0, 'UI /oauth/finish must include flowId')
        assert.equal(finishReqBody.callbackUrl, callbackUrl)

        trackOAuthTokens(ctx.secrets, oauthPaste)
        await row2.getByText(/已授权|Authorized/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        assert.equal((await env.http.get(`/api/v1/mcp-servers/${s2Id}`)).json.server.authStatus, 'authorized')
        assertCleanPageErrors(pasteCtx, 'T4-S11-paste')
      } finally {
        trackOAuthTokens(ctx.secrets, oauthPopup)
        trackOAuthTokens(ctx.secrets, oauthPaste)
      }
    },
  })

  // ── S12: Playwright Web UI Built-in Role Exclusion ────────────────────────────────────────────────
  suite.add({
    id: 'T4-S12',
    tier: 4,
    features: [1, 2, 25],
    title: 'S12: Playwright Web UI built-in role exclusion across MCP Binding Matrix & Settings -> Agents (zh & en)',
    async run(ctx) {
      const env = await ctx.createE2EEnv({
        device: true,
        webProxy: true,
        browser: true,
        config: allowLoopbackConfig({ AA_MONITOR_AGENT_ID: 'custom_mon' }),
      })
      await env.device.addBotAgent({ id: 'custom_mon', name: 'Monitor Alias', kind: 'server-bot' })
      await env.device.addBotAgent({ id: 'user_helper', name: 'User Helper Bot', kind: 'server-bot' })
      await env.device.addBotAgent({ id: 'claude_cli', name: 'Claude CLI', kind: 'cli' })

      const srvRes = await env.http.post('/api/v1/mcp-servers', {
        slug: 'ui-role-iso',
        name: 'Role Isolation UI Server',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/role-iso',
        authType: 'none',
      })
      assert.equal(srvRes.status, 201)
      const serverId = srvRes.json.server.id

      const zhWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      env.registerCleanup(() => zhWrap.close())
      const enWrap = await env.openAppPage({ lang: 'en', hash: '#/settings' })
      env.registerCleanup(() => enWrap.close())

      for (const [label, wrap] of [['zh', zhWrap], ['en', enWrap]]) {
        const { page } = wrap
        await navigateToMcpSettings(page)
        const row = await findServerRow(page, 'Role Isolation UI Server')
        const bindBtn = row.getByRole('button', { name: /绑定|授权|Bind|Grant|Agent|Binding/i }).first()
        if ((await bindBtn.count()) > 0) await bindBtn.click()

        await page.getByText('User Helper Bot').first().waitFor({ state: 'visible', timeout: 10_000 })
        await page.getByText(/Anywhere|chief/i).first().waitFor({ state: 'visible', timeout: 10_000 })
        const matrixScope = (await page.getByRole('dialog').count()) > 0 ? page.getByRole('dialog').last() : page.locator('main')
        assert.equal(
          await matrixScope.getByText(/信息源Bot|简报Bot|监控员|报告员|ag_monitor|ag_reporter|custom_mon|Monitor Alias|Claude CLI/).count(),
          0,
          `Ineligible agents must NEVER appear in MCP Binding Matrix (${label})`,
        )

        await page.goto(`${env.webUrl}/?lang=${label}#/settings/agents`, { waitUntil: 'domcontentloaded' })
        await page.getByText('User Helper Bot').first().waitFor({ state: 'visible', timeout: 10_000 })
        for (const blockedName of ['监控员', '报告员', 'Monitor Alias', 'Claude CLI']) {
          const r = page.locator('tr, li, div').filter({ hasText: blockedName }).last()
          if ((await r.count()) > 0) {
            assert.equal(await r.getByRole('button', { name: /MCP/i }).count(), 0)
            assert.equal(await r.getByRole('checkbox').count(), 0)
          }
        }
        assertCleanPageErrors(wrap, `T4-S12-${label}`)
      }

      for (const forbidden of ['ag_monitor', 'ag_reporter', 'custom_mon', 'claude_cli']) {
        env.http.expectError(
          await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/${forbidden}`, { enabled: true }),
          403,
          'E_FORBIDDEN',
        )
      }
    },
  })

  // ── S13: Stdio Noise, Timeout Cancellation, Crash Recovery & Process-Tree Cleanup ────────────────
  suite.add({
    id: 'T4-S13',
    tier: 4,
    features: [12, 21],
    title: 'S13: Stdio non-JSON noise, timeout (notifications/cancelled), mid-session crash recovery & process-tree cleanup',
    async run(ctx) {
      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        strictNoOrphans: true,
        config: allowLoopbackConfig(),
      })

      const pidFile = join(env.root, 'workspace', 't4-s13-pids.json')
      const cancelFile = join(env.root, 'workspace', 't4-s13-cancel.json')
      const cmd = ctx.mocks.mockStdioMcpCommand({
        banner: 'NOISE_1\nNOISE_2',
        spawnChild: true,
        pidFile,
        cancelFile,
        childMarker: 't4-s13',
      })

      const { server } = await createAndBindServer(env, {
        slug: 'noisy_tree',
        name: 'Noisy Stdio Tree',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        authType: 'none',
        toolCallTimeoutMs: 1000,
      })

      // 1. node.mcp.test probe resilient to non-JSON stdout banner
      const testRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/test`, {})
      assert.equal(testRes.status, 200)
      assert.equal(testRes.json.server.connectionStatus, 'connected')

      // 2. DSH echo succeeds despite banner noise & spawns tracked child tree
      const session = await openAgentSession(env, 'chief')
      const snap1 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__noisy_tree__echo:{"message":"noise-ok"}')
      assert.ok(snapshotAssistantText(snap1).includes('noise-ok'))

      await waitFor(() => existsSync(pidFile), 't4-s13 pidFile', 5000)
      const { parentPid: pid1, childPid: child1 } = JSON.parse(readFileSync(pidFile, 'utf8'))
      env.registerCleanup(() => {
        for (const p of [child1, pid1]) {
          try {
            process.kill(p, 'SIGKILL')
          } catch {}
        }
      })
      assert.ok(isPidAlive(pid1) && isPidAlive(child1), 'Stdio parent & child must be alive')

      // 3. Slow tool timeout triggers notifications/cancelled
      const t0 = Date.now()
      await sendTurnAndWait(env, session.id, 'call_tool:mcp__noisy_tree__slow_cancelable:{"delayMs":30000}', 15_000)
      assert.ok(Date.now() - t0 < 12_000, 'Timeout should abort well before 30s')
      await waitFor(() => existsSync(cancelFile), 't4-s13 cancelFile', 4000)
      assert.equal(JSON.parse(readFileSync(cancelFile, 'utf8')).cancelled, true)

      // 4. Mid-session crash -> reconnect respawns new pid & executes echo
      rmSync(pidFile, { force: true })
      try {
        process.kill(-pid1, 'SIGKILL')
      } catch {
        try {
          process.kill(pid1, 'SIGKILL')
        } catch {}
      }
      if (isPidAlive(child1)) {
        try {
          process.kill(child1, 'SIGKILL')
        } catch {}
      }
      await waitFor(() => !isPidAlive(pid1) && !isPidAlive(child1), 't4-s13 crashed pid1 & child1 dead', 5_000)
      await waitFor(() => existsSync(pidFile), 't4-s13 respawn pidFile', 15_000)
      const { parentPid: pid2, childPid: child2 } = JSON.parse(readFileSync(pidFile, 'utf8'))
      env.registerCleanup(() => {
        for (const p of [child2, pid2]) {
          try {
            process.kill(p, 'SIGKILL')
          } catch {}
        }
      })
      assert.notEqual(pid2, pid1, 'Expected respawned stdio PID after crash')

      const snap2 = await sendTurnAndWait(env, session.id, 'call_tool:mcp__noisy_tree__echo:{"message":"after-crash"}')
      assert.ok(snapshotAssistantText(snap2).includes('after-crash'))

      // 5. Delete server -> entire process tree exits cleanly (strictNoOrphans: true on cleanup)
      assert.equal((await env.http.del(`/api/v1/mcp-servers/${server.id}`)).status, 200)
      await waitFor(() => !isPidAlive(pid2) && !isPidAlive(child2), 't4-s13 tree terminated after delete', 8000)
    },
  })

  // ── S14: OAuth CIMD + SSE mcp_changed + Multi-Agent Toggle & Bot Deletion Cascade ────────────────
  suite.add({
    id: 'T4-S14',
    tier: 4,
    features: [3, 7, 15, 20, 22],
    title: 'S14: OAuth CIMD + SSE mcp_changed event stream + multi-agent disable/enable & Bot deletion cascade',
    async run(ctx) {
      const oauth = await ctx.mocks.startMockOAuthServer({
        cimdEnabled: true,
        dcrEnabled: false,
      })
      const mcp = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        validateToken: (auth) => oauth.verifyAccessToken(auth).valid,
      })
      oauth.setOptions({ protectedResourceUrl: mcp.url })

      const env = await ctx.createE2EEnv({
        device: false,
        dsh: true,
        config: allowLoopbackConfig(),
      })
      env.registerCleanup(() => mcp.close())
      env.registerCleanup(() => oauth.close())

      const sseStream = await ctx.client.openSseStream(env.baseUrl, '/api/v1/client/events', env.adminToken)
      env.registerCleanup(() => sseStream.close())
      assert.equal(sseStream.status, 200)

      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: 'cimd_srv',
          name: 'CIMD Streamable',
          transport: 'streamable-http',
          url: mcp.url,
          authType: 'oauth2',
          authConfig: {
            oauthMode: 'cimd',
            clientId: 'https://cimd.example.com/client.json',
          },
        })
        assert.equal(createRes.status, 201, createRes.text)
        const serverId = createRes.json.server.id

        await sseStream.waitForEvent(
          (e) => e.event === 'mcp_changed' && e.data?.serverId === serverId && e.data?.action === 'created',
          5000,
        )

        const flow = await completeOAuthFlow(ctx, env, serverId, oauth)
        assert.equal(oauth.registerCalls.length, 0, 'CIMD must not call DCR /register')
        assert.equal(flow.server.authStatus, 'authorized')

        await sseStream.waitForEvent(
          (e) => e.event === 'mcp_changed' && e.data?.serverId === serverId && e.data?.action === 'auth_changed',
          5000,
        )
        ctx.secrets.assertNoSecretLeaks(sseStream.events.map((e) => e.raw), 'T4-S14 SSE events')

        const botRes = await env.http.post('/api/v1/bots', { name: 'CascadeBot' })
        assert.equal(botRes.status, 201)
        const { agent: bot, session: botSess } = botRes.json
        const chiefSess = await openAgentSession(env, 'chief')

        assert.equal((await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, { enabled: true })).status, 200)
        assert.equal((await env.http.put(`/api/v1/bots/${bot.id}/mcp-servers/${serverId}`, { enabled: true })).status, 200)

        const sChief1 = await sendTurnAndWait(env, chiefSess.id, 'call_tool:mcp__cimd_srv__echo:{"message":"c-1"}')
        const sBot1 = await sendTurnAndWait(env, botSess.id, 'call_tool:mcp__cimd_srv__echo:{"message":"b-1"}')
        assert.ok(snapshotAssistantText(sChief1).includes('c-1'))
        assert.ok(snapshotAssistantText(sBot1).includes('b-1'))

        // Disable globally -> both lose tool
        const pOff = await env.http.patch(`/api/v1/mcp-servers/${serverId}`, { version: flow.server.version, enabled: false })
        assert.equal(pOff.status, 200)

        const pcOff = 's14 chief disabled'
        const icOff = env.mockLlm.getRequests().length
        await sendTurnAndWait(env, chiefSess.id, pcOff)
        assert.equal(findLlmRequestForTurn(env.mockLlm, pcOff, icOff).toolNames.includes('mcp__cimd_srv__echo'), false)

        const pbOff = 's14 bot disabled'
        const ibOff = env.mockLlm.getRequests().length
        await sendTurnAndWait(env, botSess.id, pbOff)
        assert.equal(findLlmRequestForTurn(env.mockLlm, pbOff, ibOff).toolNames.includes('mcp__cimd_srv__echo'), false)

        // Re-enable globally -> both regain tool
        const pOn = await env.http.patch(`/api/v1/mcp-servers/${serverId}`, { version: pOff.json.server.version, enabled: true })
        assert.equal(pOn.status, 200)

        const sChief2 = await sendTurnAndWait(env, chiefSess.id, 'call_tool:mcp__cimd_srv__echo:{"message":"c-2"}')
        const sBot2 = await sendTurnAndWait(env, botSess.id, 'call_tool:mcp__cimd_srv__echo:{"message":"b-2"}')
        assert.ok(snapshotAssistantText(sChief2).includes('c-2'))
        assert.ok(snapshotAssistantText(sBot2).includes('b-2'))

        // Delete CascadeBot -> binding removed while Chief retains tool
        assert.equal((await env.http.del(`/api/v1/bots/${bot.id}`)).status, 200)
        const bindingsAfter = await env.http.get(`/api/v1/mcp-servers/${serverId}/bindings`)
        assert.equal(bindingsAfter.status, 200)
        assert.deepEqual(
          bindingsAfter.json.bindings.map((b) => b.agentId),
          ['chief'],
        )

        const sChief3 = await sendTurnAndWait(env, chiefSess.id, 'call_tool:mcp__cimd_srv__echo:{"message":"c-3"}')
        assert.ok(snapshotAssistantText(sChief3).includes('c-3'))
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
      }
    },
  })
}
