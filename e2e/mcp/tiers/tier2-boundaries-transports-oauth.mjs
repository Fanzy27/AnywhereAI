import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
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

async function completeOAuthFlowExpectSuccess(ctx, env, serverId, oauth) {
  const startRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, {})
  assert.equal(startRes.status, 200, ctx.secrets.redact(startRes.text))
  const authRes = await fetch(startRes.body.authorizationUrl, { redirect: 'manual' })
  assert.equal(authRes.status, 302)
  const cbUrl = authRes.headers.get('location')
  await authRes.body?.cancel().catch(() => {})
  const cbRes = await env.http.get(cbUrl, { token: null, redirect: 'manual' })
  assert.equal(cbRes.status, 200)
  trackOAuthTokens(ctx.secrets, oauth)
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

export function registerTests(registry) {
  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 9 — SSRF-Safe HTTP Fetch & Redirect Guard Boundaries (5 Tier 2 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't2-f09-block-imds-ip-url-on-test-and-oauth',
    tier: 2,
    features: [9],
    title: 'Blocks AWS/cloud IMDS 169.254.169.254 target on both /test and /oauth/start',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: uniqueSlug('imds_blk'),
        name: 'IMDS Block Test',
        transport: 'streamable-http',
        url: 'http://169.254.169.254/latest/meta-data/',
        authType: 'oauth2',
      })
      assert.equal(createRes.status, 201)
      const serverId = createRes.body.server.id

      const testRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {}, { timeoutMs: 10_000 })
      await assertTestFailed(ctx, env, serverId, testRes)

      const oauthRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.equal(oauthRes.ok, false, `Expected /oauth/start to reject IMDS target, got ${oauthRes.status}`)
    },
  })

  registry.add({
    id: 't2-f09-block-private-rfc1918-nonloopback-url',
    tier: 2,
    features: [9],
    title: 'Blocks non-loopback RFC 1918 private addresses (10.0.0.1 and 192.168.1.10)',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      for (const ipUrl of ['http://10.0.0.1:8080/mcp', 'http://192.168.1.10:8080/mcp']) {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('rfc1918'),
          name: `RFC1918 ${ipUrl}`,
          transport: 'streamable-http',
          url: ipUrl,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        const testRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {}, { timeoutMs: 10_000 })
        await assertTestFailed(ctx, env, serverId, testRes)
      }
    },
  })

  registry.add({
    id: 't2-f09-block-302-cross-origin-credential-leak',
    tier: 2,
    features: [9],
    title: 'Blocks 302 cross-origin redirect and never forwards Bearer credentials to trap server',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const trap = await createTrapHttpServer()
      const bearer = makeSecret(ctx, 'trap_302')
      const streamable = await ctx.mocks.startMockStreamableMcp({
        redirectFault: { status: 302, location: trap.url },
      })
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('redir_302'),
          name: '302 Trap',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'bearer',
          credentials: { bearerToken: { value: bearer } },
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id

        const testRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
        await assertTestFailed(ctx, env, serverId, testRes)
        assert.equal(trap.captured.length, 0, 'Cross-origin 302 redirect target must receive 0 requests')
      } finally {
        await streamable.close().catch(() => {})
        await trap.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f09-block-307-cross-origin-credential-leak',
    tier: 2,
    features: [9],
    title: 'Blocks 307 cross-origin redirect and never forwards X-API-Key credentials to trap server',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const trap = await createTrapHttpServer()
      const apiKey = makeSecret(ctx, 'trap_307')
      const streamable = await ctx.mocks.startMockStreamableMcp({
        redirectFault: { status: 307, location: trap.url },
      })
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('redir_307'),
          name: '307 Trap',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'api_key',
          authConfig: { apiKeyHeader: 'X-API-Key' },
          credentials: { apiKey: { value: apiKey } },
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id

        const testRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
        await assertTestFailed(ctx, env, serverId, testRes)
        assert.equal(trap.captured.length, 0, 'Cross-origin 307 redirect target must receive 0 requests')
      } finally {
        await streamable.close().catch(() => {})
        await trap.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f09-block-oauth-metadata-ssrf-imds',
    tier: 2,
    features: [9],
    title: 'Blocks OAuth metadata SSRF pointing authorization_servers or token_endpoint to IMDS',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ ssrfMode: 'auth_server_imds' })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        authFault: {
          status: 401,
          resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        },
      })
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('oauth_ssrf'),
          name: 'OAuth SSRF Metadata',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id

        // 1. auth_server_imds must fail during /oauth/start
        const start1 = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, {}, { timeoutMs: 10_000 })
        assert.equal(start1.ok, false, 'Expected /oauth/start to reject IMDS authorization_servers')

        // 2. token_endpoint_imds must fail either at /oauth/start or during code exchange
        oauth.setMode('ssrf_token')
        const start2 = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, {}, { timeoutMs: 10_000 })
        if (start2.ok) {
          const authRes = await fetch(start2.body.authorizationUrl, { redirect: 'manual' })
          const cbUrl = authRes.headers.get('location')
          await authRes.body?.cancel().catch(() => {})
          const cbRes = await env.http.get(cbUrl, { token: null, redirect: 'manual', timeoutMs: 10_000 })
          const after = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
          assert.ok(
            !cbRes.ok || after.body.server.authStatus !== 'authorized',
            'IMDS token_endpoint must never authorize',
          )
        }
      } finally {
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 10 — Streamable HTTP Transport Boundaries (5 Tier 2 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't2-f10-401-unauthorized-updates-status',
    tier: 2,
    features: [10],
    title: 'Streamable HTTP 401 Unauthorized sets connectionStatus=error with descriptive lastError',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        authFault: {
          status: 401,
          resourceMetadataUrl: 'http://127.0.0.1:9999/.well-known/oauth-protected-resource',
        },
      })
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sh_401'),
          name: 'Streamable 401',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const testRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/test`, {})
        await assertTestFailed(ctx, env, createRes.body.server.id, testRes, /401|unauthor/i)
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f10-403-insufficient-scope-updates-status',
    tier: 2,
    features: [10],
    title: 'Streamable HTTP 403 insufficient_scope sets connectionStatus=error with lastError',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        authFault: { status: 403, error: 'insufficient_scope', scope: 'mcp:admin' },
      })
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sh_403'),
          name: 'Streamable 403',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const testRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/test`, {})
        await assertTestFailed(ctx, env, createRes.body.server.id, testRes, /403|scope|forbid/i)
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f10-404-wrong-path-handled-cleanly',
    tier: 2,
    features: [10],
    title: 'Streamable HTTP 404 on wrong endpoint path updates status to error cleanly',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp({ path: '/other' })
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sh_404'),
          name: 'Streamable 404',
          transport: 'streamable-http',
          url: `${streamable.baseUrl}/mcp`,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const testRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/test`, {})
        await assertTestFailed(ctx, env, createRes.body.server.id, testRes)
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f10-400-unsupported-protocol-version',
    tier: 2,
    features: [10],
    title: 'Streamable HTTP 400 Unsupported Mcp-Protocol-Version sets error status cleanly',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp({ requiredProtocolVersion: '2099-01-01' })
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sh_400ver'),
          name: 'Streamable Bad Version',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const testRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/test`, {})
        await assertTestFailed(ctx, env, createRes.body.server.id, testRes)
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f10-hung-endpoint-timeout-clean',
    tier: 2,
    features: [10],
    title: 'Hung Streamable HTTP endpoint times out cleanly and records connectionStatus=error',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const sockets = new Set()
      const hungServer = createServer((req, res) => {
        if (req.socket) {
          sockets.add(req.socket)
          req.socket.once('close', () => sockets.delete(req.socket))
        }
        // Intentionally hold request open without responding until client/server closes
        req.on('close', () => {
          if (!res.writableEnded) res.destroy()
        })
      })
      await new Promise((resolve, reject) => {
        hungServer.once('error', reject)
        hungServer.listen(0, '127.0.0.1', () => resolve())
      })
      const port = hungServer.address().port
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sh_hung'),
          name: 'Hung Streamable',
          transport: 'streamable-http',
          url: `http://127.0.0.1:${port}/mcp`,
          authType: 'none',
          toolCallTimeoutMs: 1000,
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        const testRes = await env.http.post(
          `/api/v1/mcp-servers/${serverId}/test`,
          {},
          { timeoutMs: 35_000 },
        )
        await assertTestFailed(ctx, env, serverId, testRes)
      } finally {
        for (const s of [...sockets]) {
          try {
            s.destroy()
          } catch {
            // ignore
          }
        }
        sockets.clear()
        await closeServer(hungServer).catch(() => {})
      }
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 11 — Legacy SSE Transport Boundaries (5 Tier 2 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't2-f11-sse-rejects-external-cross-origin-endpoint',
    tier: 2,
    features: [11],
    title: 'Legacy SSE rejects external cross-origin endpoint event and records error',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const sse = await ctx.mocks.startMockSseMcp({
        endpointMode: 'cross-origin',
        crossOriginEndpoint: 'https://evil.example/messages',
      })
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sse_xorigin'),
          name: 'SSE External Cross-Origin',
          transport: 'sse',
          url: sse.url,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const testRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/test`, {})
        await assertTestFailed(ctx, env, createRes.body.server.id, testRes, /origin/i)
      } finally {
        await sse.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f11-sse-rejects-cross-port-endpoint-and-no-cred-leak',
    tier: 2,
    features: [11],
    title: 'Legacy SSE rejects cross-port endpoint override without leaking Bearer token to trap port',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const trap = await createTrapHttpServer()
      const bearer = makeSecret(ctx, 'sse_trap')
      const sse = await ctx.mocks.startMockSseMcp({ requireAuth: { bearerToken: bearer } })
      sse.setEndpointOverride(`http://127.0.0.1:${trap.port}/messages`)
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sse_xport'),
          name: 'SSE Cross-Port Trap',
          transport: 'sse',
          url: sse.url,
          authType: 'bearer',
          credentials: { bearerToken: { value: bearer } },
        })
        assert.equal(createRes.status, 201)
        const testRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/test`, {})
        await assertTestFailed(ctx, env, createRes.body.server.id, testRes)
        assert.equal(trap.captured.length, 0, 'Cross-port trap server must receive 0 POST requests')
      } finally {
        await sse.close().catch(() => {})
        await trap.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f11-sse-401-rejected',
    tier: 2,
    features: [11],
    title: 'Legacy SSE with wrong Bearer token fails with 401 and sets error status',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const good = makeSecret(ctx, 'sse_good')
      const wrong = makeSecret(ctx, 'sse_wrong')
      const sse = await ctx.mocks.startMockSseMcp({ requireAuth: { bearerToken: good } })
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sse_401'),
          name: 'SSE 401',
          transport: 'sse',
          url: sse.url,
          authType: 'bearer',
          credentials: { bearerToken: { value: wrong } },
        })
        assert.equal(createRes.status, 201)
        const testRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/test`, {})
        await assertTestFailed(ctx, env, createRes.body.server.id, testRes, /401|unauthor/i)
      } finally {
        await sse.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f11-sse-404-unknown-session-id',
    tier: 2,
    features: [11],
    title: 'Legacy SSE handles 404 Unknown sessionId on POST /messages cleanly',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const openStreams = new Set()
      const badSseServer = createServer((req, res) => {
        const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (req.method === 'GET' && urlObj.pathname === '/sse') {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          })
          res.write('event: endpoint\ndata: /messages?sessionId=missing\n\n')
          openStreams.add(res)
          req.on('close', () => openStreams.delete(res))
          return
        }
        if (req.method === 'POST' && urlObj.pathname === '/messages') {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'Unknown sessionId' }))
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise((resolve, reject) => {
        badSseServer.once('error', reject)
        badSseServer.listen(0, '127.0.0.1', () => resolve())
      })
      const port = badSseServer.address().port
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sse_404sid'),
          name: 'SSE 404 Session',
          transport: 'sse',
          url: `http://127.0.0.1:${port}/sse`,
          authType: 'none',
          toolCallTimeoutMs: 2000,
        })
        assert.equal(createRes.status, 201)
        const testRes = await env.http.post(
          `/api/v1/mcp-servers/${createRes.body.server.id}/test`,
          {},
          { timeoutMs: 25_000 },
        )
        await assertTestFailed(ctx, env, createRes.body.server.id, testRes)
      } finally {
        for (const r of [...openStreams]) {
          try {
            r.end()
          } catch {
            // ignore
          }
        }
        openStreams.clear()
        await closeServer(badSseServer).catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f11-sse-non-sse-content-type-rejected',
    tier: 2,
    features: [11],
    title: 'Legacy SSE rejects 200 text/html response that is not text/event-stream',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const htmlServer = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><body>Not SSE</body></html>')
      })
      await new Promise((resolve, reject) => {
        htmlServer.once('error', reject)
        htmlServer.listen(0, '127.0.0.1', () => resolve())
      })
      const port = htmlServer.address().port
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('sse_html'),
          name: 'SSE Non-SSE Content-Type',
          transport: 'sse',
          url: `http://127.0.0.1:${port}/sse`,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const testRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/test`, {})
        await assertTestFailed(ctx, env, createRes.body.server.id, testRes)
      } finally {
        await closeServer(htmlServer).catch(() => {})
      }
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 12 — Stdio Probe RPC Boundaries (5 Tier 2 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't2-f12-stdio-test-no-device-online-503',
    tier: 2,
    features: [12],
    title: 'Stdio probe fails with 503 E_DEVICE_OFFLINE when no DeviceNode is online',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: uniqueSlug('stdio_offline'),
        name: 'Stdio No Device',
        transport: 'stdio',
        command: 'echo',
        args: ['hello'],
        authType: 'none',
      })
      assert.equal(createRes.status, 201)
      const serverId = createRes.body.server.id
      const testRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
      if (!testRes.ok) {
        env.http.expectError(testRes, 503, 'E_DEVICE_OFFLINE')
      } else {
        await assertTestFailed(ctx, env, serverId, testRes)
      }
    },
  })

  registry.add({
    id: 't2-f12-stdio-malformed-rpc-failure',
    tier: 2,
    features: [12],
    title: 'Stdio probe marks server error when child emits corrupt JSON-RPC lines',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const cmd = ctx.mocks.mockStdioMcpCommand({ malformedMode: 'rpc' })

      env.device.handlers.set('node.mcp.test', async (params) => {
        env.device.calls.mcpTest.push(params)
        const t0 = Date.now()
        const transport = new StdioClientTransport({
          command: params.command,
          args: params.args ?? [],
          env: { PATH: process.env.PATH ?? '', ...(params.env ?? {}) },
          stderr: 'pipe',
        })
        const parseErrors = []
        transport.onerror = (err) => parseErrors.push(err?.message ?? String(err))
        const client = new Client({ name: 'e2e-bad-stdio', version: '1.0.0' })
        try {
          await Promise.race([
            client.connect(transport),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Malformed JSON-RPC handshake failed')), 1200)),
          ])
          return { ok: true, latencyMs: Date.now() - t0, tools: [] }
        } catch (err) {
          return {
            ok: false,
            latencyMs: Date.now() - t0,
            error: parseErrors[0] ?? err?.message ?? 'Malformed stdio JSON-RPC',
          }
        } finally {
          await client.close().catch(() => {})
        }
      })

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: uniqueSlug('stdio_bad_rpc'),
        name: 'Stdio Malformed RPC',
        transport: 'stdio',
        command: cmd.command,
        args: cmd.args,
        authType: 'none',
      })
      assert.equal(createRes.status, 201)
      const serverId = createRes.body.server.id
      const testRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
      await assertTestFailed(ctx, env, serverId, testRes)
    },
  })

  registry.add({
    id: 't2-f12-stdio-rpc-timeout-failure',
    tier: 2,
    features: [12],
    title: 'Stdio probe marks connectionStatus=error when node.mcp.test reports timeout',
    async run(ctx) {
      const env = await ctx.createE2EEnv({
        device: {
          mcpTestHandler: async () => ({
            ok: false,
            latencyMs: 5000,
            error: 'Stdio probe timed out',
          }),
        },
        webProxy: false,
        browser: false,
      })

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: uniqueSlug('stdio_timeout'),
        name: 'Stdio Timeout',
        transport: 'stdio',
        command: 'sleep',
        args: ['60'],
        authType: 'none',
      })
      assert.equal(createRes.status, 201)
      const serverId = createRes.body.server.id
      const testRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
      await assertTestFailed(ctx, env, serverId, testRes, /timed out|timeout/i)
    },
  })

  registry.add({
    id: 't2-f12-stdio-duplicate-tool-name-rejected',
    tier: 2,
    features: [12],
    title: 'Stdio probe rejects duplicate raw tool names and keeps cachedTools empty',
    async run(ctx) {
      const slug = uniqueSlug('stdio_dup')
      const env = await ctx.createE2EEnv({
        device: {
          mcpTestHandler: async () => ({
            ok: true,
            latencyMs: 5,
            serverInfo: { name: 'dup-stdio', version: '1.0.0' },
            protocolVersion: '2025-11-25',
            tools: [
              { name: 'dup', publicName: `mcp__${slug}__dup` },
              { name: 'dup', publicName: `mcp__${slug}__dup` },
            ],
          }),
        },
        webProxy: false,
        browser: false,
      })

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug,
        name: 'Stdio Duplicate Tools',
        transport: 'stdio',
        command: 'echo',
        args: ['dup'],
        authType: 'none',
      })
      assert.equal(createRes.status, 201)
      const serverId = createRes.body.server.id
      const testRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/test`, {})
      await assertTestFailed(ctx, env, serverId, testRes)
      const getRes = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
      assert.equal(getRes.body.server.cachedTools.length, 0)
    },
  })

  registry.add({
    id: 't2-f12-stdio-env-scrubbed-no-hub-secrets',
    tier: 2,
    features: [12],
    title: 'Stdio node.mcp.test env contains only configured user vars and no Hub/admin/DB secrets',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const userSecret = makeSecret(ctx, 'user_var')
      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: uniqueSlug('stdio_scrub'),
        name: 'Stdio Env Scrubbed',
        transport: 'stdio',
        command: 'node',
        args: ['-e', '0'],
        authType: 'none',
        credentials: { env: [{ key: 'USER_VAR', value: userSecret }] },
      })
      assert.equal(createRes.status, 201)
      const testRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/test`, {})
      assert.equal(testRes.status, 200)
      assert.equal(env.device.calls.mcpTest.length, 1)
      const sentEnv = env.device.calls.mcpTest[0].env
      assert.deepEqual(sentEnv, { USER_VAR: userSecret })
      assert.equal('AA_ADMIN_TOKEN' in sentEnv, false)
      assert.equal('DATABASE_URL' in sentEnv, false)
      assert.equal('AA_SECRET_KEY' in sentEnv, false)
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 13 — Handshake, Pagination & Test Connection Boundaries (5 Tier 2 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't2-f13-infinite-cursor-cycle-streamable',
    tier: 2,
    features: [13],
    title: 'Streamable HTTP pagination cycle (infiniteCursor) terminates cleanly with error status',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp({ infiniteCursor: true, pageSize: 2 })
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('loop_sh'),
          name: 'Infinite Cursor Streamable',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const testRes = await env.http.post(
          `/api/v1/mcp-servers/${createRes.body.server.id}/test`,
          {},
          { timeoutMs: 15_000 },
        )
        await assertTestFailed(ctx, env, createRes.body.server.id, testRes, /cursor|pagina|loop|cycle|page/i)
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f13-infinite-cursor-cycle-sse',
    tier: 2,
    features: [13],
    title: 'Legacy SSE pagination cycle (infiniteCursor) terminates cleanly with error status',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const sse = await ctx.mocks.startMockSseMcp({ infiniteCursor: true, pageSize: 2 })
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('loop_sse'),
          name: 'Infinite Cursor SSE',
          transport: 'sse',
          url: sse.url,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const testRes = await env.http.post(
          `/api/v1/mcp-servers/${createRes.body.server.id}/test`,
          {},
          { timeoutMs: 15_000 },
        )
        await assertTestFailed(ctx, env, createRes.body.server.id, testRes, /cursor|pagina|loop|cycle|page/i)
      } finally {
        await sse.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f13-normalized-public-tool-collision',
    tier: 2,
    features: [13],
    title: 'Rejects discovery when distinct raw tools foo.bar and foo_bar_<hash12> normalize to same public name',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const slug = uniqueSlug('norm_coll')
      // Under publicMcpToolName(slug, raw), 'foo.bar' normalizes '.' -> '_' and appends sha256(`${slug}\0foo.bar`).slice(0, 12),
      // colliding identically with an unhashed raw tool named `foo_bar_${hash12}` when joined length <= 64.
      const hash12 = createHash('sha256').update(`${slug}\0foo.bar`).digest('hex').slice(0, 12)
      const collisionServer = createServer(async (req, res) => {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const raw = Buffer.concat(chunks).toString('utf8')
        let body = {}
        try {
          body = raw ? JSON.parse(raw) : {}
        } catch {
          body = {}
        }
        if (body.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2025-11-25',
                capabilities: { tools: {} },
                serverInfo: { name: 'collision-mcp', version: '1.0.0' },
              },
            }),
          )
          return
        }
        if (body.method === 'notifications/initialized') {
          res.writeHead(202)
          res.end()
          return
        }
        if (body.method === 'tools/list') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  { name: 'foo.bar', description: 'First', inputSchema: { type: 'object' } },
                  { name: `foo_bar_${hash12}`, description: 'Second', inputSchema: { type: 'object' } },
                ],
              },
            }),
          )
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise((resolve, reject) => {
        collisionServer.once('error', reject)
        collisionServer.listen(0, '127.0.0.1', () => resolve())
      })
      const port = collisionServer.address().port
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug,
          name: 'Normalized Collision',
          transport: 'streamable-http',
          url: `http://127.0.0.1:${port}/mcp`,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const testRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/test`, {})
        await assertTestFailed(ctx, env, createRes.body.server.id, testRes)
      } finally {
        await closeServer(collisionServer).catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f13-malformed-initialize-result',
    tier: 2,
    features: [13],
    title: 'Malformed initialize JSON-RPC result sets connectionStatus=error cleanly',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const brokenServer = createServer(async (req, res) => {
        const chunks = []
        for await (const c of req) chunks.push(c)
        let body = {}
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          body = {}
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: { broken: true } }))
      })
      await new Promise((resolve, reject) => {
        brokenServer.once('error', reject)
        brokenServer.listen(0, '127.0.0.1', () => resolve())
      })
      const port = brokenServer.address().port
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('bad_init'),
          name: 'Malformed Initialize',
          transport: 'streamable-http',
          url: `http://127.0.0.1:${port}/mcp`,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const testRes = await env.http.post(`/api/v1/mcp-servers/${createRes.body.server.id}/test`, {})
        await assertTestFailed(ctx, env, createRes.body.server.id, testRes)
      } finally {
        await closeServer(brokenServer).catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f13-nonexistent-server-404',
    tier: 2,
    features: [13],
    title: 'POST /api/v1/mcp-servers/:id/test returns 404 E_NOT_FOUND for unknown server id',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const res = await env.http.post('/api/v1/mcp-servers/mcp_does_not_exist/test', {})
      env.http.expectError(res, 404, 'E_NOT_FOUND')
    },
  })

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Feature 20 — Hub Streamable HTTP Relay / Scoped Sync Boundaries (5 Tier 2 tests)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  registry.add({
    id: 't2-f20-relay-rejects-unauth-and-device-token',
    tier: 2,
    features: [20],
    title: 'Hub relay rejects unauthenticated requests (401) and device-role tokens (403)',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp()
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('relay_auth'),
          name: 'Relay Auth Gate',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        assert.equal((await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, { enabled: true })).status, 200)

        const initPayload = {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'unauth-probe', version: '1.0.0' },
          },
        }
        const headers = { accept: 'application/json, text/event-stream' }

        const unauthRes = await env.http.post(`/api/v1/mcp/relay/${serverId}`, initPayload, {
          token: null,
          headers,
        })
        env.http.expectError(unauthRes, 401, 'E_UNAUTHENTICATED')

        const devTok = await env.tokens.pairDevice('relay-dev-rejected', 'write')
        const devRes = await env.http.post(`/api/v1/mcp/relay/${serverId}`, initPayload, {
          token: devTok.token,
          headers,
        })
        env.http.expectError(devRes, 403, 'E_FORBIDDEN')
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f20-relay-blocks-cross-bot-unbound-server',
    tier: 2,
    features: [20],
    title: 'Bot B token is rejected (403 E_FORBIDDEN) on relay for server bound only to Bot A',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp()
      try {
        const botARes = await env.http.post('/api/v1/bots', { name: 'Bot Alpha' })
        const botBRes = await env.http.post('/api/v1/bots', { name: 'Bot Beta' })
        assert.equal(botARes.status, 201)
        assert.equal(botBRes.status, 201)
        const botAId = botARes.body.agent.id
        const botBId = botBRes.body.agent.id

        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('relay_xbot'),
          name: 'Cross Bot Isolation',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id

        assert.equal((await env.http.put(`/api/v1/bots/${botAId}/mcp-servers/${serverId}`, { enabled: true })).status, 200)
        streamable.clearCapturedRequests()

        const botBTok = await env.tokens.pairAgent('bot-b-relay', botBId)
        const res = await env.http.post(
          `/api/v1/mcp/relay/${serverId}`,
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-11-25',
              capabilities: {},
              clientInfo: { name: 'bot-b', version: '1.0.0' },
            },
          },
          {
            token: botBTok.token,
            headers: { accept: 'application/json, text/event-stream' },
          },
        )
        env.http.expectError(res, 403, 'E_FORBIDDEN')
        assert.equal(streamable.getCapturedRequests().length, 0, 'Unbound Bot B must never reach upstream MCP server')
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f20-relay-blocks-monitor-and-reporter-tokens',
    tier: 2,
    features: [20],
    title: 'Built-in ag_monitor and ag_reporter tokens are blocked (403) at relay and omitted from node.mcp.sync',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp()
      try {
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('relay_builtin'),
          name: 'Built-in Worker Block',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        assert.equal((await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, { enabled: true })).status, 200)

        const monTok = await env.tokens.pairAgent('mon-relay', 'ag_monitor')
        const repTok = await env.tokens.pairAgent('rep-relay', 'ag_reporter')
        const initBody = {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'builtin-probe', version: '1.0.0' },
          },
        }
        const headers = { accept: 'application/json, text/event-stream' }

        const monRes = await env.http.post(`/api/v1/mcp/relay/${serverId}`, initBody, { token: monTok.token, headers })
        const repRes = await env.http.post(`/api/v1/mcp/relay/${serverId}`, initBody, { token: repTok.token, headers })
        env.http.expectError(monRes, 403, 'E_FORBIDDEN')
        env.http.expectError(repRes, 403, 'E_FORBIDDEN')

        for (const syncCall of env.device.calls.mcpSync) {
          assert.equal('ag_monitor' in (syncCall.agents ?? {}), false)
          assert.equal('ag_reporter' in (syncCall.agents ?? {}), false)
        }
      } finally {
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f20-relay-denies-disallowed-tool-call',
    tier: 2,
    features: [20],
    title: 'Hub relay denies tools/call for tools outside allowedTools without forwarding to upstream',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const streamable = await ctx.mocks.startMockStreamableMcp()
      let relay = null
      try {
        const botRes = await env.http.post('/api/v1/bots', { name: 'Allowlist Guard Bot' })
        assert.equal(botRes.status, 201)
        const botId = botRes.body.agent.id

        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('relay_deny_tool'),
          name: 'Allowlist Deny Tool',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'none',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id

        assert.equal(
          (await env.http.put(`/api/v1/bots/${botId}/mcp-servers/${serverId}`, { enabled: true, allowedTools: ['echo'] }))
            .status,
          200,
        )

        const botTok = await env.tokens.pairAgent('bot-allowlist', botId)
        relay = await openRelayClient(env, serverId, botTok.token)
        streamable.clearCapturedRequests()

        let rejected = false
        try {
          const callRes = await relay.client.callTool({ name: 'add', arguments: { a: 1, b: 2 } })
          if (callRes.isError) rejected = true
        } catch {
          rejected = true
        }
        assert.equal(rejected, true, 'Disallowed tool call must be rejected by relay')
        assert.equal(streamable.getCapturedRequests().length, 0, 'Disallowed tool call must not be forwarded upstream')
      } finally {
        await relay?.close().catch(() => {})
        await streamable.close().catch(() => {})
      }
    },
  })

  registry.add({
    id: 't2-f20-relay-terminal-auth-failure-returns-jsonrpc-32001',
    tier: 2,
    features: [20],
    title: 'Terminal upstream OAuth invalid_grant during relay call returns JSON-RPC -32001 and sets needs_reauth',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer({ accessTokenTtlSeconds: 3600 })
      const streamable = await ctx.mocks.startMockStreamableMcp({
        authFault: {
          status: 401,
          resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
        },
      })
      let relay = null
      try {
        oauth.setOptions({ protectedResourceUrl: streamable.url })
        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: uniqueSlug('relay_32001'),
          name: 'Relay Terminal Auth Failure',
          transport: 'streamable-http',
          url: streamable.url,
          authType: 'oauth2',
        })
        assert.equal(createRes.status, 201)
        const serverId = createRes.body.server.id
        await completeOAuthFlowExpectSuccess(ctx, env, serverId, oauth)

        streamable.setOptions({
          authFault: null,
          validateToken: (authHeader) => oauth.verifyAccessToken(authHeader).valid,
        })
        assert.equal((await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, { enabled: true })).status, 200)

        const agentTok = await env.tokens.pairAgent('chief-32001', 'chief')
        relay = await openRelayClient(env, serverId, agentTok.token)

        oauth.setFaults({ forceInvalidGrant: true })
        streamable.setAuthMode('401')

        let caughtErr = null
        try {
          await relay.client.callTool({ name: 'echo', arguments: { message: 'fail' } })
        } catch (err) {
          caughtErr = err
        }
        assert.ok(caughtErr, 'Expected relay callTool to fail on terminal upstream auth failure')
        const has32001 =
          caughtErr.code === -32001 ||
          String(caughtErr.message ?? '').includes('-32001')

        if (!has32001) {
          const rawPost = await env.http.post(
            `/api/v1/mcp/relay/${serverId}`,
            {
              jsonrpc: '2.0',
              id: 99,
              method: 'tools/call',
              params: { name: 'echo', arguments: { message: 'fail' } },
            },
            {
              token: agentTok.token,
              headers: {
                accept: 'application/json, text/event-stream',
                ...(relay.transport?.sessionId ? { 'mcp-session-id': relay.transport.sessionId } : {}),
              },
            },
          )
          assert.equal(rawPost.body?.error?.code, -32001, `Expected JSON-RPC error -32001, got ${rawPost.text}`)
        }

        const getRes = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
        assert.equal(getRes.status, 200)
        assert.equal(getRes.body.server.authStatus, 'needs_reauth')
      } finally {
        await relay?.close().catch(() => {})
        trackOAuthTokens(ctx.secrets, oauth)
        await streamable.close().catch(() => {})
        await oauth.close().catch(() => {})
      }
    },
  })
}
