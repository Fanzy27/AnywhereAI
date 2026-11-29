import assert from 'node:assert/strict'
import { createServer } from 'node:http'

function makeRemoteServer(overrides = {}) {
  return {
    slug: 't2-srv',
    name: 'Tier 2 Server',
    transport: 'streamable-http',
    url: 'https://mcp.example.com/mcp',
    authType: 'none',
    ...overrides,
  }
}

function trackOAuthArtifacts(env, oauth) {
  const issued = oauth.getIssuedTokens()
  for (const t of issued.accessTokens) env.secrets.track(t.token)
  for (const t of issued.refreshTokens) env.secrets.track(t.token)
  for (const tok of issued.revokedTokens) env.secrets.track(tok)
  for (const c of oauth.getState().clients) {
    if (c.client_secret) env.secrets.track(c.client_secret)
  }
}

async function setupOAuthEnv(ctx, { oauthOpts = {}, mcpOpts = {}, serverOverrides = {} } = {}) {
  const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
  const oauth = await ctx.mocks.startMockOAuthServer(oauthOpts)
  env.registerCleanup(() => oauth.close())
  env.registerCleanup(() => trackOAuthArtifacts(env, oauth))

  const mcp = await ctx.mocks.startMockStreamableMcp({
    resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
    validateToken: (authHeader) => oauth.verifyAccessToken(authHeader).valid,
    ...mcpOpts,
  })
  env.registerCleanup(() => mcp.close())

  if (oauthOpts.protectedResourceUrl === undefined) {
    oauth.setOptions({ protectedResourceUrl: mcp.url })
  }

  const createRes = await env.http.post('/api/v1/mcp-servers', {
    slug: 'oauth-srv',
    name: 'OAuth Test Server',
    transport: 'streamable-http',
    url: mcp.url,
    authType: 'oauth2',
    ...serverOverrides,
  })
  assert.equal(createRes.status, 201, `Create OAuth server failed: ${createRes.text}`)
  return { env, oauth, mcp, server: createRes.body.server }
}

async function completeOAuthFlow(env, serverId, oauth, { timeoutMs = 15_000 } = {}) {
  const startRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, {}, { timeoutMs })
  assert.equal(startRes.status, 200, `oauth/start failed: ${startRes.text}`)
  assert.ok(startRes.body.authorizationUrl, 'authorizationUrl missing')

  const authRes = await fetch(startRes.body.authorizationUrl, {
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  })
  assert.equal(authRes.status, 302, `Expected 302 from /authorize, got ${authRes.status}`)
  const callbackUrl = authRes.headers.get('location')
  assert.ok(callbackUrl, 'Missing Location header from /authorize')

  const cbRes = await env.http.get(callbackUrl, { token: null, redirect: 'manual', timeoutMs })
  assert.ok(cbRes.status >= 200 && cbRes.status < 400, `Callback failed with ${cbRes.status}: ${cbRes.text}`)
  trackOAuthArtifacts(env, oauth)

  const detailRes = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
  assert.equal(detailRes.status, 200)
  assert.equal(detailRes.body.server.authStatus, 'authorized')
  assert.equal(detailRes.body.server.credentials.hasAccessToken, true)
  return { startBody: startRes.body, callbackUrl, server: detailRes.body.server }
}

