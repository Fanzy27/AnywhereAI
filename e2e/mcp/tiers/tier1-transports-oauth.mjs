import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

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

async function startOriginCombinedMcpAndOAuth(streamable, oauth) {
  let combinedBaseUrl = ''

  const server = createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = urlObj.pathname
      const bodyBuf = await readRawBody(req)

      if (pathname === '/mcp') {
        const upstreamRes = await fetch(`${streamable.baseUrl}${req.url}`, {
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
        const rawText = await upstreamRes.text()
        res.writeHead(upstreamRes.status, resHeaders)
        res.end(rawText)
        return
      }

      const upstreamRes = await fetch(`${oauth.baseUrl}${req.url}`, {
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
      const outBody = ct.includes('application/json') ? rawText.replaceAll(oauth.baseUrl, combinedBaseUrl) : rawText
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
    mcpUrl: `${combinedBaseUrl}/mcp`,
    close: () => closeServer(server),
  }
}

export function registerTests(registry) {
  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 9 — SSRF-Safe HTTP Fetch & Redirect Guard (5 Tier 1 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't1-f09-loopback-streamable-allowed',
    tier: 1,
    features: [9],
    title: 'Loopback 127.0.0.1 Streamable HTTP MCP server is permitted for test connection',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp()
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('ssrf_sh'),
          name: 'Loopback Streamable',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
        assert.ok(srv.cachedTools.length >= 6)
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f09-loopback-sse-allowed',
    tier: 1,
    features: [9],
    title: 'Loopback 127.0.0.1 Legacy SSE MCP server is permitted for test connection',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const sse = await ctx.mocks.startMockSseMcp()
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('ssrf_sse'),
          name: 'Loopback SSE',
          transport: 'sse',
          url: sse.url,
          authType: 'none',
        })
        const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
        assert.ok(srv.cachedTools.some((t) => t.name === 'echo'))
      } finally {
        await sse.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f09-same-origin-redirect-without-creds',
    tier: 1,
    features: [9],
    title: 'Same-origin 307 redirect without credentials resolves and connects cleanly',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp()
      const proxy = createServer(async (req, res) => {
        try {
          const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
          if (urlObj.pathname === '/legacy') {
            res.writeHead(307, { location: '/mcp', 'content-type': 'text/plain' })
            res.end('Moved')
            return
          }
          const bodyBuf = await readRawBody(req)
          const upstreamRes = await fetch(`${streamable.baseUrl}${req.url ?? '/'}`, {
            method: req.method,
            headers: forwardHeaders(req.headers),
            body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
            redirect: 'manual',
          })
          const outHeaders = {}
          for (const [k, v] of upstreamRes.headers.entries()) {
            const lower = k.toLowerCase()
            if (lower === 'content-length' || lower === 'transfer-encoding') continue
            outHeaders[k] = v
          }
          res.writeHead(upstreamRes.status, outHeaders)
          res.end(Buffer.from(await upstreamRes.arrayBuffer()))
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
        proxy.once('error', reject)
        proxy.listen(0, '127.0.0.1', () => resolve())
      })
      const proxyPort = proxy.address().port
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('same_redir'),
          name: 'Same Origin Redirect',
          transport: 'streamable-http',
          url: `http://127.0.0.1:${proxyPort}/legacy`,
          authType: 'none',
        })
        const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
        assert.ok(srv.cachedTools.length >= 6)
      } finally {
        await closeServer(proxy).catch(() => {})
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f09-loopback-oauth-discovery-allowed',
    tier: 1,
    features: [9],
    title: 'Loopback OAuth discovery metadata endpoints are allowed during oauth/start',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ discoveryMode: 'rfc8414' })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        authFault: {
          status: 401,
          resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
          scope: 'mcp:read',
        },
      })
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('ssrf_oauth'),
          name: 'Loopback OAuth Discovery',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
        })
        assert.equal(createRes.status, 201)
        const startRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/oauth/start`, {})
        assert.equal(startRes.status, 200, `Expected 200 on /oauth/start: ${ctx.secrets.redact(startRes.text)}`)
        assert.ok(startRes.body.flowId && startRes.body.authorizationUrl && startRes.body.expiresAt > Date.now())
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f09-bounded-response-and-latency-recorded',
    tier: 1,
    features: [9],
    title: 'Bounded JSON response mode succeeds and records non-negative latency',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp({ enableJsonResponse: true })
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('bounded_json'),
          name: 'Bounded JSON Response',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
        assert.ok(typeof srv.lastLatencyMs === 'number' && srv.lastLatencyMs >= 0)
        assert.ok(srv.cachedTools.length >= 6)
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 10 — Streamable HTTP Transport (5 Tier 1 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't1-f10-stateful-session-id-and-protocol-header',
    tier: 1,
    features: [10],
    title: 'Stateful Streamable HTTP sends Mcp-Session-Id and Mcp-Protocol-Version on tools/list',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp({ stateful: true })
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('sh_stateful'),
          name: 'Stateful Streamable',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        await assertConnectedAfterTest(ctx, env, created.id, testRes)
        const captured = streamable.getCapturedRequests()
        assert.ok(captured.some((r) => r.method === 'POST'), 'Expected POST requests to Streamable endpoint')
        assert.ok(
          captured.some((r) => typeof r.headers['mcp-session-id'] === 'string' && r.headers['mcp-session-id'].length > 0),
          'Expected Mcp-Session-Id header on follow-up requests',
        )
        assert.ok(
          captured.some(
            (r) => typeof r.headers['mcp-protocol-version'] === 'string' && r.headers['mcp-protocol-version'].length > 0,
          ),
          'Expected Mcp-Protocol-Version header after initialize',
        )
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f10-stateless-json-response-mode',
    tier: 1,
    features: [10],
    title: 'Stateless Streamable HTTP with enableJsonResponse connects and populates cachedTools',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp({ stateful: false, enableJsonResponse: true })
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('sh_stateless'),
          name: 'Stateless JSON Streamable',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
        assert.ok(srv.cachedTools.some((t) => t.name === 'add'))
        assert.ok(srv.cachedTools.some((t) => t.name === 'echo'))
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f10-graceful-405-on-get-and-delete',
    tier: 1,
    features: [10],
    title: 'Streamable HTTP gracefully handles 405 Method Not Allowed on GET and DELETE',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp({ allowGet: false, allowDelete: false })
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('sh_405'),
          name: '405 Tolerant Streamable',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
        assert.ok(srv.cachedTools.length >= 6)
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f10-404-session-reinit-via-relay',
    tier: 1,
    features: [10, 20],
    title: 'Relay automatically re-initializes upstream Streamable HTTP session after 404 expiry',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp({ stateful: true })
      let relay = null
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sh_reinit'),
          name: 'Session Reinit Relay',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id

        const bindRes = await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, { enabled: true })
        assert.equal(bindRes.status, 200)

        const agentTok = await env.tokens.pairAgent('chief-reinit', 'chief')
        relay = await openRelayClient(env, serverId, agentTok.token)

        const echoRes = await relay.client.callTool({ name: 'echo', arguments: { message: 'before-expire' } })
        assert.equal(echoRes.content[0].text, 'before-expire')

        await streamable.expireSession()

        let saw404 = false
        try {
          await relay.client.callTool({ name: 'add', arguments: { a: 3, b: 4 } })
        } catch (err) {
          if (err?.code === 404 || /Session not found|404/i.test(String(err?.message ?? err))) {
            saw404 = true
          } else {
            throw err
          }
        }
        assert.equal(saw404, true, 'Relay must surface 404 when upstream stateful session expires')

        await relay.close().catch(() => {})
        relay = await openRelayClient(env, serverId, agentTok.token, 'e2e-relay-reinit')
        const addRes = await relay.client.callTool({ name: 'add', arguments: { a: 3, b: 4 } })
        assert.equal(addRes.content[0].text, '7')
        assert.ok(streamable.getSessionIds().length >= 1, 'Expected fresh upstream session after re-init')
      } finally {
        await relay?.close().catch(() => {})
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f10-bearer-auth-headers-forwarded',
    tier: 1,
    features: [10],
    title: 'Streamable HTTP forwards decrypted Bearer token and masks server DTO',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const tok = makeSecret(ctx, 'sh_bearer')
      const streamable = await ctx.mocks.startMockStreamableMcp({ requireAuth: { bearerToken: tok } })
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('sh_bearer'),
          name: 'Bearer Streamable',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'bearer',
          credentials: { bearerToken: { value: tok } },
        })
        const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
        assert.equal(srv.credentials.hasBearerToken, true)
        const captured = streamable.getCapturedRequests()
        assert.ok(captured.length > 0 && captured.every((r) => r.headers.authorization === `Bearer ${tok}`))
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 11 — Legacy SSE Transport (5 Tier 1 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't1-f11-sse-relative-endpoint-connect',
    tier: 1,
    features: [11],
    title: 'Legacy SSE transport resolves relative endpoint event and discovers tools',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const sse = await ctx.mocks.startMockSseMcp({ endpointMode: 'relative' })
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('sse_rel'),
          name: 'SSE Relative',
          transport: 'sse',
          url: sse.url,
          authType: 'none',
        })
        const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
        const names = srv.cachedTools.map((t) => t.name)
        assert.ok(names.includes('echo') && names.includes('add') && names.includes('search'))
      } finally {
        await sse.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f11-sse-same-origin-get-and-post',
    tier: 1,
    features: [11],
    title: 'Legacy SSE performs GET /sse followed by POST /messages?sessionId=...',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const sse = await ctx.mocks.startMockSseMcp({ endpointMode: 'relative' })
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('sse_flow'),
          name: 'SSE Flow',
          transport: 'sse',
          url: sse.url,
          authType: 'none',
        })
        await assertConnectedAfterTest(ctx, env, created.id, testRes)
        const captured = sse.getCapturedRequests()
        const getIdx = captured.findIndex((r) => r.method === 'GET' && r.pathname === '/sse')
        const postIdx = captured.findIndex((r) => r.method === 'POST' && r.pathname === '/messages')
        assert.ok(getIdx >= 0, 'Expected GET /sse')
        assert.ok(postIdx > getIdx, 'Expected POST /messages after GET /sse')
        assert.ok(captured[postIdx].path.includes('sessionId='), 'Expected sessionId query parameter on POST')
      } finally {
        await sse.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f11-sse-bearer-auth-get-and-post',
    tier: 1,
    features: [11],
    title: 'Legacy SSE forwards Bearer token on both GET /sse and POST /messages requests',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const tok = makeSecret(ctx, 'sse_bearer')
      const sse = await ctx.mocks.startMockSseMcp({ requireAuth: { bearerToken: tok } })
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('sse_bearer'),
          name: 'SSE Bearer',
          transport: 'sse',
          url: sse.url,
          authType: 'bearer',
          credentials: { bearerToken: { value: tok } },
        })
        await assertConnectedAfterTest(ctx, env, created.id, testRes)
        const captured = sse.getCapturedRequests()
        assert.ok(captured.some((r) => r.method === 'GET' && r.headers.authorization === `Bearer ${tok}`))
        assert.ok(captured.some((r) => r.method === 'POST' && r.headers.authorization === `Bearer ${tok}`))
      } finally {
        await sse.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f11-sse-custom-headers-auth',
    tier: 1,
    features: [11],
    title: 'Legacy SSE forwards custom headers credentials on SSE and POST requests',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const tenantKey = makeSecret(ctx, 'tenant_key')
      const sse = await ctx.mocks.startMockSseMcp({ requireAuth: { header: 'X-Tenant-Key', value: tenantKey } })
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('sse_hdr'),
          name: 'SSE Custom Headers',
          transport: 'sse',
          url: sse.url,
          authType: 'headers',
          credentials: { headers: [{ key: 'X-Tenant-Key', value: tenantKey }] },
        })
        const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
        assert.deepEqual(srv.credentials.headers, [{ key: 'X-Tenant-Key', configured: true }])
        const captured = sse.getCapturedRequests()
        assert.ok(captured.some((r) => r.method === 'GET' && r.headers['x-tenant-key'] === tenantKey))
        assert.ok(captured.some((r) => r.method === 'POST' && r.headers['x-tenant-key'] === tenantKey))
      } finally {
        await sse.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f11-sse-relay-tool-execution',
    tier: 1,
    features: [11, 20],
    title: 'Hub Streamable relay executes tools against a legacy SSE upstream server',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const sse = await ctx.mocks.startMockSseMcp()
      let relay = null
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sse_relay'),
          name: 'SSE Relay',
          transport: 'sse',
          url: sse.url,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id

        const bindRes = await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, { enabled: true })
        assert.equal(bindRes.status, 200)

        const agentTok = await env.tokens.pairAgent('chief-sse-relay', 'chief')
        relay = await openRelayClient(env, serverId, agentTok.token)

        const res = await relay.client.callTool({ name: 'add', arguments: { a: 10, b: 15 } })
        assert.equal(res.content[0].text, '25')
      } finally {
        await relay?.close().catch(() => {})
        await sse.close().catch(() => {})
      }
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 12 — Stdio Probe RPC (`node.mcp.test`) (5 Tier 1 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't1-f12-stdio-probe-rpc-dispatch-and-persist',
    tier: 1,
    features: [12],
    title: 'Stdio test dispatches node.mcp.test RPC and persists normalized public tool names',
    async run(ctx) {
      const slug = uniqueSlug('stdio_rpc')
      const env = await ctx.createE2EEnv({
        device: {
          mcpTestHandler: async () => ({
            ok: true,
            latencyMs: 12,
            serverInfo: { name: 'stdio-srv', version: '1.0.0' },
            protocolVersion: '2025-11-25',
            instructions: 'Hi',
            tools: [{ name: 'echo', publicName: `mcp__${slug}__echo`, description: 'Echo' }],
          }),
        },
        webProxy: false,
        browser: false,
      })

      const { created, testRes } = await createServerAndTest(env, {
        slug,
        name: 'Stdio RPC Test',
        transport: 'stdio',
        command: 'echo',
        args: ['hello'],
        authType: 'none',
      })
      const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
      assert.equal(env.device.calls.mcpTest.length, 1)
      assert.equal(srv.serverInfo?.name, 'stdio-srv')
      assert.equal(srv.instructions, 'Hi')
      assert.equal(srv.cachedTools.length, 1)
      assert.equal(srv.cachedTools[0].publicName, `mcp__${slug}__echo`)
    },
  })

  registry.add({
    id: 't1-f12-stdio-probe-real-mock-stdio-with-banner',
    tier: 1,
    features: [12],
    title: 'Stdio probe executes real mock-stdio-mcp with non-JSON banner noise resilience',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const demoSecret = makeSecret(ctx, 'demo_stdio_key')
      const slug = uniqueSlug('stdio_real')
      const cmd = ctx.mocks.mockStdioMcpCommand({
        banner: 'NOISE_BANNER_LINE_1\nNOISE_BANNER_LINE_2',
        env: { DEMO_KEY: demoSecret },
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
        transport.onerror = () => {
          // Ignore non-JSON stdout banner parse warnings
        }
        const client = new Client({ name: 'e2e-stdio-probe', version: '1.0.0' })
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

      const { created, testRes } = await createServerAndTest(env, {
        slug,
        name: 'Real Stdio Banner',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        authType: 'none',
        credentials: {
          env: Object.entries(cmd.env).map(([key, value]) => ({ key, value })),
        },
      })
      const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
      assert.equal(srv.instructions, 'Mock Stdio MCP Server')
      const rawNames = srv.cachedTools.map((t) => t.name)
      assert.ok(rawNames.includes('echo'))
      assert.ok(rawNames.includes('add'))
      assert.ok(rawNames.includes('env_echo'))
      assert.ok(rawNames.some((n) => n.startsWith('long.dotted.')))
      for (const tool of srv.cachedTools) {
        ctx.assertions.assertCachedTool(tool, slug)
      }
    },
  })

  registry.add({
    id: 't1-f12-stdio-probe-passes-cwd-args-env',
    tier: 1,
    features: [12],
    title: 'Stdio probe forwards command, args, cwd, and decrypted env in node.mcp.test RPC',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const apiSecret = makeSecret(ctx, 'stdio_api_secret')
      const workdir = mkdtempSync(join(env.root, 'stdio-cwd-'))
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('stdio_args'),
          name: 'Stdio Params Check',
          transport: 'stdio',
          command: '/usr/bin/env',
          args: ['--flag', 'val1'],
          cwd: workdir,
          authType: 'none',
          credentials: { env: [{ key: 'API_SECRET', value: apiSecret }] },
        })
        await assertConnectedAfterTest(ctx, env, created.id, testRes)
        assert.equal(env.device.calls.mcpTest.length, 1)
        const rpcParams = env.device.calls.mcpTest[0]
        assert.equal(rpcParams.serverId, created.id)
        assert.equal(rpcParams.transport, 'stdio')
        assert.equal(rpcParams.command, '/usr/bin/env')
        assert.deepEqual(rpcParams.args, ['--flag', 'val1'])
        assert.equal(rpcParams.cwd, workdir)
        assert.deepEqual(rpcParams.env, { API_SECRET: apiSecret })
      } finally {
        rmSync(workdir, { recursive: true, force: true })
      }
    },
  })

  registry.add({
    id: 't1-f12-stdio-probe-emits-sse-tested-event',
    tier: 1,
    features: [12],
    title: 'Stdio probe test connection emits mcp_changed tested event on client SSE stream',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const sseStream = await ctx.client.openSseStream(env.baseUrl, '/api/v1/client/events', env.adminToken)
      try {
        assert.equal(sseStream.status, 200)
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('stdio_sse'),
          name: 'Stdio SSE Event',
          transport: 'stdio',
          command: 'node',
          args: ['-v'],
          authType: 'none',
        })
        await assertConnectedAfterTest(ctx, env, created.id, testRes)
        const evt = await sseStream.waitForEvent(
          (e) => e.data?.type === 'mcp_changed' && e.data?.serverId === created.id && e.data?.action === 'tested',
          5000,
        )
        assert.equal(evt.data.action, 'tested')
      } finally {
        sseStream.close()
      }
    },
  })

  registry.add({
    id: 't1-f12-stdio-probe-masks-env-secrets',
    tier: 1,
    features: [12],
    title: 'Stdio probe response and subsequent GET strictly mask env secrets',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const secretVal = makeSecret(ctx, 'stdio_mask')
      const { created, testRes } = await createServerAndTest(env, {
        slug: uniqueSlug('stdio_mask'),
        name: 'Stdio Masking',
        transport: 'stdio',
        command: 'node',
        args: ['-e', '0'],
        authType: 'none',
        credentials: { env: [{ key: 'PRIVATE_KEY', value: secretVal }] },
      })
      const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
      assert.deepEqual(srv.credentials.env, [{ key: 'PRIVATE_KEY', configured: true }])
      const getRes = await env.http.get(`/api/v1/mcp-servers/${created.id}`)
      assert.equal(getRes.status, 200)
      ctx.assertions.assertMaskedServerDto(getRes.body.server, ctx.secrets)
      assert.deepEqual(getRes.body.server.credentials.env, [{ key: 'PRIVATE_KEY', configured: true }])
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 13 — Handshake, Version Negotiation, Paginated Discovery & Test Connection (5 Tier 1 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't1-f13-handshake-metadata-and-latency',
    tier: 1,
    features: [13],
    title: 'Test connection captures serverInfo, instructions, lastTestedAt, and lastLatencyMs',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        name: 'acme-mcp',
        version: '2.4.0',
        instructions: 'Use search',
      })
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('meta_srv'),
          name: 'Acme Server',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
        assert.deepEqual(srv.serverInfo, { name: 'acme-mcp', version: '2.4.0' })
        assert.equal(srv.instructions, 'Use search')
        assert.ok(typeof srv.lastTestedAt === 'number' && srv.lastTestedAt > 0)
        assert.ok(typeof srv.lastLatencyMs === 'number' && srv.lastLatencyMs >= 0)
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f13-protocol-version-negotiation',
    tier: 1,
    features: [13],
    title: 'Streamable HTTP negotiates protocol version 2025-11-25 successfully',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp({ requiredProtocolVersion: '2025-11-25' })
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug: uniqueSlug('proto_ver'),
          name: 'Protocol 2025-11-25',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        await assertConnectedAfterTest(ctx, env, created.id, testRes)
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f13-paginated-discovery-streamable',
    tier: 1,
    features: [13],
    title: 'Paginated tools/list on Streamable HTTP collects all pages and normalizes tools',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp({ pageSize: 2 })
      const slug = uniqueSlug('page_sh')
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug,
          name: 'Paginated Streamable',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
        assert.ok(srv.cachedTools.length >= 6, `Expected >= 6 tools across pages, got ${srv.cachedTools.length}`)
        for (const t of srv.cachedTools) {
          ctx.assertions.assertCachedTool(t, slug)
        }
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f13-paginated-discovery-sse',
    tier: 1,
    features: [13],
    title: 'Paginated tools/list on Legacy SSE collects all cursor pages',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const sse = await ctx.mocks.startMockSseMcp({ pageSize: 2 })
      const slug = uniqueSlug('page_sse')
      try {
        const { created, testRes } = await createServerAndTest(env, {
          slug,
          name: 'Paginated SSE',
          transport: 'sse',
          url: sse.url,
          authType: 'none',
        })
        const srv = await assertConnectedAfterTest(ctx, env, created.id, testRes)
        assert.ok(srv.cachedTools.length >= 6, `Expected >= 6 tools across pages, got ${srv.cachedTools.length}`)
        for (const t of srv.cachedTools) {
          ctx.assertions.assertCachedTool(t, slug)
        }
      } finally {
        await sse.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f13-single-flight-test-coalescing',
    tier: 1,
    features: [13],
    title: 'Concurrent POST /:id/test calls coalesce into a single-flight probe invocation',
    async run(ctx) {
      const slug = uniqueSlug('single_flight')
      const env = await ctx.createE2EEnv({
        device: {
          mcpTestHandler: async () => {
            await new Promise((r) => setTimeout(r, 200))
            return {
              ok: true,
              latencyMs: 200,
              serverInfo: { name: 'coalesced-srv', version: '1.0.0' },
              protocolVersion: '2025-11-25',
              tools: [{ name: 'echo', publicName: `mcp__${slug}__echo`, description: 'Echo' }],
            }
          },
        },
        webProxy: false,
        browser: false,
      })

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug,
        name: 'Single Flight Coalesce',
        transport: 'stdio',
        command: 'echo',
        args: ['coalesce'],
        authType: 'none',
      })
      assert.equal(createRes.status, 201)
      const serverId = createRes.body.server.id

      const [r1, r2, r3] = await Promise.all([
        env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {}),
        env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {}),
        env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {}),
      ])

      for (const r of [r1, r2, r3]) {
        assert.equal(r.status, 200)
        assert.equal(r.body.server.connectionStatus, 'connected')
      }
      assert.equal(env.device.calls.mcpTest.length, 1, 'Expected 3 concurrent /test calls to coalesce to 1 probe')
      assert.equal(r1.body.server.lastTestedAt, r2.body.server.lastTestedAt)
      assert.equal(r2.body.server.lastTestedAt, r3.body.server.lastTestedAt)
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 14 — MCP OAuth Discovery (5 Tier 1 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't1-f14-discovery-www-auth-rfc9728-rfc8414',
    tier: 1,
    features: [14],
    title: 'OAuth discovery follows 401 WWW-Authenticate resource_metadata -> RFC 9728 -> RFC 8414',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ discoveryMode: 'rfc8414' })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        authFault: {
          status: 401,
          resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
          scope: 'mcp:read',
        },
      })
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('disc_8414'),
          name: 'Discovery RFC 8414',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
        })
        assert.equal(createRes.status, 201)
        const startRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/oauth/start`, {})
        assert.equal(startRes.status, 200, ctx.secrets.redact(startRes.text))
        assert.ok(startRes.body.authorizationUrl.startsWith(`${oauth.baseUrl}/authorize`))
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f14-discovery-oidc-fallback',
    tier: 1,
    features: [14],
    title: 'OAuth discovery falls back to OIDC openid-configuration when RFC 8414 returns 404',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ discoveryMode: 'oidc' })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        authFault: {
          status: 401,
          resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
          scope: 'mcp:read',
        },
      })
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('disc_oidc'),
          name: 'Discovery OIDC',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
        })
        assert.equal(createRes.status, 201)
        const flow = await completeOAuthFlow(ctx, env, createRes.body.server.id, oauth)
        assert.equal(flow.server.authStatus, 'authorized')
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f14-discovery-origin-fallback-2025-03-26',
    tier: 1,
    features: [14],
    title: 'OAuth discovery falls back to server origin metadata when 401 omits resource_metadata',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ discoveryMode: 'rfc8414' })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        authFault: { status: 401 },
      })
      const combined = await startOriginCombinedMcpAndOAuth(streamable, oauth)
      try {
        oauth.setOptions({ protectedResourceUrl: combined.mcpUrl })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('disc_origin'),
          name: 'Origin Fallback 2025-03-26',
          transport: 'streamable-http',
          url: combined.mcpUrl,
          authType: 'oauth2',
        })
        assert.equal(createRes.status, 201)
        const startRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/oauth/start`, {})
        assert.equal(startRes.status, 200, ctx.secrets.redact(startRes.text))
        assert.ok(startRes.body.authorizationUrl.startsWith(`${combined.baseUrl}/authorize`))
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await combined.close().catch(() => {})
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f14-discovery-resource-and-scopes-propagated',
    tier: 1,
    features: [14],
    title: 'Discovered RFC 9728 resource and WWW-Authenticate scopes propagate to authorizationUrl',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({
        discoveryMode: 'rfc8414',
        scopesSupported: ['mcp:read', 'mcp:write'],
      })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        authFault: {
          status: 401,
          resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
          scope: 'mcp:read',
        },
      })
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('disc_scope'),
          name: 'Scope Propagation',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
        })
        assert.equal(createRes.status, 201)
        const startRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/oauth/start`, {})
        assert.equal(startRes.status, 200)
        const authUrl = new URL(startRes.body.authorizationUrl)
        assert.equal(authUrl.searchParams.get('resource'), streamable.url)
        const scopeTokens = (authUrl.searchParams.get('scope') ?? '').split(/\s+/).filter(Boolean)
        assert.ok(scopeTokens.includes('mcp:read'), `Expected mcp:read in scope "${authUrl.searchParams.get('scope')}"`)
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f14-discovery-200-with-configured-as',
    tier: 1,
    features: [14],
    title: 'OAuth initiation succeeds via configured authorizationServer when endpoint returns 200 anonymously',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ discoveryMode: 'rfc8414' })
      const streamable = await ctx.mocks.startMockStreamableMcp()
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('disc_200'),
          name: 'Configured AS 200',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { authorizationServer: oauth.baseUrl },
        })
        assert.equal(createRes.status, 201)
        const startRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/oauth/start`, {})
        assert.equal(startRes.status, 200, ctx.secrets.redact(startRes.text))
        assert.ok(startRes.body.authorizationUrl.startsWith(`${oauth.baseUrl}/authorize`))
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 15 — OAuth Client Registration (Pre-configured, CIMD, RFC 7591 DCR) (5 Tier 1 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't1-f15-dcr-registers-client-on-start',
    tier: 1,
    features: [15],
    title: 'OAuth DCR mode performs RFC 7591 registration on /oauth/start',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ dcrEnabled: true })
      const resourceMetadataUrl = `${oauth.baseUrl}/.well-known/oauth-protected-resource`
      const streamable = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl,
        authFault: {
          status: 401,
          resourceMetadataUrl,
        },
      })
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('dcr_reg'),
          name: 'DCR Registration',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { oauthMode: 'dcr' },
        })
        assert.equal(createRes.status, 201)
        const startRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/oauth/start`, {})
        assert.equal(startRes.status, 200, ctx.secrets.redact(startRes.text))
        assert.equal(oauth.registerCalls.length, 1)
        const clientId = new URL(startRes.body.authorizationUrl).searchParams.get('client_id')
        assert.ok(clientId && clientId.startsWith('dcr_'), `Expected dcr_ client_id, got ${clientId}`)
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f15-dcr-reuses-matching-issuer-redirect',
    tier: 1,
    features: [15],
    title: 'Repeated /oauth/start reuses DCR client for matching issuer and redirectUri',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ dcrEnabled: true })
      const resourceMetadataUrl = `${oauth.baseUrl}/.well-known/oauth-protected-resource`
      const streamable = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl,
        authFault: {
          status: 401,
          resourceMetadataUrl,
        },
      })
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('dcr_reuse'),
          name: 'DCR Reuse',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { oauthMode: 'dcr' },
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        const first = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, {})
        const second = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, {})
        assert.equal(first.status, 200)
        assert.equal(second.status, 200)
        assert.equal(oauth.registerCalls.length, 1, 'DCR client should be reused on second /oauth/start')
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f15-preconfigured-client-skips-dcr',
    tier: 1,
    features: [15],
    title: 'Preconfigured client_id and client_secret skip DCR and complete OAuth flow',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ dcrEnabled: true })
      const streamable = await ctx.mocks.startMockStreamableMcp()
      try {
        const preconf = oauth.issuePreconfiguredClient({
          redirect_uris: [`${env.baseUrl}/api/v1/mcp-servers/oauth/callback`],
        })
        ctx.secrets.track(preconf.client_secret)

        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('preconf'),
          name: 'Preconfigured OAuth',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: {
            oauthMode: 'preconfigured',
            clientId: preconf.client_id,
            authorizationServer: oauth.baseUrl,
          },
          credentials: { oauthClientSecret: { value: preconf.client_secret } },
        })
        assert.equal(createRes.status, 201)
        const flow = await completeOAuthFlow(ctx, env, createRes.body.server.id, oauth)
        assert.equal(oauth.registerCalls.length, 0)
        assert.equal(flow.server.authStatus, 'authorized')
        assert.equal(flow.server.credentials.hasClientSecret, true)
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f15-cimd-url-client-id',
    tier: 1,
    features: [15],
    title: 'CIMD mode uses URL client_id without DCR and completes authorization',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ cimdEnabled: true, dcrEnabled: false })
      const streamable = await ctx.mocks.startMockStreamableMcp()
      const cimdClientId = 'https://cimd.example.com/client.json'
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('cimd'),
          name: 'CIMD OAuth',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: {
            oauthMode: 'cimd',
            clientId: cimdClientId,
            authorizationServer: oauth.baseUrl,
          },
        })
        assert.equal(createRes.status, 201)
        const flow = await completeOAuthFlow(ctx, env, createRes.body.server.id, oauth)
        assert.equal(oauth.registerCalls.length, 0)
        assert.equal(new URL(flow.authorizationUrl).searchParams.get('client_id'), cimdClientId)
        assert.equal(flow.server.authStatus, 'authorized')
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f15-auto-mode-dcr-end-to-end',
    tier: 1,
    features: [15],
    title: 'OAuth auto mode selects DCR when available and completes token exchange',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ dcrEnabled: true, cimdEnabled: false })
      const resourceMetadataUrl = `${oauth.baseUrl}/.well-known/oauth-protected-resource`
      const streamable = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl,
        authFault: {
          status: 401,
          resourceMetadataUrl,
        },
      })
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('auto_dcr'),
          name: 'Auto DCR OAuth',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { oauthMode: 'auto' },
        })
        assert.equal(createRes.status, 201)
        const flow = await completeOAuthFlow(ctx, env, createRes.body.server.id, oauth)
        assert.equal(oauth.registerCalls.length, 1)
        assert.equal(flow.server.authStatus, 'authorized')
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 16 — OAuth Authorization Initiation (PKCE S256, state, RFC 8707) (5 Tier 1 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't1-f16-start-returns-flow-and-sets-authorizing',
    tier: 1,
    features: [16],
    title: 'POST /oauth/start returns flowId/authorizationUrl/expiresAt and sets authStatus authorizing',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer()
      const streamable = await ctx.mocks.startMockStreamableMcp()
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('auth_start'),
          name: 'Start Flow',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { authorizationServer: oauth.baseUrl },
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        const startRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, {})
        assert.equal(startRes.status, 200)
        assert.ok(startRes.body.flowId)
        assert.ok(startRes.body.authorizationUrl)
        assert.ok(startRes.body.expiresAt > Date.now())

        const getRes = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
        assert.equal(getRes.status, 200)
        assert.equal(getRes.body.server.authStatus, 'authorizing')
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f16-pkce-s256-parameters',
    tier: 1,
    features: [16],
    title: 'Authorization URL enforces response_type=code and PKCE S256 code_challenge',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer()
      const streamable = await ctx.mocks.startMockStreamableMcp()
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('pkce_s256'),
          name: 'PKCE S256',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { authorizationServer: oauth.baseUrl },
        })
        assert.equal(createRes.status, 201)
        const startRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/oauth/start`, {})
        assert.equal(startRes.status, 200)
        const u = new URL(startRes.body.authorizationUrl)
        assert.equal(u.searchParams.get('response_type'), 'code')
        assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
        assert.match(u.searchParams.get('code_challenge') ?? '', /^[A-Za-z0-9_-]{43,}$/)
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f16-high-entropy-state-and-callback-uri',
    tier: 1,
    features: [16],
    title: 'Authorization URL includes high-entropy state and Core OAuth callback redirect_uri',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer()
      const streamable = await ctx.mocks.startMockStreamableMcp()
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('state_uri'),
          name: 'State & Callback URI',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { authorizationServer: oauth.baseUrl },
        })
        assert.equal(createRes.status, 201)
        const startRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/oauth/start`, {})
        assert.equal(startRes.status, 200)
        const u = new URL(startRes.body.authorizationUrl)
        const stateParam = u.searchParams.get('state') ?? ''
        assert.ok(stateParam.length >= 32, `Expected high-entropy state (>=32 chars), got len=${stateParam.length}`)
        assert.equal(u.searchParams.get('redirect_uri'), `${env.baseUrl}/api/v1/mcp-servers/oauth/callback`)
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f16-rfc8707-resource-accepted-by-as',
    tier: 1,
    features: [16],
    title: 'RFC 8707 resource indicator matches protected resource and is accepted by AS',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp()
      const oauth = await ctx.mocks.startMockOAuthServer({
        protectedResourceUrl: streamable.url,
        expectedResource: streamable.url,
      })
      try {
        streamable.setAuthMode({
          status: 401,
          resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('rfc8707'),
          name: 'RFC 8707 Resource',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
        })
        assert.equal(createRes.status, 201)
        const startRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/oauth/start`, {})
        assert.equal(startRes.status, 200)
        const u = new URL(startRes.body.authorizationUrl)
        assert.equal(u.searchParams.get('resource'), streamable.url)

        const authRes = await fetch(startRes.body.authorizationUrl, { redirect: 'manual' })
        assert.equal(authRes.status, 302)
        const loc = new URL(authRes.headers.get('location'))
        await authRes.body?.cancel().catch(() => {})
        assert.ok(loc.searchParams.get('code'), `Expected code param, got ${loc.toString()}`)
        assert.equal(loc.searchParams.get('error'), null)
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f16-offline-access-requested',
    tier: 1,
    features: [16],
    title: 'OAuth initiation requests offline_access when supported and stores refresh token',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({
        scopesSupported: ['mcp:read', 'offline_access'],
      })
      const resourceMetadataUrl = `${oauth.baseUrl}/.well-known/oauth-protected-resource`
      const streamable = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl,
        authFault: {
          status: 401,
          resourceMetadataUrl,
        },
      })
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('offline_acc'),
          name: 'Offline Access',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
        })
        assert.equal(createRes.status, 201)
        const flow = await completeOAuthFlow(ctx, env, createRes.body.server.id, oauth)
        const authUrl = new URL(flow.authorizationUrl)
        const scopes = (authUrl.searchParams.get('scope') ?? '').split(/\s+/).filter(Boolean)
        assert.ok(
          scopes.includes('offline_access') || authUrl.searchParams.get('access_type') === 'offline',
          `Expected offline_access scope or access_type=offline in ${flow.authorizationUrl}`,
        )
        assert.equal(flow.server.credentials.hasRefreshToken, true)
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 17 — OAuth Callback, Paste Fallback, CSRF/Mix-up Validation & Code Exchange (5 Tier 1 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't1-f17-callback-redirect-exchanges-code',
    tier: 1,
    features: [17],
    title: 'GET /oauth/callback exchanges code, returns postMessage HTML, and marks server authorized',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer()
      const streamable = await ctx.mocks.startMockStreamableMcp()
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('cb_exchange'),
          name: 'Callback Exchange',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { authorizationServer: oauth.baseUrl },
        })
        assert.equal(createRes.status, 201)
        const flow = await completeOAuthFlow(ctx, env, createRes.body.server.id, oauth)
        assert.equal(flow.server.authStatus, 'authorized')
        assert.equal(flow.server.credentials.hasAccessToken, true)
        assert.equal(flow.server.credentials.hasRefreshToken, true)
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f17-paste-fallback-finish-endpoint',
    tier: 1,
    features: [17],
    title: 'POST /oauth/finish completes authorization from manually pasted callbackUrl',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ autoApprove: false })
      const streamable = await ctx.mocks.startMockStreamableMcp()
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('paste_finish'),
          name: 'Paste Fallback Finish',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { authorizationServer: oauth.baseUrl },
        })
        assert.equal(createRes.status, 201)
        const flow = await completeOAuthFlow(ctx, env, createRes.body.server.id, oauth, { pasteFallback: true })
        assert.equal(flow.server.authStatus, 'authorized')
        assert.equal(flow.server.credentials.hasAccessToken, true)
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f17-wait-endpoint-resolves-after-callback',
    tier: 1,
    features: [17],
    title: 'GET /oauth/wait long-poll resolves cleanly once callback completes flow',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer()
      const streamable = await ctx.mocks.startMockStreamableMcp()
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('oauth_wait'),
          name: 'OAuth Wait Poll',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { authorizationServer: oauth.baseUrl },
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id

        const startRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, {})
        assert.equal(startRes.status, 200)
        const { flowId, authorizationUrl } = startRes.body

        const waitPromise = env.http.get(`/api/v1/mcp-servers/${serverId}/oauth/wait`, {
          query: { flowId },
          timeoutMs: 15_000,
        })

        await new Promise((r) => setTimeout(r, 80))
        const authRes = await fetch(authorizationUrl, { redirect: 'manual' })
        assert.equal(authRes.status, 302)
        const cbLocation = authRes.headers.get('location')
        await authRes.body?.cancel().catch(() => {})
        const cbRes = await env.http.get(cbLocation, { token: null, redirect: 'manual' })
        assert.equal(cbRes.status, 200)

        const waitRes = await waitPromise
        assert.equal(waitRes.status, 200, ctx.secrets.redact(waitRes.text))
        const statusVal = waitRes.body?.authStatus ?? waitRes.body?.status ?? waitRes.body?.server?.authStatus
        assert.ok(statusVal === 'authorized' || waitRes.body?.ok === true || waitRes.body?.done === true)

        const getRes = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
        assert.equal(getRes.body.server.authStatus, 'authorized')
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f17-token-exchange-verifies-pkce-and-iss',
    tier: 1,
    features: [17],
    title: 'OAuth callback validates RFC 9207 iss and sends PKCE code_verifier at token exchange',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer()
      const streamable = await ctx.mocks.startMockStreamableMcp()
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('pkce_iss'),
          name: 'PKCE & ISS Check',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { authorizationServer: oauth.baseUrl },
        })
        assert.equal(createRes.status, 201)
        const flow = await completeOAuthFlow(ctx, env, createRes.body.server.id, oauth)
        assert.equal(oauth.tokenCalls.length, 1)
        assert.equal(oauth.tokenCalls[0].grant_type, 'authorization_code')
        assert.ok(typeof oauth.tokenCalls[0].params.code_verifier === 'string' && oauth.tokenCalls[0].params.code_verifier.length >= 43)
        const cbIss = new URL(flow.callbackUrl).searchParams.get('iss')
        assert.equal(cbIss, oauth.issuer)
        const issued = oauth.getIssuedTokens()
        assert.equal(issued.accessTokens.length, 1)
        assert.equal(oauth.verifyAccessToken(issued.accessTokens[0].token).valid, true)
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f17-sse-auth-changed-and-masked-dto',
    tier: 1,
    features: [17],
    title: 'OAuth completion emits mcp_changed auth_changed SSE event and masks all tokens',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer()
      const streamable = await ctx.mocks.startMockStreamableMcp()
      const sseStream = await ctx.client.openSseStream(env.baseUrl, '/api/v1/client/events', env.adminToken)
      try {
        assert.equal(sseStream.status, 200)
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sse_auth'),
          name: 'SSE Auth Event',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { authorizationServer: oauth.baseUrl },
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        const flow = await completeOAuthFlow(ctx, env, serverId, oauth)
        ctx.assertions.assertMaskedServerDto(flow.server, ctx.secrets)

        const evt = await sseStream.waitForEvent(
          (e) => e.data?.type === 'mcp_changed' && e.data?.serverId === serverId && e.data?.action === 'auth_changed',
          5000,
        )
        assert.equal(evt.data.action, 'auth_changed')
      } finally {
        sseStream.close()
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 18 — OAuth Single-Flight Proactive (60s) & Reactive (401) Refresh (5 Tier 1 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't1-f18-proactive-refresh-within-60s',
    tier: 1,
    features: [18],
    title: 'Access token within 60s expiry window triggers proactive refresh before upstream call',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ accessTokenTtlSeconds: 30 })
      const resourceMetadataUrl = `${oauth.baseUrl}/.well-known/oauth-protected-resource`
      const streamable = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl,
        authFault: {
          status: 401,
          resourceMetadataUrl,
        },
      })
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('proactive_ref'),
          name: 'Proactive Refresh',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        await completeOAuthFlow(ctx, env, serverId, oauth)
        assert.equal(oauth.tokenCalls.length, 1)

        streamable.setOptions({
          authFault: null,
          validateToken: (authHeader) => oauth.verifyAccessToken(authHeader).valid,
        })

        const testRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
        await assertConnectedAfterTest(ctx, env, serverId, testRes)
        trackOAuthTokens(ctx.secrets, oauth)
        assert.equal(oauth.tokenCalls.length, 2, 'Expected proactive refresh_token grant before upstream call')
        assert.equal(oauth.tokenCalls[1].grant_type, 'refresh_token')
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f18-reactive-401-refresh-and-retry',
    tier: 1,
    features: [18],
    title: 'Upstream 401 triggers reactive OAuth token refresh and transparent retry',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ accessTokenTtlSeconds: 3600 })
      const resourceMetadataUrl = `${oauth.baseUrl}/.well-known/oauth-protected-resource`
      const streamable = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl,
        authFault: {
          status: 401,
          resourceMetadataUrl,
        },
      })
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('reactive_401'),
          name: 'Reactive 401 Refresh',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        await completeOAuthFlow(ctx, env, serverId, oauth)
        const initialToken = oauth.getIssuedTokens().accessTokens[0].token

        streamable.setOptions({
          authFault: null,
          validateToken: (authHeader) =>
            authHeader !== `Bearer ${initialToken}` && oauth.verifyAccessToken(authHeader).valid,
        })

        const testRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
        await assertConnectedAfterTest(ctx, env, serverId, testRes)
        trackOAuthTokens(ctx.secrets, oauth)
        assert.ok(oauth.tokenCalls.some((c) => c.grant_type === 'refresh_token'), 'Expected reactive refresh_token call')
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f18-single-flight-concurrent-refresh-no-rotation-race',
    tier: 1,
    features: [18, 20],
    title: 'Single-flight refresh lock prevents rotated refresh_token race across 5 concurrent relay calls',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({
        accessTokenTtlSeconds: 30,
        rotateRefreshTokens: true,
      })
      const resourceMetadataUrl = `${oauth.baseUrl}/.well-known/oauth-protected-resource`
      const streamable = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl,
        authFault: {
          status: 401,
          resourceMetadataUrl,
        },
      })
      const clients = []
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sf_refresh'),
          name: 'Single Flight Refresh',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        await completeOAuthFlow(ctx, env, serverId, oauth)
        // Restore normal TTL so the refreshed token (>60s) does not re-trigger proactive refresh on subsequent calls.
        oauth.setOptions({ accessTokenTtlSeconds: 3600 })

        streamable.setOptions({
          authFault: null,
          validateToken: (authHeader) => oauth.verifyAccessToken(authHeader).valid,
        })

        const bindRes = await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, { enabled: true })
        assert.equal(bindRes.status, 200)

        const agentTok = await env.tokens.pairAgent('chief-sf-refresh', 'chief')
        const clientSettled = await Promise.allSettled(
          Array.from({ length: 5 }, (_, i) => openRelayClient(env, serverId, agentTok.token, `sf-client-${i}`)),
        )
        const openedClients = []
        let firstClientErr = null
        for (const r of clientSettled) {
          if (r.status === 'fulfilled') {
            clients.push(r.value)
            openedClients.push(r.value)
          } else if (!firstClientErr) {
            firstClientErr = r.reason
          }
        }
        if (firstClientErr) throw firstClientErr

        const callSettled = await Promise.allSettled(
          openedClients.map((c, idx) => c.client.callTool({ name: 'echo', arguments: { message: `msg-${idx}` } })),
        )
        const results = []
        let firstCallErr = null
        for (const r of callSettled) {
          if (r.status === 'fulfilled') {
            results.push(r.value)
          } else if (!firstCallErr) {
            firstCallErr = r.reason
          }
        }
        if (firstCallErr) throw firstCallErr
        trackOAuthTokens(ctx.secrets, oauth)
        results.forEach((r, idx) => assert.equal(r.content[0].text, `msg-${idx}`))

        const refreshCalls = oauth.tokenCalls.filter((c) => c.grant_type === 'refresh_token')
        assert.equal(refreshCalls.length, 1, `Expected 1 single-flight refresh, got ${refreshCalls.length}`)
      } finally {
        for (const c of clients) await c.close().catch(() => {})
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f18-invalid-grant-transitions-to-needs-reauth',
    tier: 1,
    features: [18],
    title: 'Terminal invalid_grant during refresh transitions server authStatus to needs_reauth',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ accessTokenTtlSeconds: 3600 })
      const resourceMetadataUrl = `${oauth.baseUrl}/.well-known/oauth-protected-resource`
      const streamable = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl,
        authFault: {
          status: 401,
          resourceMetadataUrl,
        },
      })
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('inv_grant'),
          name: 'Invalid Grant Transition',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        await completeOAuthFlow(ctx, env, serverId, oauth)

        oauth.setFaults({ forceInvalidGrant: true })
        streamable.setAuthMode('401')

        await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
        const getRes = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
        assert.equal(getRes.status, 200)
        assert.equal(getRes.body.server.authStatus, 'needs_reauth')
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f18-transient-503-preserves-tokens-for-recovery',
    tier: 1,
    features: [18],
    title: 'Transient 503 on refresh preserves refresh token and recovers on subsequent test',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ accessTokenTtlSeconds: 30 })
      const proxy = await startOAuthRewritingProxy(oauth, { failNextRefresh: false })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        authFault: {
          status: 401,
          resourceMetadataUrl: `${proxy.baseUrl}/.well-known/oauth-protected-resource`,
        },
      })
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('trans_503'),
          name: 'Transient 503 Recovery',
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

        // First refresh fails with 503
        proxy.setFailNextRefresh(true)
        const failTestRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
        const midGet = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
        assert.equal(midGet.status, 200)
        assert.ok(
          !failTestRes.ok || midGet.body.server.connectionStatus === 'error',
          'Expected first test to fail transiently on 503 refresh',
        )
        assert.equal(midGet.body.server.credentials.hasRefreshToken, true, 'Refresh token must be preserved on 503')
        assert.notEqual(midGet.body.server.authStatus, 'needs_reauth')
        assert.notEqual(midGet.body.server.authStatus, 'signed_out')

        // Second attempt recovers when proxy allows refresh through
        const okTestRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
        const recovered = await assertConnectedAfterTest(ctx, env, serverId, okTestRes)
        assert.equal(recovered.authStatus, 'authorized')
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await proxy.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 19 — OAuth Auth State Machine, Sign-Out, Revocation & Re-Authorization (5 Tier 1 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't1-f19-initial-oauth2-auth-status-signed-out',
    tier: 1,
    features: [19],
    title: 'Newly created oauth2 server starts in signed_out state with no tokens',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: uniqueSlug('init_oauth'),
        name: 'Initial OAuth State',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        authType: 'oauth2',
      })
      assert.equal(createRes.status, 201)
      const getRes = await env.http.get(`/api/v1/mcp-servers/${createRes.body.server.id}`)
      assert.equal(getRes.status, 200)
      const srv = getRes.body.server
      ctx.assertions.assertMaskedServerDto(srv, ctx.secrets)
      assert.equal(srv.authStatus, 'signed_out')
      assert.equal(srv.credentials.hasAccessToken, false)
      assert.equal(srv.credentials.hasRefreshToken, false)
    },
  })

  registry.add({
    id: 't1-f19-signout-revokes-and-clears-tokens',
    tier: 1,
    features: [19],
    title: 'POST /oauth/signout revokes tokens via RFC 7009 and transitions to signed_out',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer()
      const streamable = await ctx.mocks.startMockStreamableMcp()
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('signout'),
          name: 'OAuth Signout',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { authorizationServer: oauth.baseUrl },
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        await completeOAuthFlow(ctx, env, serverId, oauth)
        const oldTok = oauth.getIssuedTokens().accessTokens[0].token

        const signoutRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/signout`, {})
        assert.equal(signoutRes.status, 200, ctx.secrets.redact(signoutRes.text))
        const getRes = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
        assert.equal(getRes.status, 200)
        const srv = getRes.body.server
        assert.equal(srv.authStatus, 'signed_out')
        assert.equal(srv.credentials.hasAccessToken, false)
        assert.equal(srv.credentials.hasRefreshToken, false)
        assert.ok(oauth.revokeCalls.length >= 1, 'Expected best-effort RFC 7009 revocation call')
        assert.equal(oauth.verifyAccessToken(oldTok).valid, false)
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f19-reauth-after-signout',
    tier: 1,
    features: [19],
    title: 'Server can re-authorize after signout and pass test connection',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer()
      const resourceMetadataUrl = `${oauth.baseUrl}/.well-known/oauth-protected-resource`
      const streamable = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl,
        authFault: {
          status: 401,
          resourceMetadataUrl,
        },
      })
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('reauth_so'),
          name: 'Reauth After Signout',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id

        await completeOAuthFlow(ctx, env, serverId, oauth)
        assert.equal((await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/signout`, {})).status, 200)

        const flow2 = await completeOAuthFlow(ctx, env, serverId, oauth)
        assert.equal(flow2.server.authStatus, 'authorized')

        streamable.setOptions({
          authFault: null,
          validateToken: (authHeader) => oauth.verifyAccessToken(authHeader).valid,
        })
        const testRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
        await assertConnectedAfterTest(ctx, env, serverId, testRes)
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f19-reauth-after-needs-reauth',
    tier: 1,
    features: [19],
    title: 'Server transitions from needs_reauth back to authorized upon re-authorization',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer()
      const resourceMetadataUrl = `${oauth.baseUrl}/.well-known/oauth-protected-resource`
      const streamable = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl,
        authFault: {
          status: 401,
          resourceMetadataUrl,
        },
      })
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('reauth_nr'),
          name: 'Reauth From NeedsReauth',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        await completeOAuthFlow(ctx, env, serverId, oauth)

        oauth.setFaults({ forceInvalidGrant: true })
        streamable.setAuthMode('401')
        await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
        assert.equal((await env.http.get(`/api/v1/mcp-servers/${serverId}`)).body.server.authStatus, 'needs_reauth')

        oauth.setFaults({ forceInvalidGrant: false })
        const flow2 = await completeOAuthFlow(ctx, env, serverId, oauth)
        assert.equal(flow2.server.authStatus, 'authorized')
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f19-delete-server-revokes-and-wipes',
    tier: 1,
    features: [19],
    title: 'DELETE /api/v1/mcp-servers/:id revokes OAuth tokens and removes server cleanly',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer()
      const streamable = await ctx.mocks.startMockStreamableMcp()
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('del_revoke'),
          name: 'Delete Revoke & Wipe',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
          authConfig: { authorizationServer: oauth.baseUrl },
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        await completeOAuthFlow(ctx, env, serverId, oauth)

        const delRes = await env.http.del(`/api/v1/mcp-servers/${serverId}`)
        assert.equal(delRes.status, 200)
        assert.ok(oauth.revokeCalls.length >= 1, 'Expected RFC 7009 revocation on server deletion')

        const getAfter = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
        env.http.expectError(getAfter, 404, 'E_NOT_FOUND')
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 20 — Hub Streamable HTTP Relay / Scoped Credential Sync (5 dedicated + 3 cross-tagged = 8 Tier 1 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't1-f20-relay-chief-streamable-tools-list-and-call',
    tier: 1,
    features: [20],
    title: 'Chief agent uses Hub relay to list/call Bearer-authed upstream without seeing upstream token',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const upstreamBearer = makeSecret(ctx, 'up_bearer')
      const streamable = await ctx.mocks.startMockStreamableMcp({ requireAuth: { bearerToken: upstreamBearer } })
      let relay = null
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('relay_chief'),
          name: 'Relay Chief Streamable',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'bearer',
          credentials: { bearerToken: { value: upstreamBearer } },
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        assert.equal((await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, { enabled: true })).status, 200)

        const agentTok = await env.tokens.pairAgent('chief-relay', 'chief')
        relay = await openRelayClient(env, serverId, agentTok.token)

        const listed = await relay.client.listTools()
        assert.ok(listed.tools.some((t) => t.name === 'add'))
        const addRes = await relay.client.callTool({ name: 'add', arguments: { a: 4, b: 7 } })
        assert.equal(addRes.content[0].text, '11')

        const captured = streamable.getCapturedRequests()
        assert.ok(captured.some((r) => r.headers.authorization === `Bearer ${upstreamBearer}`))
        assert.ok(captured.every((r) => r.headers.authorization !== `Bearer ${agentTok.token}`))
      } finally {
        await relay?.close().catch(() => {})
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f20-relay-bot-allowed-tools-filtering',
    tier: 1,
    features: [20],
    title: 'Hub relay enforces per-bot allowedTools filtering on tools/list and tools/call',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp()
      let relay = null
      try {
        const botRes = await env.http.post('/api/v1/bots', { name: 'Relay Filter Bot' })
        assert.equal(botRes.status, 201)
        const botId = botRes.body.agent.id

        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('relay_allow'),
          name: 'Relay AllowedTools',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id

        const bindRes = await env.http.put(`/api/v1/bots/${botId}/mcp-servers/${serverId}`, {
          enabled: true,
          allowedTools: ['echo'],
        })
        assert.equal(bindRes.status, 200)

        const botTok = await env.tokens.pairAgent('bot-relay', botId)
        relay = await openRelayClient(env, serverId, botTok.token)

        const listed = await relay.client.listTools()
        assert.deepEqual(
          listed.tools.map((t) => t.name),
          ['echo'],
        )
        const echoRes = await relay.client.callTool({ name: 'echo', arguments: { message: 'ok' } })
        assert.equal(echoRes.content[0].text, 'ok')
      } finally {
        await relay?.close().catch(() => {})
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f20-relay-translates-legacy-sse-upstream',
    tier: 1,
    features: [20],
    title: 'Hub Streamable HTTP relay transparently bridges legacy SSE upstream servers',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const sse = await ctx.mocks.startMockSseMcp()
      let relay = null
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('relay_sse'),
          name: 'Relay SSE Bridge',
          transport: 'sse',
          url: sse.url,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        assert.equal((await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, { enabled: true })).status, 200)

        const agentTok = await env.tokens.pairAgent('chief-sse-bridge', 'chief')
        relay = await openRelayClient(env, serverId, agentTok.token)
        const listed = await relay.client.listTools()
        assert.ok(listed.tools.some((t) => t.name === 'echo'))
        const echoRes = await relay.client.callTool({ name: 'echo', arguments: { message: 'sse-via-relay' } })
        assert.equal(echoRes.content[0].text, 'sse-via-relay')
      } finally {
        await relay?.close().catch(() => {})
        await sse.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f20-node-mcp-sync-pushes-scoped-mounts',
    tier: 1,
    features: [20],
    title: 'node.mcp.sync pushes scoped mounts per Super Agent, relays remotes without secrets, and omits built-ins',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const stdioSecret = makeSecret(ctx, 'sync_stdio_env')
      const bearerSecret = makeSecret(ctx, 'sync_bearer')
      const streamable = await ctx.mocks.startMockStreamableMcp({ requireAuth: { bearerToken: bearerSecret } })
      try {
        const botRes = await env.http.post('/api/v1/bots', { name: 'Scoped Sync Bot' })
        assert.equal(botRes.status, 201)
        const botId = botRes.body.agent.id

        const stdioRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sync_stdio'),
          name: 'Sync Stdio',
          transport: 'stdio',
          command: 'node',
          args: ['-e', '0'],
          authType: 'none',
          credentials: { env: [{ key: 'STDIO_SECRET', value: stdioSecret }] },
        })
        assert.equal(stdioRes.status, 201)
        const stdioId = stdioRes.body.server.id

        const remoteRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sync_remote'),
          name: 'Sync Remote',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'bearer',
          credentials: { bearerToken: { value: bearerSecret } },
        })
        assert.equal(remoteRes.status, 201)
        const remoteId = remoteRes.body.server.id

        assert.equal((await env.http.put(`/api/v1/mcp-servers/${stdioId}/bindings/chief`, { enabled: true })).status, 200)
        assert.equal((await env.http.put(`/api/v1/mcp-servers/${remoteId}/bindings/chief`, { enabled: true })).status, 200)
        assert.equal((await env.http.put(`/api/v1/bots/${botId}/mcp-servers/${stdioId}`, { enabled: true })).status, 200)

        assert.ok(env.device.calls.mcpSync.length >= 1, 'Expected node.mcp.sync calls after bindings')
        const lastSync = env.device.calls.mcpSync.at(-1)
        assert.equal(lastSync.agents.chief?.length, 2, 'Expected 2 mounts for chief')
        assert.equal(lastSync.agents[botId]?.length, 1, 'Expected 1 mount for bot')
        assert.equal('ag_monitor' in lastSync.agents, false, 'ag_monitor must never appear in node.mcp.sync')
        assert.equal('ag_reporter' in lastSync.agents, false, 'ag_reporter must never appear in node.mcp.sync')

        const remoteMount = lastSync.agents.chief.find((m) => m.serverId === remoteId)
        assert.ok(remoteMount, 'Expected remote mount on chief')
        assert.ok(
          remoteMount.url?.includes(`/api/v1/mcp/relay/${remoteId}`),
          `Expected remote mount to route via Hub relay, got ${remoteMount.url}`,
        )
        assert.ok(!JSON.stringify(remoteMount).includes(bearerSecret), 'Remote sync mount must not expose raw Bearer secret')
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't1-f20-relay-transparent-oauth-refresh',
    tier: 1,
    features: [20],
    title: 'Hub relay transparently refreshes short-lived OAuth token before upstream tool call',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ accessTokenTtlSeconds: 30 })
      const resourceMetadataUrl = `${oauth.baseUrl}/.well-known/oauth-protected-resource`
      const streamable = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl,
        authFault: {
          status: 401,
          resourceMetadataUrl,
        },
      })
      let relay = null
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('relay_oauth'),
          name: 'Relay OAuth Refresh',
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

        assert.equal((await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, { enabled: true })).status, 200)
        const agentTok = await env.tokens.pairAgent('chief-oauth-relay', 'chief')
        relay = await openRelayClient(env, serverId, agentTok.token)

        const echoRes = await relay.client.callTool({ name: 'echo', arguments: { message: 'echo' } })
        trackOAuthTokens(ctx.secrets, oauth)
        assert.equal(echoRes.content[0].text, 'echo')
        assert.ok(oauth.tokenCalls.some((c) => c.grant_type === 'refresh_token'))
      } finally {
        await relay?.close().catch(() => {})
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })
}