export function registerTests(registry) {
  // ── Feature 1 Boundaries (5 tests) ─────────────────────────────────────────────────────────────

  registry.add({
    id: 't2-f1-custom-env-monitor-reporter-ids-rejected',
    tier: 2,
    features: [1],
    title: 'Custom AA_MONITOR_AGENT_ID and AA_REPORTER_AGENT_ID overrides excluded',
    async run(ctx) {
      const env = await ctx.createE2EEnv({
        device: true,
        webProxy: false,
        browser: false,
        config: {
          AA_MONITOR_AGENT_ID: 'custom_mon_99',
          AA_REPORTER_AGENT_ID: 'custom_rep_99',
        },
      })
      await env.device.addBotAgent({ id: 'custom_mon_99', kind: 'server-bot', name: 'Worker M' })
      await env.device.addBotAgent({ id: 'custom_rep_99', kind: 'server-bot', name: 'Worker R' })

      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'env-override' }))).body.server
      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/custom_mon_99`, { enabled: true }),
        403,
        'E_FORBIDDEN',
      )
      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/custom_rep_99`, { enabled: true }),
        403,
        'E_FORBIDDEN',
      )
    },
  })

  registry.add({
    id: 't2-f1-custom-id-with-builtin-chinese-name-rejected',
    tier: 2,
    features: [1],
    title: 'Arbitrary agent ID named 监控员 or 报告员 rejected 403',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      await env.device.addBotAgent({ id: 'bot_sneaky_m', kind: 'server-bot', name: '监控员' })
      await env.device.addBotAgent({ id: 'bot_sneaky_r', kind: 'server-bot', name: '报告员' })

      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'sneaky-name' }))).body.server
      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/bot_sneaky_m`, { enabled: true }),
        403,
        'E_FORBIDDEN',
      )
      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/bot_sneaky_r`, { enabled: true }),
        403,
        'E_FORBIDDEN',
      )
    },
  })

  registry.add({
    id: 't2-f1-ineligible-agent-kinds-boundary',
    tier: 2,
    features: [1],
    title: 'Non-super/non-server-bot kinds (device-bot, external, worker, subagent) rejected',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const badKinds = ['device-bot', 'external', 'worker', 'subagent']
      for (const kind of badKinds) {
        await env.device.addBotAgent({ id: `ag_${kind.replace('-', '_')}`, kind, name: `Agent ${kind}` })
      }
      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'bad-kinds' }))).body.server
      for (const kind of badKinds) {
        const id = `ag_${kind.replace('-', '_')}`
        env.http.expectError(
          await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/${id}`, { enabled: true }),
          403,
          'E_FORBIDDEN',
        )
      }
    },
  })

  registry.add({
    id: 't2-f1-whitespace-agent-id-rejected',
    tier: 2,
    features: [1],
    title: 'Whitespace-only agentId rejected with 400 E_VALIDATION',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'ws-agent' }))).body.server
      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/%20%20`, { enabled: true }),
        400,
        'E_VALIDATION',
      )
      env.http.expectError(await env.http.get('/api/v1/bots/%20/mcp-servers'), 400, 'E_VALIDATION')
    },
  })

  registry.add({
    id: 't2-f1-unknown-and-revoked-device-agent-404',
    tier: 2,
    features: [1],
    title: 'Unknown agentId and bot on revoked device rejected with 404 E_NO_AGENT',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'revoked-dev' }))).body.server

      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/missing_bot_99`, { enabled: true }),
        404,
        'E_NO_AGENT',
      )

      await env.device.addBotAgent({ id: 'bot_on_revoked', kind: 'server-bot', name: 'Revokable' })
      assert.equal(
        (await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/bot_on_revoked`, { enabled: true })).status,
        200,
      )

      const revokeRes = await env.http.post(`/api/v1/devices/${env.device.deviceId}/revoke`, {})
      assert.equal(revokeRes.status, 200)

      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/bot_on_revoked`, { enabled: true }),
        404,
        'E_NO_AGENT',
      )
    },
  })

  // ── Feature 2 Boundaries (6 tests) ─────────────────────────────────────────────────────────────

  registry.add({
    id: 't2-f2-rest-auth-guards-on-all-mcp-routes',
    tier: 2,
    features: [2],
    title: 'Missing token (401), device token (403), agent token (403), read token on writes (403) enforced',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'auth-guard' }))).body.server

      const devPair = await env.tokens.pairDevice('e2e-dev', 'write')
      const agentPair = await env.tokens.pairAgent('e2e-ag', 'chief')
      const readPair = await env.tokens.pairClient('e2e-read', 'read')

      // Missing / invalid token -> 401
      env.http.expectError(await env.http.get('/api/v1/mcp-servers', { token: null }), 401, 'E_UNAUTHENTICATED')
      env.http.expectError(
        await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'no-tok' }), { token: 'invalid_tok_123' }),
        401,
        'E_UNAUTHENTICATED',
      )

      // Device & agent tokens -> 403 on all MCP routes
      for (const cli of [devPair.client, agentPair.client]) {
        env.http.expectError(await cli.get('/api/v1/mcp-servers'), 403, 'E_FORBIDDEN')
        env.http.expectError(await cli.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'x1' })), 403, 'E_FORBIDDEN')
        env.http.expectError(await cli.put(`/api/v1/mcp-servers/${srv.id}/bindings/chief`, { enabled: true }), 403, 'E_FORBIDDEN')
        env.http.expectError(await cli.del(`/api/v1/mcp-servers/${srv.id}`), 403, 'E_FORBIDDEN')
      }

      // Read-scoped client token -> 200 on GET, 403 on mutations
      assert.equal((await readPair.client.get('/api/v1/mcp-servers')).status, 200)
      assert.equal((await readPair.client.get(`/api/v1/mcp-servers/${srv.id}`)).status, 200)
      env.http.expectError(
        await readPair.client.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'read-fail' })),
        403,
        'E_FORBIDDEN',
      )
      env.http.expectError(
        await readPair.client.patch(`/api/v1/mcp-servers/${srv.id}`, { version: 1, name: 'No' }),
        403,
        'E_FORBIDDEN',
      )
      env.http.expectError(
        await readPair.client.put(`/api/v1/mcp-servers/${srv.id}/bindings/chief`, { enabled: true }),
        403,
        'E_FORBIDDEN',
      )
      env.http.expectError(await readPair.client.del(`/api/v1/mcp-servers/${srv.id}`), 403, 'E_FORBIDDEN')
    },
  })

  registry.add({
    id: 't2-f2-bot-create-whitespace-padded-builtin-names',
    tier: 2,
    features: [2],
    title: 'POST /api/v1/bots rejects whitespace-padded 监控员 / 报告员',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      env.http.expectError(await env.http.post('/api/v1/bots', { name: ' 监控员 ' }), 409, 'E_CONFLICT')
      env.http.expectError(await env.http.post('/api/v1/bots', { name: ' 报告员 ' }), 409, 'E_CONFLICT')
      assert.equal(env.device.calls.botCreate.length, 0)
    },
  })

  registry.add({
    id: 't2-f2-invalid-binding-payload-rejected',
    tier: 2,
    features: [2],
    title: 'Invalid allowedTools (empty string, >500 items, non-boolean enabled) rejected 400',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'bad-bind-body' }))).body.server

      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/chief`, { allowedTools: [''] }),
        400,
        'E_VALIDATION',
      )
      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/chief`, {
          allowedTools: Array.from({ length: 501 }, (_, i) => `tool_${i}`),
        }),
        400,
        'E_VALIDATION',
      )
      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/chief`, { enabled: 'yes' }),
        400,
        'E_VALIDATION',
      )
    },
  })

  registry.add({
    id: 't2-f2-eligibility-checked-before-missing-server',
    tier: 2,
    features: [2],
    title: 'Binding ag_monitor to nonexistent server still returns 403; chief returns 404',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      env.http.expectError(
        await env.http.put('/api/v1/mcp-servers/mcp_nonexistent/bindings/ag_monitor', { enabled: true }),
        403,
        'E_FORBIDDEN',
      )
      env.http.expectError(
        await env.http.put('/api/v1/mcp-servers/mcp_nonexistent/bindings/chief', { enabled: true }),
        404,
        'E_NOT_FOUND',
      )
    },
  })

  registry.add({
    id: 't2-f2-get-missing-binding-404',
    tier: 2,
    features: [2],
    title: 'GET unbound chief binding returns 404 E_NOT_FOUND',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'unbound-get' }))).body.server

      env.http.expectError(
        await env.http.get(`/api/v1/mcp-servers/${srv.id}/bindings/chief`),
        404,
        'E_NOT_FOUND',
      )
      env.http.expectError(
        await env.http.get(`/api/v1/bots/chief/mcp-servers/${srv.id}`),
        404,
        'E_NOT_FOUND',
      )
    },
  })

  registry.add({
    id: 't2-f2-deleted-bot-cannot-be-bound',
    tier: 2,
    features: [2],
    title: 'Deleted user Bot becomes unroutable and rejected 404 E_NO_AGENT on bind',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const bot = (await env.http.post('/api/v1/bots', { name: 'Temp Bot' })).body.agent
      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'del-bot-bind' }))).body.server

      assert.equal((await env.http.put(`/api/v1/bots/${bot.id}/mcp-servers/${srv.id}`, { enabled: true })).status, 200)
      assert.equal((await env.http.del(`/api/v1/bots/${bot.id}`)).status, 200)

      env.http.expectError(
        await env.http.put(`/api/v1/bots/${bot.id}/mcp-servers/${srv.id}`, { enabled: true }),
        404,
        'E_NO_AGENT',
      )
    },
  })

  // ── Feature 3 Boundaries (6 tests) ─────────────────────────────────────────────────────────────

  registry.add({
    id: 't2-f3-reserved-slug-anywhere-case-insensitive',
    tier: 2,
    features: [3],
    title: 'Reserved slug anywhere (any case) rejected 409 E_CONFLICT on POST and PATCH',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      for (const slug of ['anywhere', 'Anywhere', 'ANYWHERE']) {
        const res = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug }))
        env.http.expectError(res, 409, 'E_CONFLICT')
        assert.equal(res.body?.error?.details?.reason ?? res.body?.details?.reason, 'reserved_slug')
      }

      const valid = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'valid-s' }))).body.server
      const patchRes = await env.http.patch(`/api/v1/mcp-servers/${valid.id}`, { version: 1, slug: 'ANYWHERE' })
      env.http.expectError(patchRes, 409, 'E_CONFLICT')
      assert.equal(patchRes.body?.error?.details?.reason ?? patchRes.body?.details?.reason, 'reserved_slug')
    },
  })

  registry.add({
    id: 't2-f3-duplicate-slug-case-insensitive',
    tier: 2,
    features: [3],
    title: 'Duplicate slug (case-insensitive) rejected 409 E_CONFLICT on POST and PATCH',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      assert.equal(
        (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'MyGitHub' }))).status,
        201,
      )
      const dupPost = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'mygithub' }))
      env.http.expectError(dupPost, 409, 'E_CONFLICT')
      assert.equal(dupPost.body?.error?.details?.reason ?? dupPost.body?.details?.reason, 'duplicate_slug')

      const other = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'other' }))).body.server
      const dupPatch = await env.http.patch(`/api/v1/mcp-servers/${other.id}`, { version: 1, slug: 'MYGITHUB' })
      env.http.expectError(dupPatch, 409, 'E_CONFLICT')
      assert.equal(dupPatch.body?.error?.details?.reason ?? dupPatch.body?.details?.reason, 'duplicate_slug')
    },
  })

  registry.add({
    id: 't2-f3-slug-length-and-char-boundaries',
    tier: 2,
    features: [3],
    title: 'Slug 1-char & 32-char accepted; empty, leading symbol, 33-char, dots rejected 400',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      assert.equal((await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'a' }))).status, 201)
      assert.equal(
        (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: `a${'b'.repeat(31)}` }))).status,
        201,
      )

      for (const badSlug of ['', '-abc', '_abc', 'a'.repeat(33), 'bad.slug', 'bad slug']) {
        env.http.expectError(
          await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: badSlug })),
          400,
          'E_VALIDATION',
        )
      }
    },
  })

  registry.add({
    id: 't2-f3-transport-fields-and-timeout-boundaries',
    tier: 2,
    features: [3],
    title: 'Transport field requirements, stdio auth restriction, URL length, timeout bounds',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })

      env.http.expectError(
        await env.http.post('/api/v1/mcp-servers', { slug: 's-nocmd', name: 'NoCmd', transport: 'stdio' }),
        400,
        'E_VALIDATION',
      )
      env.http.expectError(
        await env.http.post('/api/v1/mcp-servers', {
          slug: 's-badauth',
          name: 'BadAuth',
          transport: 'stdio',
          command: 'node',
          authType: 'bearer',
        }),
        400,
        'E_VALIDATION',
      )
      env.http.expectError(
        await env.http.post('/api/v1/mcp-servers', { slug: 's-nourl', name: 'NoUrl', transport: 'sse' }),
        400,
        'E_VALIDATION',
      )
      env.http.expectError(
        await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 's-ftp', url: 'ftp://host/mcp' })),
        400,
        'E_VALIDATION',
      )
      const longUrl = `https://example.com/${'a'.repeat(2049)}`
      env.http.expectError(
        await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 's-longurl', url: longUrl })),
        400,
        'E_VALIDATION',
      )
      env.http.expectError(
        await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 's-tlow', toolCallTimeoutMs: 999 })),
        400,
        'E_VALIDATION',
      )
      env.http.expectError(
        await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 's-thigh', toolCallTimeoutMs: 600001 })),
        400,
        'E_VALIDATION',
      )

      assert.equal(
        (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 's-tmin', toolCallTimeoutMs: 1000 })))
          .status,
        201,
      )
      assert.equal(
        (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 's-tmax', toolCallTimeoutMs: 600000 })))
          .status,
        201,
      )
    },
  })

  registry.add({
    id: 't2-f3-patch-version-and-missing-id-boundaries',
    tier: 2,
    features: [3],
    title: 'PATCH with version<=0/missing -> 400; missing server on GET/PATCH/DELETE -> 404',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'ver-bound' }))).body.server

      env.http.expectError(await env.http.patch(`/api/v1/mcp-servers/${srv.id}`, { version: 0 }), 400, 'E_VALIDATION')
      env.http.expectError(await env.http.patch(`/api/v1/mcp-servers/${srv.id}`, { version: -1 }), 400, 'E_VALIDATION')
      env.http.expectError(await env.http.patch(`/api/v1/mcp-servers/${srv.id}`, { name: 'NoVer' }), 400, 'E_VALIDATION')

      env.http.expectError(await env.http.get('/api/v1/mcp-servers/mcp_missing_1'), 404, 'E_NOT_FOUND')
      env.http.expectError(
        await env.http.patch('/api/v1/mcp-servers/mcp_missing_1', { version: 1, name: 'X' }),
        404,
        'E_NOT_FOUND',
      )
      env.http.expectError(await env.http.del('/api/v1/mcp-servers/mcp_missing_1'), 404, 'E_NOT_FOUND')
    },
  })

  registry.add({
    id: 't2-f3-name-length-boundaries',
    tier: 2,
    features: [3],
    title: 'Empty/whitespace name & 201-char name rejected 400; 200-char name accepted 201',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      env.http.expectError(
        await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'n-ws', name: '   ' })),
        400,
        'E_VALIDATION',
      )
      env.http.expectError(
        await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'n-201', name: 'x'.repeat(201) })),
        400,
        'E_VALIDATION',
      )
      const okRes = await env.http.post(
        '/api/v1/mcp-servers',
        makeRemoteServer({ slug: 'n-200', name: 'x'.repeat(200) }),
      )
      assert.equal(okRes.status, 201)
      assert.equal(okRes.body.server.name.length, 200)
    },
  })

  // ── Feature 4 Boundaries (6 tests) ─────────────────────────────────────────────────────────────

  registry.add({
    id: 't2-f4-parse-empty-and-comments-only-rejected',
    tier: 2,
    features: [4],
    title: 'Parse rejects empty string, whitespace, and comment-only input with 400',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      for (const input of ['', '   \n\t ', '# comment\n# second comment', '// js comment\n{}']) {
        env.http.expectError(await env.http.post('/api/v1/mcp-servers/parse', { input }), 400, 'E_VALIDATION')
      }
    },
  })

  registry.add({
    id: 't2-f4-parse-shell-injection-and-var-expansion',
    tier: 2,
    features: [4],
    title: 'Parse rejects shell metacharacters (;, &&, backticks, $()) and $VAR expansion',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const badInputs = [
        'npx mcp; rm -rf /',
        'npx mcp && id',
        'npx `id`',
        'node $(whoami)',
        'API_KEY=$SECRET node srv.js',
        'node ${HOME}/srv.js',
      ]
      for (const input of badInputs) {
        env.http.expectError(await env.http.post('/api/v1/mcp-servers/parse', { input }), 400, 'E_VALIDATION')
      }
    },
  })

  registry.add({
    id: 't2-f4-parse-unclosed-quotes-and-broken-jsonc',
    tier: 2,
    features: [4],
    title: 'Parse rejects unclosed quotes, unterminated /* comment, and non-object JSON',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      for (const input of ['node "unclosed', '{"mcpServers": { /* open', '["a"]']) {
        env.http.expectError(await env.http.post('/api/v1/mcp-servers/parse', { input }), 400, 'E_VALIDATION')
      }
    },
  })

  registry.add({
    id: 't2-f4-parse-template-vars-skipped-with-warnings',
    tier: 2,
    features: [4],
    title: 'JSON entries with ${VAR}/{env:VAR}/!cmd are skipped with warnings',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const mixed = JSON.stringify({
        mcpServers: {
          bad_url: { url: 'https://a.com/${ID}' },
          bad_env: { command: 'node', args: ['srv.js'], env: { TOK: '{env:SECRET}' } },
          bad_cmd: { command: '!run-something' },
          good: { url: 'https://b.com/mcp' },
        },
      })
      const r1 = await env.http.post('/api/v1/mcp-servers/parse', { input: mixed })
      assert.equal(r1.status, 200)
      assert.equal(r1.body.servers.length, 1)
      assert.equal(r1.body.servers[0].name, 'good')
      assert.ok(r1.body.warnings.length >= 3)

      const onlyBad = JSON.stringify({ mcpServers: { bad: { url: 'https://a.com/${ID}' } } })
      env.http.expectError(await env.http.post('/api/v1/mcp-servers/parse', { input: onlyBad }), 400, 'E_VALIDATION')
    },
  })

  registry.add({
    id: 't2-f4-parse-cli-flag-errors',
    tier: 2,
    features: [4],
    title: 'Parse rejects unsupported/malformed claude/codex CLI flags and missing args',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const badClis = [
        'claude mcp add --client-id x foo https://a.com',
        'claude mcp add onlyname',
        'codex mcp add foo --bearer-token-env-var TOK --url https://a.com',
        'codex mcp add foo --url https://a.com -- node srv.js',
      ]
      for (const input of badClis) {
        env.http.expectError(await env.http.post('/api/v1/mcp-servers/parse', { input }), 400, 'E_VALIDATION')
      }
    },
  })

  registry.add({
    id: 't2-f4-parse-slug-dedup-reserved-and-disabled',
    tier: 2,
    features: [4],
    title: 'Parse renames reserved anywhere slug to anywhere-2 and deduplicates collisions',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const input = JSON.stringify({
        mcpServers: {
          anywhere: { url: 'https://a.com/mcp', disabled: true },
          'my-srv': { url: 'https://b.com/mcp' },
          'MY-SRV': { url: 'https://c.com/mcp' },
          'my.srv': { url: 'https://d.com/mcp' },
        },
      })
      const res = await env.http.post('/api/v1/mcp-servers/parse', { input })
      assert.equal(res.status, 200)
      assert.equal(res.body.servers.length, 4)

      const anyEntry = res.body.servers.find((s) => s.name === 'anywhere')
      assert.ok(anyEntry)
      assert.equal(anyEntry.slug, 'anywhere-2')
      assert.equal(anyEntry.disabled, true)

      const slugs = res.body.servers.map((s) => s.slug.toLowerCase())
      assert.equal(new Set(slugs).size, 4, `Expected 4 unique slugs, got ${JSON.stringify(slugs)}`)
    },
  })

  // ── Feature 5 Boundaries (5 tests) ─────────────────────────────────────────────────────────────

  registry.add({
    id: 't2-f5-url-embedded-userinfo-rejected',
    tier: 2,
    features: [5],
    title: 'URLs with embedded user:pass@ or token@ rejected on create, patch, and parse',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const valid = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'userinfo-ok' }))).body.server

      for (const badUrl of ['https://user:pass@mcp.example.com/mcp', 'https://tok@mcp.example.com/sse']) {
        env.http.expectError(
          await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'bad-ui', url: badUrl })),
          400,
          'E_VALIDATION',
        )
        env.http.expectError(
          await env.http.patch(`/api/v1/mcp-servers/${valid.id}`, { version: 1, url: badUrl }),
          400,
          'E_VALIDATION',
        )
        env.http.expectError(await env.http.post('/api/v1/mcp-servers/parse', { input: badUrl }), 400, 'E_VALIDATION')
      }
    },
  })

  registry.add({
    id: 't2-f5-header-crlf-nul-and-duplicate-case',
    tier: 2,
    features: [5],
    title: 'HTTP headers reject CR, LF, NUL, empty value, bad name, and case-insensitive duplicates',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const badPayloads = [
        [{ key: 'X-Bad', value: 'a\rb' }],
        [{ key: 'X-Bad', value: 'a\nb' }],
        [{ key: 'X-Bad', value: 'a\0b' }],
        [{ key: 'X-Empty', value: '' }],
        [{ key: 'Bad Header', value: 'val' }],
        [
          { key: 'X-Key', value: '1' },
          { key: 'x-key', value: '2' },
        ],
      ]
      for (let i = 0; i < badPayloads.length; i++) {
        env.http.expectError(
          await env.http.post('/api/v1/mcp-servers', {
            slug: `bad-hdr-${i}`,
            name: `BadHdr ${i}`,
            transport: 'streamable-http',
            url: 'https://mcp.example.com/mcp',
            authType: 'headers',
            credentials: { headers: badPayloads[i] },
          }),
          400,
          'E_VALIDATION',
        )
      }
    },
  })

  registry.add({
    id: 't2-f5-stdio-env-invalid-names-nul-duplicate',
    tier: 2,
    features: [5],
    title: 'Stdio env rejects invalid names, NUL bytes, and duplicate keys',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const badEnvs = [
        [{ key: '1BAD', value: 'x' }],
        [{ key: 'BAD-KEY', value: 'x' }],
        [{ key: 'GOOD_KEY', value: 'a\0b' }],
        [
          { key: 'FOO', value: '1' },
          { key: 'FOO', value: '2' },
        ],
      ]
      for (let i = 0; i < badEnvs.length; i++) {
        env.http.expectError(
          await env.http.post('/api/v1/mcp-servers', {
            slug: `bad-env-${i}`,
            name: `BadEnv ${i}`,
            transport: 'stdio',
            command: 'node',
            authType: 'none',
            credentials: { env: badEnvs[i] },
          }),
          400,
          'E_VALIDATION',
        )
      }
    },
  })

  registry.add({
    id: 't2-f5-auth-type-credential-mismatch',
    tier: 2,
    features: [5],
    title: 'Credential fields mismatched with authType or transport rejected 400',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const tok = env.secrets.track('t_123456')
      const key = env.secrets.track('k_123456')
      const hdr = env.secrets.track('hdr_123456')
      const envVal = env.secrets.track('env_123456')
      const sec = env.secrets.track('s_123456')
      const cases = [
        { transport: 'streamable-http', url: 'https://a.com/mcp', authType: 'api_key', credentials: { bearerToken: { value: tok } } },
        { transport: 'streamable-http', url: 'https://a.com/mcp', authType: 'none', credentials: { apiKey: { value: key } } },
        { transport: 'streamable-http', url: 'https://a.com/mcp', authType: 'oauth2', credentials: { headers: [{ key: 'X-A', value: hdr }] } },
        { transport: 'streamable-http', url: 'https://a.com/mcp', authType: 'none', credentials: { env: [{ key: 'A', value: envVal }] } },
        { transport: 'stdio', command: 'node', authType: 'none', credentials: { apiKey: { value: key } } },
        { transport: 'streamable-http', url: 'https://a.com/mcp', authType: 'bearer', credentials: { oauthClientSecret: { value: sec } } },
      ]
      for (let i = 0; i < cases.length; i++) {
        env.http.expectError(
          await env.http.post('/api/v1/mcp-servers', { slug: `mismatch-${i}`, name: `Mismatch ${i}`, ...cases[i] }),
          400,
          'E_VALIDATION',
        )
      }
    },
  })

  registry.add({
    id: 't2-f5-missing-secret-sets-unconfigured',
    tier: 2,
    features: [5],
    title: 'Creating api_key, bearer, or headers without secret sets authStatus unconfigured',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const r1 = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'unconf-ak', authType: 'api_key' }))
      const r2 = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'unconf-br', authType: 'bearer' }))
      const r3 = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'unconf-hd', authType: 'headers' }))

      assert.equal(r1.status, 201)
      assert.equal(r1.body.server.authStatus, 'unconfigured')
      assert.equal(r1.body.server.credentials.hasApiKey, false)

      assert.equal(r2.status, 201)
      assert.equal(r2.body.server.authStatus, 'unconfigured')
      assert.equal(r2.body.server.credentials.hasBearerToken, false)

      assert.equal(r3.status, 201)
      assert.equal(r3.body.server.authStatus, 'unconfigured')
      assert.deepEqual(r3.body.server.credentials.headers, [])
    },
  })

  // ── Feature 6 Boundaries (6 tests) ─────────────────────────────────────────────────────────────

  registry.add({
    id: 't2-f6-keep-true-on-create-rejected',
    tier: 2,
    features: [6],
    title: 'keep: true on POST /api/v1/mcp-servers rejected 400 E_VALIDATION',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const cases = [
        { authType: 'api_key', credentials: { apiKey: { keep: true } } },
        { authType: 'bearer', credentials: { bearerToken: { keep: true } } },
        { authType: 'headers', credentials: { headers: [{ key: 'X-A', keep: true }] } },
        { transport: 'stdio', command: 'node', url: undefined, authType: 'none', credentials: { env: [{ key: 'E', keep: true }] } },
        { authType: 'oauth2', credentials: { oauthClientSecret: { keep: true } } },
      ]
      for (let i = 0; i < cases.length; i++) {
        env.http.expectError(
          await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: `keep-create-${i}`, ...cases[i] })),
          400,
          'E_VALIDATION',
        )
      }
    },
  })

  registry.add({
    id: 't2-f6-secret-input-both-or-neither-rejected',
    tier: 2,
    features: [6],
    title: 'Secret input with both keep+value or neither rejected 400 E_VALIDATION',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const akSrv = (
        await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'si-ak', authType: 'api_key' }))
      ).body.server
      const hdSrv = (
        await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'si-hd', authType: 'headers' }))
      ).body.server

      env.http.expectError(
        await env.http.patch(`/api/v1/mcp-servers/${akSrv.id}`, {
          version: 1,
          credentials: { apiKey: { keep: true, value: 'abc_123456' } },
        }),
        400,
        'E_VALIDATION',
      )
      env.http.expectError(
        await env.http.patch(`/api/v1/mcp-servers/${akSrv.id}`, {
          version: 1,
          credentials: { apiKey: {} },
        }),
        400,
        'E_VALIDATION',
      )
      env.http.expectError(
        await env.http.patch(`/api/v1/mcp-servers/${hdSrv.id}`, {
          version: 1,
          credentials: { headers: [{ key: 'X-A', keep: true, value: 'abc' }] },
        }),
        400,
        'E_VALIDATION',
      )
      env.http.expectError(
        await env.http.patch(`/api/v1/mcp-servers/${hdSrv.id}`, {
          version: 1,
          credentials: { headers: [{ key: 'X-A' }] },
        }),
        400,
        'E_VALIDATION',
      )
    },
  })

  registry.add({
    id: 't2-f6-keep-true-destination-change-409',
    tier: 2,
    features: [6],
    title: 'keep: true rejected 409 (destination_changed) on origin, port, transport, or command change',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const sec = env.secrets.track('dest_change_secret_12345')

      const remote = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: 'dest-remote',
          name: 'Dest Remote',
          transport: 'streamable-http',
          url: 'https://a.example.com/mcp',
          authType: 'api_key',
          credentials: { apiKey: { value: sec } },
        })
      ).body.server

      for (const patch of [
        { version: 1, url: 'https://b.example.com/mcp', credentials: { apiKey: { keep: true } } },
        { version: 1, url: 'https://a.example.com:8443/mcp', credentials: { apiKey: { keep: true } } },
        { version: 1, transport: 'sse', url: 'https://a.example.com/mcp', credentials: { apiKey: { keep: true } } },
      ]) {
        const r = await env.http.patch(`/api/v1/mcp-servers/${remote.id}`, patch)
        env.http.expectError(r, 409, 'E_CONFLICT')
        assert.equal(r.body?.error?.details?.reason ?? r.body?.details?.reason, 'destination_changed')
      }

      const local = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: 'dest-stdio',
          name: 'Dest Stdio',
          transport: 'stdio',
          command: 'node',
          authType: 'none',
          credentials: { env: [{ key: 'K', value: sec }] },
        })
      ).body.server

      const rStdio = await env.http.patch(`/api/v1/mcp-servers/${local.id}`, {
        version: 1,
        command: 'python3',
        credentials: { env: [{ key: 'K', keep: true }] },
      })
      env.http.expectError(rStdio, 409, 'E_CONFLICT')
      assert.equal(rStdio.body?.error?.details?.reason ?? rStdio.body?.details?.reason, 'destination_changed')
    },
  })

  registry.add({
    id: 't2-f6-keep-true-no-saved-value-409',
    tier: 2,
    features: [6],
    title: 'keep: true when no saved secret exists rejected 409 (saved_value_missing)',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const akSrv = (
        await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'missing-ak', authType: 'api_key' }))
      ).body.server
      const r1 = await env.http.patch(`/api/v1/mcp-servers/${akSrv.id}`, {
        version: 1,
        credentials: { apiKey: { keep: true } },
      })
      env.http.expectError(r1, 409, 'E_CONFLICT')
      assert.equal(r1.body?.error?.details?.reason ?? r1.body?.details?.reason, 'saved_value_missing')

      const hdSrv = (
        await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'missing-hd', authType: 'headers' }))
      ).body.server
      const r2 = await env.http.patch(`/api/v1/mcp-servers/${hdSrv.id}`, {
        version: 1,
        credentials: { headers: [{ key: 'X-Missing', keep: true }] },
      })
      env.http.expectError(r2, 409, 'E_CONFLICT')
      assert.equal(r2.body?.error?.details?.reason ?? r2.body?.details?.reason, 'saved_value_missing')
    },
  })

  registry.add({
    id: 't2-f6-keep-true-normalized-default-port-succeeds',
    tier: 2,
    features: [6],
    title: 'keep: true succeeds when URL origin normalizes identically (uppercase host, :443/:80)',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const tokHttps = env.secrets.track('norm_port_https_secret_111')
      const tokHttp = env.secrets.track('norm_port_http_secret_222')

      const s1 = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: 'norm-443',
          name: 'Norm 443',
          transport: 'streamable-http',
          url: 'https://api.example.com/v1',
          authType: 'bearer',
          credentials: { bearerToken: { value: tokHttps } },
        })
      ).body.server
      const p1 = await env.http.patch(`/api/v1/mcp-servers/${s1.id}`, {
        version: 1,
        url: 'https://API.EXAMPLE.COM:443/v2',
        credentials: { bearerToken: { keep: true } },
      })
      assert.equal(p1.status, 200)
      assert.equal(p1.body.server.credentials.hasBearerToken, true)

      const s2 = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: 'norm-80',
          name: 'Norm 80',
          transport: 'streamable-http',
          url: 'http://api.example.com/v1',
          authType: 'bearer',
          credentials: { bearerToken: { value: tokHttp } },
        })
      ).body.server
      const p2 = await env.http.patch(`/api/v1/mcp-servers/${s2.id}`, {
        version: 1,
        url: 'http://API.EXAMPLE.COM:80/v2',
        credentials: { bearerToken: { keep: true } },
      })
      assert.equal(p2.status, 200)
      assert.equal(p2.body.server.credentials.hasBearerToken, true)
    },
  })

  registry.add({
    id: 't2-f6-auth-type-change-wipes-old-secret',
    tier: 2,
    features: [6],
    title: 'Switching authType wipes prior secret so switching back with keep: true fails 409',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const tok = env.secrets.track('switch_auth_wipe_bearer_333')
      const s = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: 'wipe-switch',
          name: 'Wipe Switch',
          transport: 'streamable-http',
          url: 'https://wipe.example.com/mcp',
          authType: 'bearer',
          credentials: { bearerToken: { value: tok } },
        })
      ).body.server

      const toNone = await env.http.patch(`/api/v1/mcp-servers/${s.id}`, { version: 1, authType: 'none' })
      assert.equal(toNone.status, 200)
      assert.equal(toNone.body.server.credentials.hasBearerToken, false)

      const backBearer = await env.http.patch(`/api/v1/mcp-servers/${s.id}`, {
        version: 2,
        authType: 'bearer',
        credentials: { bearerToken: { keep: true } },
      })
      env.http.expectError(backBearer, 409, 'E_CONFLICT')
      assert.equal(backBearer.body?.error?.details?.reason ?? backBearer.body?.details?.reason, 'saved_value_missing')
    },
  })

  // ── Feature 7 Boundaries (5 tests) ─────────────────────────────────────────────────────────────

  registry.add({
    id: 't2-f7-disabled-server-and-disabled-binding',
    tier: 2,
    features: [7],
    title: 'Disabled server and enabled=false binding persist accurately',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const sDisabled = (
        await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'srv-off', enabled: false }))
      ).body.server
      assert.equal(sDisabled.connectionStatus, 'disabled')
      const b1 = await env.http.put(`/api/v1/mcp-servers/${sDisabled.id}/bindings/chief`, { enabled: true })
      assert.equal(b1.status, 200)
      assert.equal(b1.body.binding.enabled, true)

      const sEnabled = (
        await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'srv-on', enabled: true }))
      ).body.server
      const b2 = await env.http.put(`/api/v1/mcp-servers/${sEnabled.id}/bindings/chief`, { enabled: false })
      assert.equal(b2.status, 200)
      assert.equal(b2.body.binding.enabled, false)
    },
  })

  registry.add({
    id: 't2-f7-binding-upsert-preserves-created-at',
    tier: 2,
    features: [7],
    title: 'Repeated PUT binding updates existing row without duplicating',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'upsert-row' }))).body.server

      const first = (
        await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/chief`, {
          enabled: true,
          allowedTools: ['a'],
        })
      ).body.binding
      const second = (
        await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/chief`, {
          enabled: true,
          allowedTools: ['b'],
        })
      ).body.binding

      assert.equal(second.createdAt, first.createdAt)
      assert.ok(second.updatedAt >= first.updatedAt)
      assert.deepEqual(second.allowedTools, ['b'])

      const listRes = await env.http.get(`/api/v1/mcp-servers/${srv.id}/bindings`)
      assert.equal(listRes.status, 200)
      assert.equal(listRes.body.bindings.length, 1)
    },
  })

  registry.add({
    id: 't2-f7-allowlist-empty-array-vs-null',
    tier: 2,
    features: [7],
    title: 'Distinguish allowedTools: [] (empty) from null (all tools)',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const s1 = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'allow-empty' }))).body.server
      const s2 = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'allow-null' }))).body.server

      const b1 = (await env.http.put(`/api/v1/mcp-servers/${s1.id}/bindings/chief`, { enabled: true, allowedTools: [] }))
        .body.binding
      const b2 = (
        await env.http.put(`/api/v1/mcp-servers/${s2.id}/bindings/chief`, { enabled: true, allowedTools: null })
      ).body.binding

      assert.deepEqual(b1.allowedTools, [])
      assert.strictEqual(b2.allowedTools, null)
    },
  })

  registry.add({
    id: 't2-f7-allowlist-over-500-rejected',
    tier: 2,
    features: [7],
    title: 'Binding allowedTools exceeding 500 items rejected 400 E_VALIDATION',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'allow-501' }))).body.server
      const res = await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/chief`, {
        enabled: true,
        allowedTools: Array.from({ length: 501 }, (_, i) => `t_${i}`),
      })
      env.http.expectError(res, 400, 'E_VALIDATION')
    },
  })

  registry.add({
    id: 't2-f7-delete-server-clears-multi-agent-bindings',
    tier: 2,
    features: [7],
    title: 'Deleting server with multiple bound agents cleans all agent binding lists',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const bot1 = (await env.http.post('/api/v1/bots', { name: 'MultiBot 1' })).body.agent
      const bot2 = (await env.http.post('/api/v1/bots', { name: 'MultiBot 2' })).body.agent
      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'del-multi' }))).body.server

      for (const agentId of ['chief', bot1.id, bot2.id]) {
        assert.equal((await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/${agentId}`, { enabled: true })).status, 200)
      }

      assert.equal((await env.http.del(`/api/v1/mcp-servers/${srv.id}`)).status, 200)

      for (const agentId of ['chief', bot1.id, bot2.id]) {
        const listRes = await env.http.get(`/api/v1/bots/${agentId}/mcp-servers`)
        assert.equal(listRes.status, 200)
        assert.deepEqual(listRes.body.bindings, [])
      }
    },
  })

  // ── Feature 8 Boundaries (5 tests) ─────────────────────────────────────────────────────────────

  registry.add({
    id: 't2-f8-duplicate-raw-tool-names-409',
    tier: 2,
    features: [8],
    title: 'Duplicate raw tool names in cachedTools rejected 409 E_CONFLICT',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const res = await env.http.post(
        '/api/v1/mcp-servers',
        makeRemoteServer({
          slug: 'dup-tools',
          cachedTools: [{ name: 'search' }, { name: 'search' }],
        }),
      )
      env.http.expectError(res, 409, 'E_CONFLICT')
      assert.equal(res.body?.error?.details?.reason ?? res.body?.details?.reason, 'duplicate_mcp_tool')
    },
  })

  registry.add({
    id: 't2-f8-64-char-boundary-vs-65-char-hash',
    tier: 2,
    features: [8],
    title: 'Exact 64-char mcp__slug__raw stays unhashed; 65-char gets 12-hex hash suffix',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const exact54 = 'a'.repeat(54) // 'mcp__srv__' is 10 chars -> 64 total
      const over55 = 'a'.repeat(55) // 65 total -> hashed
      const res = await env.http.post(
        '/api/v1/mcp-servers',
        makeRemoteServer({
          slug: 'srv',
          cachedTools: [{ name: exact54 }, { name: over55 }],
        }),
      )
      assert.equal(res.status, 201)
      const [t64, t65] = res.body.server.cachedTools
      assert.equal(t64.publicName, `mcp__srv__${exact54}`)
      assert.equal(t64.publicName.length, 64)
      ctx.assertions.assertCachedTool(t64, 'srv')

      assert.equal(t65.publicName.length, 64)
      assert.match(t65.publicName, /_[0-9a-f]{12}$/)
      ctx.assertions.assertCachedTool(t65, 'srv')
    },
  })

  registry.add({
    id: 't2-f8-punctuation-variants-stay-distinct',
    tier: 2,
    features: [8],
    title: 'Punctuation variants (a.b, a_b, a/b) produce distinct publicNames',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const res = await env.http.post(
        '/api/v1/mcp-servers',
        makeRemoteServer({
          slug: 'punct',
          cachedTools: [{ name: 'a.b' }, { name: 'a_b' }, { name: 'a/b' }],
        }),
      )
      assert.equal(res.status, 201)
      const tools = res.body.server.cachedTools
      assert.equal(tools.length, 3)
      for (const t of tools) ctx.assertions.assertCachedTool(t, 'punct')
      const names = tools.map((t) => t.publicName)
      assert.equal(new Set(names).size, 3, `Expected 3 unique publicNames, got ${JSON.stringify(names)}`)
    },
  })

  registry.add({
    id: 't2-f8-cached-tools-count-and-name-bounds',
    tier: 2,
    features: [8],
    title: 'cachedTools > 500 items, empty tool name, or >200-char tool name rejected 400',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      env.http.expectError(
        await env.http.post(
          '/api/v1/mcp-servers',
          makeRemoteServer({
            slug: 'too-many-tools',
            cachedTools: Array.from({ length: 501 }, (_, i) => ({ name: `tool_${i}` })),
          }),
        ),
        400,
        'E_VALIDATION',
      )
      env.http.expectError(
        await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'empty-tname', cachedTools: [{ name: '' }] })),
        400,
        'E_VALIDATION',
      )
      env.http.expectError(
        await env.http.post(
          '/api/v1/mcp-servers',
          makeRemoteServer({ slug: 'long-tname', cachedTools: [{ name: 't'.repeat(201) }] }),
        ),
        400,
        'E_VALIDATION',
      )
    },
  })

  registry.add({
    id: 't2-f8-slug-rename-with-long-tools-recomputes-hash',
    tier: 2,
    features: [8],
    title: 'Renaming server slug recomputes deterministic SHA-256 hash suffix for long tools',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const longRaw = 'long_tool_name_for_slug_rename_hash_recomputation_check_123456'
      const created = (
        await env.http.post(
          '/api/v1/mcp-servers',
          makeRemoteServer({ slug: 's1', cachedTools: [{ name: longRaw }] }),
        )
      ).body.server
      const p1 = created.cachedTools[0].publicName
      ctx.assertions.assertCachedTool(created.cachedTools[0], 's1')

      const patched = (
        await env.http.patch(`/api/v1/mcp-servers/${created.id}`, { version: 1, slug: 's2' })
      ).body.server
      const p2 = patched.cachedTools[0].publicName
      ctx.assertions.assertCachedTool(patched.cachedTools[0], 's2')
      assert.notEqual(p1, p2)
    },
  })

  // ── Feature 14 Boundaries: MCP OAuth Discovery (5 tests — M2 Contracts) ────────────────────────

  registry.add({
    id: 't2-f14-discovery-metadata-unavailable',
    tier: 2,
    features: [14],
    title: 'OAuth discovery fails cleanly when RFC 8414 and OIDC endpoints return 404',
    async run(ctx) {
      const { env, server } = await setupOAuthEnv(ctx, {
        oauthOpts: { discoveryMode: 'none' },
      })
      const startRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.ok(!startRes.ok && startRes.status >= 400, `Expected failure when discovery unavailable, got ${startRes.status}`)

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.status, 200)
      assert.notEqual(detail.body.server.authStatus, 'authorized')
      assert.equal(detail.body.server.credentials.hasAccessToken, false)
    },
  })

  registry.add({
    id: 't2-f14-discovery-rfc9728-resource-mismatch',
    tier: 2,
    features: [14],
    title: 'OAuth discovery rejects RFC 9728 protected resource metadata with mismatched resource',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx, {
        oauthOpts: { protectedResourceUrl: 'https://wrong-resource.example/mcp' },
      })
      const startRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.ok(!startRes.ok && startRes.status >= 400, `Expected failure on RFC 9728 mismatch, got ${startRes.status}`)
      assert.equal(oauth.authorizeCalls.length, 0)

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.status, 200)
      assert.equal(detail.body.server.credentials.hasAccessToken, false)
    },
  })

  registry.add({
    id: 't2-f14-discovery-issuer-mismatch-rejected',
    tier: 2,
    features: [14],
    title: 'OAuth discovery rejects metadata whose issuer differs from authorization server origin',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const stub = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            issuer: 'https://wrong-issuer.example',
            authorization_endpoint: 'https://wrong-issuer.example/authorize',
            token_endpoint: 'https://wrong-issuer.example/token',
            response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'],
          }),
        )
      })
      await new Promise((resolve, reject) => {
        stub.once('error', reject)
        stub.listen(0, '127.0.0.1', () => resolve())
      })
      const stubPort = stub.address().port
      const stubUrl = `http://127.0.0.1:${stubPort}`
      const closeStub = async () => {
        stub.closeAllConnections?.()
        await new Promise((resolve) => stub.close(resolve))
      }
      env.registerCleanup(closeStub)

      const mcp = await ctx.mocks.startMockStreamableMcp({
        authFault: { status: 401 },
      })
      env.registerCleanup(() => mcp.close())

      try {
        const created = await env.http.post('/api/v1/mcp-servers', {
          slug: 'bad-issuer',
          name: 'Bad Issuer',
          transport: 'streamable-http',
          url: mcp.url,
          authType: 'oauth2',
          authConfig: { authorizationServer: stubUrl },
        })
        assert.equal(created.status, 201)

        const startRes = await env.http.post(
          `/api/v1/mcp-servers/${created.body.server.id}/oauth/start`,
          {},
          { timeoutMs: 10_000 },
        )
        assert.ok(!startRes.ok && startRes.status >= 400, `Expected issuer mismatch error, got ${startRes.status}`)

        const detail = await env.http.get(`/api/v1/mcp-servers/${created.body.server.id}`)
        assert.equal(detail.body.server.credentials.hasAccessToken, false)
      } finally {
        await mcp.close()
        await closeStub()
      }
    },
  })

  registry.add({
    id: 't2-f14-discovery-ssrf-auth-server-imds-blocked',
    tier: 2,
    features: [14],
    title: 'SSRF guard blocks RFC 9728 authorization_servers pointing to 169.254.169.254 IMDS',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx)
      oauth.setMode('ssrf_auth_server')

      const startRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.ok(!startRes.ok && startRes.status >= 400, `Expected SSRF block on auth_server IMDS, got ${startRes.status}`)
      assert.equal(oauth.registerCalls.length, 0)
      assert.equal(oauth.authorizeCalls.length, 0)

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.body.server.credentials.hasAccessToken, false)
    },
  })

  registry.add({
    id: 't2-f14-discovery-ssrf-token-endpoint-imds-blocked',
    tier: 2,
    features: [14],
    title: 'SSRF guard blocks RFC 8414 token_endpoint pointing to 169.254.169.254 IMDS',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx)
      oauth.setMode('ssrf_token')

      const startRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      if (!startRes.ok) {
        assert.ok(startRes.status >= 400)
      } else {
        // If discovery deferred token_endpoint SSRF validation to callback exchange, verify exchange is blocked.
        const authRes = await fetch(startRes.body.authorizationUrl, {
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        })
        const loc = authRes.headers.get('location')
        if (loc) {
          await env.http.get(loc, { token: null, redirect: 'manual', timeoutMs: 10_000 })
        }
      }
      assert.equal(oauth.tokenCalls.length, 0)
      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.body.server.credentials.hasAccessToken, false)
      assert.notEqual(detail.body.server.authStatus, 'authorized')
    },
  })

  // ── Feature 15 Boundaries: OAuth Client Registration (5 tests — M2 Contracts) ──────────────────

  registry.add({
    id: 't2-f15-dcr-disabled-without-fallback-rejected',
    tier: 2,
    features: [15],
    title: 'DCR failure (403) without preconfigured client or CIMD fails oauth/start cleanly',
    async run(ctx) {
      const { env, server } = await setupOAuthEnv(ctx, {
        oauthOpts: { dcrEnabled: false, cimdEnabled: false },
        serverOverrides: { authConfig: { oauthMode: 'dcr' } },
      })
      const startRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.ok(!startRes.ok && startRes.status >= 400, `Expected failure when DCR disabled, got ${startRes.status}`)

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.body.server.credentials.hasAccessToken, false)
    },
  })

  registry.add({
    id: 't2-f15-dcr-reuses-client-registration',
    tier: 2,
    features: [15],
    title: 'Repeated oauth/start for same issuer and redirectUri reuses DCR registration',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx, {
        oauthOpts: { discoveryMode: 'both', dcrEnabled: true },
        serverOverrides: { authConfig: { oauthMode: 'dcr' } },
      })

      const s1 = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.equal(s1.status, 200, `First oauth/start failed: ${s1.text}`)
      const s2 = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.equal(s2.status, 200, `Second oauth/start failed: ${s2.text}`)

      trackOAuthArtifacts(env, oauth)
      assert.equal(oauth.registerCalls.length, 1, 'DCR should register once and reuse client for matching issuer + redirectUri')
    },
  })

  registry.add({
    id: 't2-f15-preconfigured-missing-client-id-rejected',
    tier: 2,
    features: [15],
    title: 'Preconfigured oauthMode without clientId rejected',
    async run(ctx) {
      const { env, server } = await setupOAuthEnv(ctx, {
        serverOverrides: { authConfig: { oauthMode: 'preconfigured' } },
      })
      const startRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.ok(!startRes.ok && startRes.status >= 400, `Expected 4xx when clientId missing, got ${startRes.status}`)

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.body.server.credentials.hasAccessToken, false)
    },
  })

  registry.add({
    id: 't2-f15-cimd-disabled-or-invalid-client-id-rejected',
    tier: 2,
    features: [15],
    title: 'CIMD oauthMode fails cleanly when client_id URL is unreachable/404 or non-URL',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx, {
        oauthOpts: { cimdEnabled: false },
      })
      // 1) Non-URL clientId in CIMD mode
      const patch1 = await env.http.patch(`/api/v1/mcp-servers/${server.id}`, {
        version: 1,
        authConfig: { oauthMode: 'cimd', clientId: 'not-a-url' },
      })
      if (patch1.ok) {
        const s1 = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
        assert.ok(!s1.ok && s1.status >= 400)
      } else {
        assert.ok(patch1.status >= 400)
      }

      // 2) Unreachable / 404 CIMD URL
      const latest = (await env.http.get(`/api/v1/mcp-servers/${server.id}`)).body.server
      const patch2 = await env.http.patch(`/api/v1/mcp-servers/${server.id}`, {
        version: latest.version,
        authConfig: { oauthMode: 'cimd', clientId: `${oauth.baseUrl}/cimd/client.json` },
      })
      assert.equal(patch2.status, 200)
      const s2 = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      if (s2.ok) {
        // Authorization server itself rejects CIMD when cimdEnabled === false
        const authRes = await fetch(s2.body.authorizationUrl, {
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        })
        assert.ok(authRes.status >= 400)
      } else {
        assert.ok(s2.status >= 400)
      }

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.body.server.credentials.hasAccessToken, false)
    },
  })

  registry.add({
    id: 't2-f15-preconfigured-wrong-client-secret-rejected',
    tier: 2,
    features: [15],
    title: 'Wrong oauthClientSecret rejected 401 invalid_client at token exchange',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const oauth = await ctx.mocks.startMockOAuthServer()
      env.registerCleanup(() => oauth.close())
      env.registerCleanup(() => trackOAuthArtifacts(env, oauth))
      const mcp = await ctx.mocks.startMockStreamableMcp({
        resourceMetadataUrl: `${oauth.baseUrl}/.well-known/oauth-protected-resource`,
      })
      env.registerCleanup(() => mcp.close())
      oauth.setOptions({ protectedResourceUrl: mcp.url })

      const pc = oauth.issuePreconfiguredClient({
        redirect_uris: [`${env.baseUrl}/api/v1/mcp-servers/oauth/callback`],
      })
      env.secrets.track(pc.client_secret)
      const wrongSecret = env.secrets.track('wrong_preconfigured_client_secret_999')

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: 'wrong-csec',
        name: 'Wrong Client Secret',
        transport: 'streamable-http',
        url: mcp.url,
        authType: 'oauth2',
        authConfig: { oauthMode: 'preconfigured', clientId: pc.client_id },
        credentials: { oauthClientSecret: { value: wrongSecret } },
      })
      assert.equal(createRes.status, 201)
      const serverId = createRes.body.server.id

      const startRes = await env.http.post(`/api/v1/mcp-servers/${serverId}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.equal(startRes.status, 200, `oauth/start failed: ${startRes.text}`)

      const authRes = await fetch(startRes.body.authorizationUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      })
      assert.equal(authRes.status, 302)
      const cbUrl = authRes.headers.get('location')
      assert.ok(cbUrl)

      const cbRes = await env.http.get(cbUrl, { token: null, redirect: 'manual', timeoutMs: 10_000 })
      // Callback may return 4xx/5xx or HTML error page, but tokens MUST NOT be stored
      assert.ok(cbRes.status >= 400 || String(cbRes.text).toLowerCase().includes('error'))

      const detail = await env.http.get(`/api/v1/mcp-servers/${serverId}`)
      assert.equal(detail.status, 200)
      assert.equal(detail.body.server.credentials.hasAccessToken, false)
      assert.notEqual(detail.body.server.authStatus, 'authorized')
      ctx.assertions.assertMaskedServerDto(detail.body.server, env.secrets)
    },
  })

  // ── Feature 16 Boundaries: OAuth Authorization Initiation (5 tests — M2 Contracts) ─────────────

  registry.add({
    id: 't2-f16-start-non-oauth2-server-rejected',
    tier: 2,
    features: [16],
    title: 'POST /oauth/start on authType none, bearer, or stdio server rejected',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const tok = env.secrets.track('non_oauth_bearer_tok_123')
      const sNone = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'no-oa-1', authType: 'none' })))
        .body.server
      const sBearer = (
        await env.http.post(
          '/api/v1/mcp-servers',
          makeRemoteServer({ slug: 'no-oa-2', authType: 'bearer', credentials: { bearerToken: { value: tok } } }),
        )
      ).body.server
      const sStdio = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: 'no-oa-3',
          name: 'Stdio',
          transport: 'stdio',
          command: 'node',
          authType: 'none',
        })
      ).body.server

      for (const s of [sNone, sBearer, sStdio]) {
        const res = await env.http.post(`/api/v1/mcp-servers/${s.id}/oauth/start`, {}, { timeoutMs: 10_000 })
        assert.ok(res.status === 400 || res.status === 409, `Expected 400 or 409 for ${s.slug}, got ${res.status}`)
      }
    },
  })

  registry.add({
    id: 't2-f16-start-missing-server-404',
    tier: 2,
    features: [16],
    title: 'POST /oauth/start on nonexistent server returns 404 E_NOT_FOUND',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const res = await env.http.post('/api/v1/mcp-servers/mcp_missing_oauth/oauth/start', {}, { timeoutMs: 10_000 })
      env.http.expectError(res, 404, 'E_NOT_FOUND')
    },
  })

  registry.add({
    id: 't2-f16-start-pkce-s256-and-high-entropy-state',
    tier: 2,
    features: [16],
    title: 'Each /oauth/start generates unique PKCE S256 challenge and >=32-byte state + resource',
    async run(ctx) {
      const { env, mcp, server, oauth } = await setupOAuthEnv(ctx)
      const r1 = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      const r2 = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.equal(r1.status, 200)
      assert.equal(r2.status, 200)
      trackOAuthArtifacts(env, oauth)

      const u1 = new URL(r1.body.authorizationUrl)
      const u2 = new URL(r2.body.authorizationUrl)
      for (const u of [u1, u2]) {
        assert.equal(u.searchParams.get('response_type'), 'code')
        assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
        assert.ok((u.searchParams.get('code_challenge') ?? '').length >= 43)
        assert.ok((u.searchParams.get('state') ?? '').length >= 32)
        assert.equal(u.searchParams.get('resource'), mcp.url)
      }
      assert.notEqual(u1.searchParams.get('state'), u2.searchParams.get('state'))
      assert.notEqual(u1.searchParams.get('code_challenge'), u2.searchParams.get('code_challenge'))
    },
  })

  registry.add({
    id: 't2-f16-start-forwards-scopes-and-offline-access',
    tier: 2,
    features: [16],
    title: '/oauth/start requests configured scopes and offline_access',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx, {
        serverOverrides: { authConfig: { scopes: ['mcp:read', 'mcp:write'] } },
      })
      const r = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.equal(r.status, 200)
      trackOAuthArtifacts(env, oauth)

      const u = new URL(r.body.authorizationUrl)
      const scopeList = (u.searchParams.get('scope') ?? '').split(/\s+/).filter(Boolean)
      assert.ok(scopeList.includes('mcp:read'), `Missing mcp:read in scope: ${u.searchParams.get('scope')}`)
      assert.ok(scopeList.includes('mcp:write'), `Missing mcp:write in scope: ${u.searchParams.get('scope')}`)
      const hasOffline = scopeList.includes('offline_access') || u.searchParams.get('access_type') === 'offline'
      assert.ok(hasOffline, 'Expected offline_access scope or access_type=offline')
    },
  })

  registry.add({
    id: 't2-f16-start-supersedes-prior-pending-state',
    tier: 2,
    features: [16],
    title: 'Starting a second OAuth flow invalidates or rejects stale first attempt state',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx)
      const f1 = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.equal(f1.status, 200)
      const f2 = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.equal(f2.status, 200)

      const auth1 = await fetch(f1.body.authorizationUrl, { redirect: 'manual', signal: AbortSignal.timeout(10_000) })
      assert.equal(auth1.status, 302)
      const cb1 = auth1.headers.get('location')
      assert.ok(cb1)

      const cbRes1 = await env.http.get(cb1, { token: null, redirect: 'manual', timeoutMs: 10_000 })
      trackOAuthArtifacts(env, oauth)
      assert.ok(!cbRes1.ok && cbRes1.status >= 400, `Expected stale flow1 callback to fail, got ${cbRes1.status}`)

      // Ensure flow2 was not hijacked and can still complete cleanly
      const auth2 = await fetch(f2.body.authorizationUrl, { redirect: 'manual', signal: AbortSignal.timeout(10_000) })
      assert.equal(auth2.status, 302)
      const cb2 = auth2.headers.get('location')
      assert.ok(cb2)
      const cbRes2 = await env.http.get(cb2, { token: null, redirect: 'manual', timeoutMs: 10_000 })
      trackOAuthArtifacts(env, oauth)
      assert.ok(cbRes2.status >= 200 && cbRes2.status < 400)

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.body.server.authStatus, 'authorized')
    },
  })

  // ── Feature 17 Boundaries: OAuth Callback, Paste & Validation (6 tests — M2 Contracts) ─────────

  registry.add({
    id: 't2-f17-callback-tampered-or-unknown-state-rejected',
    tier: 2,
    features: [17],
    title: 'Callback with unknown or tampered state rejected without storing tokens',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx)
      const startRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.equal(startRes.status, 200)
      trackOAuthArtifacts(env, oauth)

      const cbRes = await env.http.get('/api/v1/mcp-servers/oauth/callback', {
        token: null,
        query: { code: 'c1', state: 'tampered_state_xyz', iss: oauth.issuer },
        redirect: 'manual',
        timeoutMs: 10_000,
      })
      assert.ok(!cbRes.ok && cbRes.status >= 400, `Expected tampered state rejection, got ${cbRes.status}`)

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.body.server.credentials.hasAccessToken, false)
    },
  })

  registry.add({
    id: 't2-f17-callback-replay-same-state-rejected',
    tier: 2,
    features: [17],
    title: 'Replaying callback URL after single-use completion is rejected',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx)
      const { callbackUrl } = await completeOAuthFlow(env, server.id, oauth)

      const replayRes = await env.http.get(callbackUrl, { token: null, redirect: 'manual', timeoutMs: 10_000 })
      assert.ok(!replayRes.ok && replayRes.status >= 400, `Expected replay rejection, got ${replayRes.status}`)
    },
  })

  registry.add({
    id: 't2-f17-callback-rfc9207-iss-mismatch-rejected',
    tier: 2,
    features: [17],
    title: 'Callback rejects RFC 9207 iss mismatch (mix-up attack prevention)',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx)
      oauth.setFaults({ issMismatch: true })

      const startRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.equal(startRes.status, 200)
      const authRes = await fetch(startRes.body.authorizationUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      })
      assert.equal(authRes.status, 302)
      const callbackUrl = authRes.headers.get('location')
      await authRes.body?.cancel().catch(() => {})
      assert.ok(callbackUrl)

      const cbRes = await env.http.get(callbackUrl, { token: null, redirect: 'manual', timeoutMs: 10_000 })
      trackOAuthArtifacts(env, oauth)
      assert.ok(!cbRes.ok && cbRes.status >= 400, `Expected RFC 9207 iss mismatch rejection, got ${cbRes.status}`)

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.body.server.credentials.hasAccessToken, false)
      assert.notEqual(detail.body.server.authStatus, 'authorized')
    },
  })

  registry.add({
    id: 't2-f17-callback-authorize-error-access-denied',
    tier: 2,
    features: [17],
    title: 'Callback handles ?error=access_denied cleanly and updates wait/server status',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx)
      oauth.setFaults({ authorizeError: 'access_denied' })

      const startRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.equal(startRes.status, 200)
      const flowId = startRes.body.flowId

      const authRes = await fetch(startRes.body.authorizationUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      })
      assert.equal(authRes.status, 302)
      const callbackUrl = authRes.headers.get('location')
      await authRes.body?.cancel().catch(() => {})
      assert.ok(callbackUrl)

      await env.http.get(callbackUrl, { token: null, redirect: 'manual', timeoutMs: 10_000 })
      trackOAuthArtifacts(env, oauth)

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.body.server.credentials.hasAccessToken, false)
      assert.ok(
        detail.body.server.authStatus === 'error' || detail.body.server.authStatus === 'signed_out',
        `Unexpected authStatus after access_denied: ${detail.body.server.authStatus}`,
      )

      const waitRes = await env.http.get(`/api/v1/mcp-servers/${server.id}/oauth/wait`, {
        query: { flowId },
        timeoutMs: 3_000,
      })
      assert.ok(
        waitRes.status >= 400 || waitRes.body?.status === 'error' || waitRes.body?.ok === false,
        `Expected /oauth/wait to resolve with failure, got status=${waitRes.status} body=${waitRes.text}`,
      )
    },
  })

  registry.add({
    id: 't2-f17-finish-paste-malformed-or-cross-server-rejected',
    tier: 2,
    features: [17],
    title: 'POST /oauth/finish rejects malformed callback URL or state belonging to another server',
    async run(ctx) {
      const { env, oauth, mcp, server: s1 } = await setupOAuthEnv(ctx)
      const s2 = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: 'oauth-srv-2',
          name: 'OAuth Server 2',
          transport: 'streamable-http',
          url: mcp.url,
          authType: 'oauth2',
        })
      ).body.server

      const startRes = await env.http.post(`/api/v1/mcp-servers/${s1.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.equal(startRes.status, 200)
      const authRes = await fetch(startRes.body.authorizationUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      })
      const callbackUrl = authRes.headers.get('location')
      assert.ok(callbackUrl)

      const crossRes = await env.http.post(
        `/api/v1/mcp-servers/${s2.id}/oauth/finish`,
        { callbackUrl },
        { timeoutMs: 10_000 },
      )
      assert.ok(!crossRes.ok && crossRes.status >= 400, `Expected cross-server finish rejection, got ${crossRes.status}`)

      const badUrlRes = await env.http.post(
        `/api/v1/mcp-servers/${s1.id}/oauth/finish`,
        { callbackUrl: 'not-a-url' },
        { timeoutMs: 10_000 },
      )
      assert.equal(badUrlRes.status, 400)
      trackOAuthArtifacts(env, oauth)
    },
  })

  registry.add({
    id: 't2-f17-wait-unknown-flow-id-rejected',
    tier: 2,
    features: [17],
    title: 'GET /oauth/wait with unknown flowId returns 404 without hanging',
    async run(ctx) {
      const { env, server } = await setupOAuthEnv(ctx)
      const res = await env.http.get(`/api/v1/mcp-servers/${server.id}/oauth/wait`, {
        query: { flowId: 'flow_unknown_999' },
        timeoutMs: 2_000,
      })
      assert.equal(res.status, 404)
    },
  })

  // ── Feature 18 Boundaries: Single-Flight Proactive & Reactive Refresh (5 tests — M2 Contracts) ─

  registry.add({
    id: 't2-f18-proactive-refresh-single-flight-concurrency',
    tier: 2,
    features: [18],
    title: '5 concurrent /test calls inside 60s expiry window trigger exactly 1 rotating refresh',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx, {
        oauthOpts: { accessTokenTtlSeconds: 30, rotateRefreshTokens: true },
      })
      await completeOAuthFlow(env, server.id, oauth)
      oauth.setOptions({ accessTokenTtlSeconds: 3600 })

      const results = await Promise.all(
        Array.from({ length: 5 }, () => env.http.post(`/api/v1/mcp-servers/${server.id}/test`, {}, { timeoutMs: 15_000 })),
      )
      trackOAuthArtifacts(env, oauth)

      for (const r of results) {
        assert.equal(r.status, 200, `Concurrent /test failed: ${r.text}`)
      }
      const refreshes = oauth.tokenCalls.filter((c) => c.grant_type === 'refresh_token')
      assert.equal(refreshes.length, 1, `Expected single-flight 1 refresh, got ${refreshes.length}`)
    },
  })

  registry.add({
    id: 't2-f18-reactive-401-refresh-recovers',
    tier: 2,
    features: [18],
    title: 'Upstream 401 triggers reactive refresh and retries /test with new token',
    async run(ctx) {
      const { env, oauth, mcp, server } = await setupOAuthEnv(ctx, {
        oauthOpts: { accessTokenTtlSeconds: 3600 },
      })
      await completeOAuthFlow(env, server.id, oauth)
      const initialTokens = oauth.getIssuedTokens().accessTokens.map((t) => t.token)
      assert.equal(initialTokens.length, 1)
      const staleTok = initialTokens[0]

      mcp.setOptions({
        validateToken: (authHeader) => {
          if (authHeader === `Bearer ${staleTok}`) return false
          return oauth.verifyAccessToken(authHeader).valid
        },
      })

      const testRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/test`, {}, { timeoutMs: 15_000 })
      trackOAuthArtifacts(env, oauth)

      assert.equal(testRes.status, 200, `Reactive 401 refresh /test failed: ${testRes.text}`)
      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.body.server.connectionStatus, 'connected')
      assert.equal(detail.body.server.authStatus, 'authorized')
      assert.ok(oauth.tokenCalls.some((c) => c.grant_type === 'refresh_token'))
    },
  })

  registry.add({
    id: 't2-f18-invalid-grant-sets-needs-reauth',
    tier: 2,
    features: [18],
    title: 'Refresh returning invalid_grant transitions authStatus to needs_reauth',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx, {
        oauthOpts: { accessTokenTtlSeconds: 30 },
      })
      await completeOAuthFlow(env, server.id, oauth)

      oauth.setFaults({ forceInvalidGrant: true })
      const testRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/test`, {}, { timeoutMs: 15_000 })
      trackOAuthArtifacts(env, oauth)
      assert.ok(!testRes.ok || testRes.body?.ok === false)

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.body.server.authStatus, 'needs_reauth')
    },
  })

  registry.add({
    id: 't2-f18-transient-500-preserves-tokens',
    tier: 2,
    features: [18],
    title: 'Transient token endpoint outage during refresh preserves tokens and avoids needs_reauth',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx, {
        oauthOpts: { accessTokenTtlSeconds: 30 },
      })
      await completeOAuthFlow(env, server.id, oauth)

      // Simulate transient AS outage during refresh
      await oauth.close()

      const testRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/test`, {}, { timeoutMs: 15_000 })
      assert.ok(!testRes.ok || testRes.body?.ok === false)

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.notEqual(detail.body.server.authStatus, 'needs_reauth')
      assert.equal(detail.body.server.credentials.hasRefreshToken, true)
    },
  })

  registry.add({
    id: 't2-f18-signed-out-server-test-does-not-fabricate-tokens',
    tier: 2,
    features: [18],
    title: 'Testing signed_out OAuth server against 401 MCP server fails cleanly with no tokens',
    async run(ctx) {
      const { env, server } = await setupOAuthEnv(ctx)
      assert.equal(server.authStatus, 'signed_out')

      const testRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/test`, {}, { timeoutMs: 15_000 })
      assert.ok(!testRes.ok || testRes.body?.ok === false)

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.body.server.credentials.hasAccessToken, false)
      assert.equal(detail.body.server.credentials.hasRefreshToken, false)
      assert.ok(
        detail.body.server.authStatus === 'signed_out' || detail.body.server.authStatus === 'error',
        `Unexpected authStatus: ${detail.body.server.authStatus}`,
      )
    },
  })

  // ── Feature 19 Boundaries: Auth State Machine, Revocation & Re-Auth (5 tests — M2 Contracts) ───

  registry.add({
    id: 't2-f19-signout-non-oauth-rejected-and-idempotent',
    tier: 2,
    features: [19],
    title: 'Sign-out rejected on non-OAuth server and idempotent on signed_out OAuth server',
    async run(ctx) {
      const { env, server: oaServer } = await setupOAuthEnv(ctx)
      const tok = env.secrets.track('signout_bearer_secret_123')
      const bearerSrv = (
        await env.http.post(
          '/api/v1/mcp-servers',
          makeRemoteServer({ slug: 'signout-bearer', authType: 'bearer', credentials: { bearerToken: { value: tok } } }),
        )
      ).body.server

      const badRes = await env.http.post(`/api/v1/mcp-servers/${bearerSrv.id}/oauth/signout`, {}, { timeoutMs: 10_000 })
      assert.ok(badRes.status === 400 || badRes.status === 409, `Expected 400/409, got ${badRes.status}`)

      const so1 = await env.http.post(`/api/v1/mcp-servers/${oaServer.id}/oauth/signout`, {}, { timeoutMs: 10_000 })
      const so2 = await env.http.post(`/api/v1/mcp-servers/${oaServer.id}/oauth/signout`, {}, { timeoutMs: 10_000 })
      assert.equal(so1.status, 200)
      assert.equal(so2.status, 200)

      const detail = await env.http.get(`/api/v1/mcp-servers/${oaServer.id}`)
      assert.equal(detail.body.server.authStatus, 'signed_out')
    },
  })

  registry.add({
    id: 't2-f19-signout-revokes-rfc7009-and-clears-vault',
    tier: 2,
    features: [19],
    title: 'Sign-out calls RFC 7009 /revoke and wipes Vault access & refresh tokens',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx)
      await completeOAuthFlow(env, server.id, oauth)

      const soRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/signout`, {}, { timeoutMs: 10_000 })
      assert.equal(soRes.status, 200)
      assert.ok(oauth.revokeCalls.length >= 1, 'Expected RFC 7009 /revoke call on sign-out')

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.body.server.authStatus, 'signed_out')
      assert.equal(detail.body.server.credentials.hasAccessToken, false)
      assert.equal(detail.body.server.credentials.hasRefreshToken, false)
    },
  })

  registry.add({
    id: 't2-f19-signout-succeeds-when-revoke-unreachable',
    tier: 2,
    features: [19],
    title: 'Sign-out still clears Vault and transitions to signed_out if /revoke fails',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx)
      await completeOAuthFlow(env, server.id, oauth)
      await oauth.close()

      const soRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/signout`, {}, { timeoutMs: 10_000 })
      assert.equal(soRes.status, 200)

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.body.server.authStatus, 'signed_out')
      assert.equal(detail.body.server.credentials.hasAccessToken, false)
      assert.equal(detail.body.server.credentials.hasRefreshToken, false)
    },
  })

  registry.add({
    id: 't2-f19-reauth-from-needs-reauth-restores-authorized',
    tier: 2,
    features: [19],
    title: 'Re-authorization from needs_reauth restores authorized status and working /test',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx, {
        oauthOpts: { accessTokenTtlSeconds: 30 },
      })
      await completeOAuthFlow(env, server.id, oauth)

      oauth.setFaults({ forceInvalidGrant: true })
      await env.http.post(`/api/v1/mcp-servers/${server.id}/test`, {}, { timeoutMs: 15_000 })
      trackOAuthArtifacts(env, oauth)
      assert.equal((await env.http.get(`/api/v1/mcp-servers/${server.id}`)).body.server.authStatus, 'needs_reauth')

      oauth.setFaults({ forceInvalidGrant: false })
      const startRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.equal(startRes.status, 200)
      assert.equal((await env.http.get(`/api/v1/mcp-servers/${server.id}`)).body.server.authStatus, 'authorizing')

      const authRes = await fetch(startRes.body.authorizationUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      })
      const cbUrl = authRes.headers.get('location')
      assert.ok(cbUrl)
      await env.http.get(cbUrl, { token: null, redirect: 'manual', timeoutMs: 10_000 })
      trackOAuthArtifacts(env, oauth)

      const testRes = await env.http.post(`/api/v1/mcp-servers/${server.id}/test`, {}, { timeoutMs: 15_000 })
      trackOAuthArtifacts(env, oauth)
      assert.equal(testRes.status, 200)

      const detail = await env.http.get(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(detail.body.server.authStatus, 'authorized')
      assert.equal(detail.body.server.connectionStatus, 'connected')
    },
  })

  registry.add({
    id: 't2-f19-delete-oauth-server-revokes-and-wipes-attempts',
    tier: 2,
    features: [19],
    title: 'Deleting authorized OAuth server revokes tokens (best-effort) and wipes pending attempts',
    async run(ctx) {
      const { env, oauth, server } = await setupOAuthEnv(ctx)
      await completeOAuthFlow(env, server.id, oauth)

      const f2 = await env.http.post(`/api/v1/mcp-servers/${server.id}/oauth/start`, {}, { timeoutMs: 10_000 })
      assert.equal(f2.status, 200)
      trackOAuthArtifacts(env, oauth)

      const delRes = await env.http.del(`/api/v1/mcp-servers/${server.id}`)
      assert.equal(delRes.status, 200)
      assert.ok(oauth.revokeCalls.length >= 1, 'Expected best-effort RFC 7009 revocation on delete')

      env.http.expectError(await env.http.get(`/api/v1/mcp-servers/${server.id}`), 404, 'E_NOT_FOUND')
      const waitRes = await env.http.get(`/api/v1/mcp-servers/${server.id}/oauth/wait`, {
        query: { flowId: f2.body.flowId },
        timeoutMs: 2_000,
      })
      assert.equal(waitRes.status, 404)
    },
  })
}
