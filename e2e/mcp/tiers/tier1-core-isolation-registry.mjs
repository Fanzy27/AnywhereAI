import assert from 'node:assert/strict'

function makeRemoteServer(overrides = {}) {
  return {
    slug: 'mock-srv',
    name: 'Mock Server',
    transport: 'streamable-http',
    url: 'https://mcp.example.com/mcp',
    authType: 'none',
    ...overrides,
  }
}

export function registerTests(registry) {
  // ── Feature 1: Super Agent vs Built-in Worker Classification (6 tests) ─────────────────────────

  registry.add({
    id: 't1-f1-chief-eligible',
    tier: 1,
    features: [1],
    title: 'Chief super agent is eligible for MCP server binding',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const agentsRes = await env.http.get('/api/v1/agents')
      assert.equal(agentsRes.status, 200)
      const chiefInAgents = agentsRes.body.agents.find((a) => a.id === 'chief')
      assert.ok(chiefInAgents, 'chief should appear in /api/v1/agents')
      assert.equal(chiefInAgents.kind, 'super')

      const botsRes = await env.http.get('/api/v1/bots')
      assert.equal(botsRes.status, 200)
      assert.ok(botsRes.body.bots.some((b) => b.agent.id === 'chief'), 'chief should appear in /api/v1/bots')

      const srvRes = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'chief-srv' }))
      assert.equal(srvRes.status, 201)
      const serverId = srvRes.body.server.id

      const bindRes = await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, { enabled: true })
      assert.equal(bindRes.status, 200)
      assert.equal(bindRes.body.binding.agentId, 'chief')
      assert.equal(bindRes.body.binding.serverId, serverId)
      assert.equal(bindRes.body.binding.enabled, true)
    },
  })

  registry.add({
    id: 't1-f1-user-bot-eligible',
    tier: 1,
    features: [1],
    title: 'User-created server-bot is eligible for MCP binding',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const botRes = await env.http.post('/api/v1/bots', { name: 'Research Bot' })
      assert.equal(botRes.status, 201)
      const bot = botRes.body.agent
      assert.equal(bot.kind, 'server-bot')

      const agentsRes = await env.http.get('/api/v1/agents')
      assert.equal(agentsRes.status, 200)
      assert.ok(agentsRes.body.agents.some((a) => a.id === bot.id && a.kind === 'server-bot'))

      const srvRes = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'bot-srv' }))
      assert.equal(srvRes.status, 201)
      const serverId = srvRes.body.server.id

      const bindRes = await env.http.put(`/api/v1/bots/${bot.id}/mcp-servers/${serverId}`, { enabled: true })
      assert.equal(bindRes.status, 200)
      assert.equal(bindRes.body.binding.agentId, bot.id)
      assert.equal(bindRes.body.binding.serverId, serverId)
    },
  })

  registry.add({
    id: 't1-f1-multiple-user-bots-eligible',
    tier: 1,
    features: [1],
    title: 'Multiple user-created server-bots hold independent MCP bindings',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const alphaRes = await env.http.post('/api/v1/bots', { name: 'Alpha Bot' })
      const betaRes = await env.http.post('/api/v1/bots', { name: 'Beta Bot' })
      assert.equal(alphaRes.status, 201)
      assert.equal(betaRes.status, 201)
      const alphaId = alphaRes.body.agent.id
      const betaId = betaRes.body.agent.id

      const s1Res = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'alpha-mcp', name: 'Alpha' }))
      const s2Res = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'beta-mcp', name: 'Beta' }))
      assert.equal(s1Res.status, 201)
      assert.equal(s2Res.status, 201)
      const s1Id = s1Res.body.server.id
      const s2Id = s2Res.body.server.id

      assert.equal((await env.http.put(`/api/v1/bots/${alphaId}/mcp-servers/${s1Id}`, { enabled: true })).status, 200)
      assert.equal((await env.http.put(`/api/v1/bots/${betaId}/mcp-servers/${s2Id}`, { enabled: true })).status, 200)

      const alphaList = await env.http.get(`/api/v1/bots/${alphaId}/mcp-servers`)
      const betaList = await env.http.get(`/api/v1/bots/${betaId}/mcp-servers`)
      assert.equal(alphaList.status, 200)
      assert.equal(betaList.status, 200)
      assert.deepEqual(alphaList.body.bindings.map((b) => b.serverId), [s1Id])
      assert.deepEqual(betaList.body.bindings.map((b) => b.serverId), [s2Id])
    },
  })

  registry.add({
    id: 't1-f1-device-declared-server-bot-eligible',
    tier: 1,
    features: [1],
    title: 'Device-declared custom server-bot via node.hello is eligible',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      await env.device.addBotAgent({ id: 'bot_dev_1', kind: 'server-bot', name: 'DevHelper' })

      const srvRes = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'devbot-srv' }))
      assert.equal(srvRes.status, 201)

      const bindRes = await env.http.put(`/api/v1/mcp-servers/${srvRes.body.server.id}/bindings/bot_dev_1`, {
        enabled: true,
      })
      assert.equal(bindRes.status, 200)
      assert.equal(bindRes.body.binding.agentId, 'bot_dev_1')
    },
  })

  registry.add({
    id: 't1-f1-builtins-classified-ineligible',
    tier: 1,
    features: [1],
    title: 'Built-in ag_monitor and ag_reporter exist as server-bot yet fail eligibility',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const agentsRes = await env.http.get('/api/v1/agents')
      assert.equal(agentsRes.status, 200)
      const mon = agentsRes.body.agents.find((a) => a.id === 'ag_monitor')
      const rep = agentsRes.body.agents.find((a) => a.id === 'ag_reporter')
      assert.ok(mon && mon.kind === 'server-bot' && mon.name === '监控员')
      assert.ok(rep && rep.kind === 'server-bot' && rep.name === '报告员')

      env.http.expectError(await env.http.get('/api/v1/bots/ag_monitor/mcp-servers'), 403, 'E_FORBIDDEN')
      env.http.expectError(await env.http.get('/api/v1/bots/ag_reporter/mcp-servers'), 403, 'E_FORBIDDEN')
    },
  })

  registry.add({
    id: 't1-f1-non-bot-agent-kinds-excluded',
    tier: 1,
    features: [1],
    title: 'Non-bot agent kinds (cli, external) are classified ineligible',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      await env.device.addBotAgent({ id: 'cli_claude', kind: 'cli', name: 'Claude' })
      await env.device.addBotAgent({ id: 'ext_1', kind: 'external', name: 'Ext' })

      const srvRes = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'kind-check' }))
      assert.equal(srvRes.status, 201)
      const serverId = srvRes.body.server.id

      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/cli_claude`, { enabled: true }),
        403,
        'E_FORBIDDEN',
      )
      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/ext_1`, { enabled: true }),
        403,
        'E_FORBIDDEN',
      )
      const chiefRes = await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/chief`, { enabled: true })
      assert.equal(chiefRes.status, 200)
    },
  })

  // ── Feature 2: Binding API Enforcement (6 tests) ───────────────────────────────────────────────

  registry.add({
    id: 't1-f2-reject-put-ag-monitor',
    tier: 1,
    features: [2],
    title: 'PUT binding for ag_monitor rejected with 403 E_FORBIDDEN',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const srvRes = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'mon-reject' }))
      assert.equal(srvRes.status, 201)
      const serverId = srvRes.body.server.id

      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/ag_monitor`, { enabled: true }),
        403,
        'E_FORBIDDEN',
      )
      const listRes = await env.http.get(`/api/v1/mcp-servers/${serverId}/bindings`)
      assert.equal(listRes.status, 200)
      assert.deepEqual(listRes.body.bindings, [])
    },
  })

  registry.add({
    id: 't1-f2-reject-put-ag-reporter',
    tier: 1,
    features: [2],
    title: 'PUT binding for ag_reporter rejected with 403 E_FORBIDDEN',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const srvRes = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'rep-reject' }))
      assert.equal(srvRes.status, 201)
      const serverId = srvRes.body.server.id

      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/ag_reporter`, { enabled: true }),
        403,
        'E_FORBIDDEN',
      )
      const listRes = await env.http.get(`/api/v1/mcp-servers/${serverId}/bindings`)
      assert.equal(listRes.status, 200)
      assert.deepEqual(listRes.body.bindings, [])
    },
  })

  registry.add({
    id: 't1-f2-reject-put-chinese-builtin-names',
    tier: 1,
    features: [2],
    title: 'PUT binding targeting 监控员 or 报告员 by name rejected 403',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const srvRes = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'zh-builtin' }))
      assert.equal(srvRes.status, 201)
      const serverId = srvRes.body.server.id

      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/${encodeURIComponent('监控员')}`, {
          enabled: true,
        }),
        403,
        'E_FORBIDDEN',
      )
      env.http.expectError(
        await env.http.put(`/api/v1/mcp-servers/${serverId}/bindings/${encodeURIComponent('报告员')}`, {
          enabled: true,
        }),
        403,
        'E_FORBIDDEN',
      )
    },
  })

  registry.add({
    id: 't1-f2-reject-bot-centric-routes-for-builtins',
    tier: 1,
    features: [2],
    title: 'Bot-centric MCP routes reject ag_monitor and ag_reporter',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const srvRes = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'bot-route-reject' }))
      assert.equal(srvRes.status, 201)
      const serverId = srvRes.body.server.id

      for (const id of ['ag_monitor', 'ag_reporter']) {
        env.http.expectError(await env.http.get(`/api/v1/bots/${id}/mcp-servers`), 403, 'E_FORBIDDEN')
        env.http.expectError(await env.http.get(`/api/v1/bots/${id}/mcp-servers/${serverId}`), 403, 'E_FORBIDDEN')
        env.http.expectError(
          await env.http.put(`/api/v1/bots/${id}/mcp-servers/${serverId}`, { enabled: true }),
          403,
          'E_FORBIDDEN',
        )
        env.http.expectError(await env.http.del(`/api/v1/bots/${id}/mcp-servers/${serverId}`), 403, 'E_FORBIDDEN')
      }
    },
  })

  registry.add({
    id: 't1-f2-reject-get-delete-server-binding-for-builtins',
    tier: 1,
    features: [2],
    title: 'Server-centric GET/DELETE binding routes reject built-in workers without SSE emit',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const srvRes = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'sse-no-emit' }))
      assert.equal(srvRes.status, 201)
      const serverId = srvRes.body.server.id

      const sse = await ctx.client.openSseStream(env.baseUrl, '/api/v1/client/events', env.adminToken)
      try {
        assert.equal(sse.status, 200)
        for (const id of ['ag_monitor', 'ag_reporter']) {
          env.http.expectError(await env.http.get(`/api/v1/mcp-servers/${serverId}/bindings/${id}`), 403, 'E_FORBIDDEN')
          env.http.expectError(await env.http.del(`/api/v1/mcp-servers/${serverId}/bindings/${id}`), 403, 'E_FORBIDDEN')
        }
        // Trigger a subsequent valid mutation to flush the SSE stream and confirm no binding_changed occurred before it.
        const patchRes = await env.http.patch(`/api/v1/mcp-servers/${serverId}`, { version: 1, name: 'Flushed' })
        assert.equal(patchRes.status, 200)
        await sse.waitForEvent((e) => e.event === 'mcp_changed' && e.data?.action === 'updated')
        const bindingEvents = sse.events.filter(
          (e) => e.event === 'mcp_changed' && e.data?.action === 'binding_changed',
        )
        assert.equal(bindingEvents.length, 0)
      } finally {
        sse.close()
      }
    },
  })

  registry.add({
    id: 't1-f2-reject-bot-create-with-builtin-names',
    tier: 1,
    features: [2],
    title: 'POST /api/v1/bots rejects reserved built-in names 监控员 and 报告员',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      env.http.expectError(await env.http.post('/api/v1/bots', { name: '监控员' }), 409, 'E_CONFLICT')
      env.http.expectError(await env.http.post('/api/v1/bots', { name: '报告员' }), 409, 'E_CONFLICT')
      assert.equal(env.device.calls.botCreate.length, 0)
    },
  })

  // ── Feature 3: MCP Server Registry CRUD & Optimistic Concurrency (6 tests) ─────────────────────

  registry.add({
    id: 't1-f3-create-and-get-server',
    tier: 1,
    features: [3],
    title: 'Create streamable-http server and fetch details with masked DTO',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: 'docs-mcp',
        name: 'Docs',
        transport: 'streamable-http',
        url: 'https://docs.example.com/mcp',
      })
      assert.equal(createRes.status, 201)
      const created = createRes.body.server
      assert.equal(created.slug, 'docs-mcp')
      assert.equal(created.name, 'Docs')
      assert.equal(created.version, 1)
      assert.equal(created.connectionStatus, 'unknown')
      assert.equal(created.authStatus, 'authorized')
      ctx.assertions.assertMaskedServerDto(created, env.secrets)

      const getRes = await env.http.get(`/api/v1/mcp-servers/${created.id}`)
      assert.equal(getRes.status, 200)
      assert.equal(getRes.body.server.id, created.id)
      assert.deepEqual(getRes.body.bindings, [])
      ctx.assertions.assertMaskedServerDto(getRes.body.server, env.secrets)
    },
  })

  registry.add({
    id: 't1-f3-list-servers-summary-counts',
    tier: 1,
    features: [3],
    title: 'List servers returns McpServerSummary with toolCount and bindingCount',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const s1Res = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-enabled',
        name: 'Enabled Server',
        enabled: true,
        transport: 'streamable-http',
        url: 'https://enabled.example.com/mcp',
        cachedTools: [{ name: 'echo' }, { name: 'search' }],
      })
      assert.equal(s1Res.status, 201)
      const s1Id = s1Res.body.server.id

      const s2Res = await env.http.post('/api/v1/mcp-servers', {
        slug: 'srv-disabled',
        name: 'Disabled Server',
        enabled: false,
        transport: 'sse',
        url: 'https://disabled.example.com/sse',
      })
      assert.equal(s2Res.status, 201)
      const s2Id = s2Res.body.server.id

      assert.equal((await env.http.put(`/api/v1/mcp-servers/${s1Id}/bindings/chief`, { enabled: true })).status, 200)

      const listRes = await env.http.get('/api/v1/mcp-servers')
      assert.equal(listRes.status, 200)
      const s1Sum = listRes.body.servers.find((s) => s.id === s1Id)
      const s2Sum = listRes.body.servers.find((s) => s.id === s2Id)
      assert.ok(s1Sum && s2Sum)
      ctx.assertions.assertMaskedServerDto(s1Sum, env.secrets)
      ctx.assertions.assertMaskedServerDto(s2Sum, env.secrets)
      assert.equal(s1Sum.toolCount, 2)
      assert.equal(s1Sum.bindingCount, 1)
      assert.equal(s1Sum.connectionStatus, 'unknown')
      assert.equal(s2Sum.toolCount, 0)
      assert.equal(s2Sum.bindingCount, 0)
      assert.equal(s2Sum.connectionStatus, 'disabled')
    },
  })

  registry.add({
    id: 't1-f3-patch-updates-fields-and-version',
    tier: 1,
    features: [3],
    title: 'PATCH updates server config, toggles disabled/unknown, increments version',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const createRes = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'patch-srv' }))
      assert.equal(createRes.status, 201)
      const id = createRes.body.server.id
      assert.equal(createRes.body.server.version, 1)

      const p1 = await env.http.patch(`/api/v1/mcp-servers/${id}`, {
        version: 1,
        name: 'Updated',
        enabled: false,
        toolCallTimeoutMs: 12000,
      })
      assert.equal(p1.status, 200)
      assert.equal(p1.body.server.version, 2)
      assert.equal(p1.body.server.name, 'Updated')
      assert.equal(p1.body.server.enabled, false)
      assert.equal(p1.body.server.connectionStatus, 'disabled')
      assert.equal(p1.body.server.toolCallTimeoutMs, 12000)

      const p2 = await env.http.patch(`/api/v1/mcp-servers/${id}`, {
        version: 2,
        enabled: true,
      })
      assert.equal(p2.status, 200)
      assert.equal(p2.body.server.version, 3)
      assert.equal(p2.body.server.enabled, true)
      assert.equal(p2.body.server.connectionStatus, 'unknown')
    },
  })

  registry.add({
    id: 't1-f3-optimistic-concurrency-conflict',
    tier: 1,
    features: [3],
    title: 'PATCH with stale version fails with 409 E_CONFLICT (mcp_server_stale)',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const createRes = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'occ-srv' }))
      assert.equal(createRes.status, 201)
      const id = createRes.body.server.id

      const p1 = await env.http.patch(`/api/v1/mcp-servers/${id}`, { version: 1, name: 'V2 Name' })
      assert.equal(p1.status, 200)
      assert.equal(p1.body.server.version, 2)

      const stale = await env.http.patch(`/api/v1/mcp-servers/${id}`, { version: 1, name: 'Stale Overwrite' })
      env.http.expectError(stale, 409, 'E_CONFLICT')
      assert.equal(stale.body?.error?.details?.reason ?? stale.body?.details?.reason, 'mcp_server_stale')

      const getRes = await env.http.get(`/api/v1/mcp-servers/${id}`)
      assert.equal(getRes.status, 200)
      assert.equal(getRes.body.server.version, 2)
      assert.equal(getRes.body.server.name, 'V2 Name')
    },
  })

  registry.add({
    id: 't1-f3-delete-server-cascades-bindings',
    tier: 1,
    features: [3],
    title: 'DELETE removes server, cascades bindings, returns 404 thereafter',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const createRes = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'del-srv' }))
      assert.equal(createRes.status, 201)
      const id = createRes.body.server.id

      assert.equal((await env.http.put(`/api/v1/mcp-servers/${id}/bindings/chief`, { enabled: true })).status, 200)

      const delRes = await env.http.del(`/api/v1/mcp-servers/${id}`)
      assert.equal(delRes.status, 200)
      assert.deepEqual(delRes.body, { ok: true, deleted: true })

      env.http.expectError(await env.http.get(`/api/v1/mcp-servers/${id}`), 404, 'E_NOT_FOUND')

      const chiefBindings = await env.http.get('/api/v1/bots/chief/mcp-servers')
      assert.equal(chiefBindings.status, 200)
      assert.deepEqual(chiefBindings.body.bindings, [])
    },
  })

  registry.add({
    id: 't1-f3-sse-broadcasts-mcp-changed',
    tier: 1,
    features: [3],
    title: 'Client SSE stream receives mcp_changed events on CRUD and binding mutations',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const secret = env.secrets.track('bearer_sse_secret_token_987')
      const sse = await ctx.client.openSseStream(env.baseUrl, '/api/v1/client/events', env.adminToken)
      try {
        assert.equal(sse.status, 200)

        const createRes = await env.http.post('/api/v1/mcp-servers', {
          slug: 'sse-watch',
          name: 'SSE Watch',
          transport: 'streamable-http',
          url: 'https://sse-watch.example.com/mcp',
          authType: 'bearer',
          credentials: { bearerToken: { value: secret } },
        })
        assert.equal(createRes.status, 201)
        const id = createRes.body.server.id
        const evtCreated = await sse.waitForEvent(
          (e) => e.event === 'mcp_changed' && e.data?.serverId === id && e.data?.action === 'created',
        )
        assert.equal(evtCreated.data.type, 'mcp_changed')

        assert.equal((await env.http.patch(`/api/v1/mcp-servers/${id}`, { version: 1, name: 'SSE Watch 2' })).status, 200)
        await sse.waitForEvent(
          (e) => e.event === 'mcp_changed' && e.data?.serverId === id && e.data?.action === 'updated',
        )

        assert.equal((await env.http.put(`/api/v1/mcp-servers/${id}/bindings/chief`, { enabled: true })).status, 200)
        await sse.waitForEvent(
          (e) =>
            e.event === 'mcp_changed' &&
            e.data?.serverId === id &&
            e.data?.agentId === 'chief' &&
            e.data?.action === 'binding_changed',
        )

        assert.equal((await env.http.del(`/api/v1/mcp-servers/${id}`)).status, 200)
        await sse.waitForEvent(
          (e) => e.event === 'mcp_changed' && e.data?.serverId === id && e.data?.action === 'deleted',
        )

        env.secrets.assertNoSecretLeaks(
          sse.events.map((e) => e.raw),
          'SSE mcp_changed events',
        )
      } finally {
        sse.close()
      }
    },
  })

  // ── Feature 4: Multi-Format Config Paste / Import Parser (6 tests) ─────────────────────────────

  registry.add({
    id: 't1-f4-parse-bare-urls',
    tier: 1,
    features: [4],
    title: 'Parse bare HTTP and /sse URLs into streamable-http and sse candidates',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const r1 = await env.http.post('/api/v1/mcp-servers/parse', {
        input: 'https://mcp.example.com/mcp',
      })
      assert.equal(r1.status, 200)
      assert.equal(r1.body.servers.length, 1)
      assert.equal(r1.body.servers[0].transport, 'streamable-http')
      assert.equal(r1.body.servers[0].url, 'https://mcp.example.com/mcp')
      assert.match(r1.body.servers[0].slug, /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/)

      const r2 = await env.http.post('/api/v1/mcp-servers/parse', {
        input: 'https://legacy.example.com/v1/sse',
      })
      assert.equal(r2.status, 200)
      assert.equal(r2.body.servers.length, 1)
      assert.equal(r2.body.servers[0].transport, 'sse')
      assert.equal(r2.body.servers[0].url, 'https://legacy.example.com/v1/sse')
    },
  })

  registry.add({
    id: 't1-f4-parse-shell-command-with-env',
    tier: 1,
    features: [4],
    title: 'Parse shell command with leading KEY=VAL env and quoted args',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const tok = env.secrets.track('tok_shell_987654')
      const res = await env.http.post('/api/v1/mcp-servers/parse', {
        input: `API_TOKEN=${tok} npx -y @org/mcp-server --dir "/tmp/my dir"`,
      })
      assert.equal(res.status, 200)
      assert.equal(res.body.servers.length, 1)
      const s = res.body.servers[0]
      assert.equal(s.transport, 'stdio')
      assert.equal(s.command, 'npx')
      assert.deepEqual(s.args, ['-y', '@org/mcp-server', '--dir', '/tmp/my dir'])
      assert.deepEqual(s.env, [{ key: 'API_TOKEN', value: tok }])
      assert.equal(s.authType, 'none')
    },
  })

  registry.add({
    id: 't1-f4-parse-mcpservers-jsonc',
    tier: 1,
    features: [4],
    title: 'Parse mcpServers JSONC with comments, trailing commas, and Bearer header',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const tok = env.secrets.track('b_jsonc_token_12345')
      const jsonc = `{
        // Remote and local servers
        "mcpServers": {
          "remote-docs": {
            "url": "https://docs.example.com/mcp",
            "headers": {
              "Authorization": "Bearer ${tok}",
            },
          },
          /* Local stdio */
          "local-fs": {
            "command": "node",
            "args": ["fs-mcp.js", "--ro"],
          },
        },
      }`
      const res = await env.http.post('/api/v1/mcp-servers/parse', { input: jsonc })
      assert.equal(res.status, 200)
      assert.equal(res.body.servers.length, 2)
      const remote = res.body.servers.find((s) => s.name === 'remote-docs')
      const local = res.body.servers.find((s) => s.name === 'local-fs')
      assert.ok(remote && local)
      assert.equal(remote.transport, 'streamable-http')
      assert.equal(remote.authType, 'bearer')
      assert.equal(remote.bearerToken, tok)
      assert.equal(local.transport, 'stdio')
      assert.equal(local.authType, 'none')
      assert.equal(local.command, 'node')
      assert.deepEqual(local.args, ['fs-mcp.js', '--ro'])
    },
  })

  registry.add({
    id: 't1-f4-parse-claude-mcp-add',
    tier: 1,
    features: [4],
    title: 'Parse claude mcp add (remote SSE + headers, stdio + env + --) and add-json',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const k1 = env.secrets.track('k_claude_12345')
      const t1 = env.secrets.track('t_claude_67890')

      const r1 = await env.http.post('/api/v1/mcp-servers/parse', {
        input: `claude mcp add -t sse -H "X-API-Key: ${k1}" srv1 https://api.example.com/events`,
      })
      assert.equal(r1.status, 200)
      assert.equal(r1.body.servers[0].transport, 'sse')
      assert.equal(r1.body.servers[0].authType, 'headers')
      assert.deepEqual(r1.body.servers[0].headers, [{ key: 'X-API-Key', value: k1 }])

      const r2 = await env.http.post('/api/v1/mcp-servers/parse', {
        input: `claude mcp add -e TOKEN=${t1} srv2 -- node srv.js --flag`,
      })
      assert.equal(r2.status, 200)
      assert.equal(r2.body.servers[0].transport, 'stdio')
      assert.equal(r2.body.servers[0].command, 'node')
      assert.deepEqual(r2.body.servers[0].args, ['srv.js', '--flag'])
      assert.deepEqual(r2.body.servers[0].env, [{ key: 'TOKEN', value: t1 }])

      const r3 = await env.http.post('/api/v1/mcp-servers/parse', {
        input: 'claude mcp add-json srv3 \'{"command":"uvx","args":["mcp-git"]}\'',
      })
      assert.equal(r3.status, 200)
      assert.equal(r3.body.servers[0].name, 'srv3')
      assert.equal(r3.body.servers[0].transport, 'stdio')
      assert.equal(r3.body.servers[0].command, 'uvx')
      assert.deepEqual(r3.body.servers[0].args, ['mcp-git'])
    },
  })

  registry.add({
    id: 't1-f4-parse-codex-mcp-add',
    tier: 1,
    features: [4],
    title: 'Parse codex mcp add for remote --url and stdio --env -- command',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const val = env.secrets.track('val_codex_secret_123')

      const r1 = await env.http.post('/api/v1/mcp-servers/parse', {
        input: 'codex mcp add r1 --url https://codex.example.com/mcp',
      })
      assert.equal(r1.status, 200)
      assert.equal(r1.body.servers[0].name, 'r1')
      assert.equal(r1.body.servers[0].transport, 'streamable-http')
      assert.equal(r1.body.servers[0].url, 'https://codex.example.com/mcp')

      const r2 = await env.http.post('/api/v1/mcp-servers/parse', {
        input: `codex mcp add l1 --env KEY=${val} -- python3 -m srv`,
      })
      assert.equal(r2.status, 200)
      assert.equal(r2.body.servers[0].name, 'l1')
      assert.equal(r2.body.servers[0].transport, 'stdio')
      assert.equal(r2.body.servers[0].command, 'python3')
      assert.deepEqual(r2.body.servers[0].args, ['-m', 'srv'])
      assert.deepEqual(r2.body.servers[0].env, [{ key: 'KEY', value: val }])
    },
  })

  registry.add({
    id: 't1-f4-parse-then-create-roundtrip',
    tier: 1,
    features: [4],
    title: 'Parse pasted mcpServers JSON and create server via POST /api/v1/mcp-servers',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const secret = env.secrets.track('paste_roundtrip_key_555')
      const parseRes = await env.http.post('/api/v1/mcp-servers/parse', {
        input: JSON.stringify({
          mcpServers: {
            'Search Engine': {
              url: 'https://search.example.com/mcp',
              headers: { 'X-Key': secret },
            },
          },
        }),
      })
      assert.equal(parseRes.status, 200)
      assert.equal(parseRes.body.servers.length, 1)
      const c = parseRes.body.servers[0]

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: c.slug,
        name: c.name,
        transport: c.transport,
        url: c.url,
        args: c.args,
        authType: c.authType,
        authConfig: c.authConfig,
        credentials: { headers: c.headers },
      })
      assert.equal(createRes.status, 201)
      ctx.assertions.assertMaskedServerDto(createRes.body.server, env.secrets)
      assert.deepEqual(createRes.body.server.credentials.headers, [{ key: 'X-Key', configured: true }])
    },
  })

  // ── Feature 5: Static Auth Modes (5 tests) ─────────────────────────────────────────────────────

  registry.add({
    id: 't1-f5-auth-none',
    tier: 1,
    features: [5],
    title: 'Create server with authType none sets authStatus authorized',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const res = await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'auth-none', authType: 'none' }))
      assert.equal(res.status, 201)
      const s = res.body.server
      assert.equal(s.authStatus, 'authorized')
      ctx.assertions.assertMaskedCredentialsView(s.credentials, {
        hasApiKey: false,
        hasBearerToken: false,
        headers: [],
        env: [],
        hasClientSecret: false,
        hasAccessToken: false,
        hasRefreshToken: false,
      })
    },
  })

  registry.add({
    id: 't1-f5-auth-api-key-header-prefix',
    tier: 1,
    features: [5],
    title: 'Create sse server with api_key, custom apiKeyHeader and apiKeyPrefix',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const secret = env.secrets.track('ak_custom_secret_777')
      const res = await env.http.post('/api/v1/mcp-servers', {
        slug: 'auth-apikey',
        name: 'API Key SSE',
        transport: 'sse',
        url: 'https://sse.example.com/sse',
        authType: 'api_key',
        authConfig: { apiKeyHeader: 'X-Custom-Auth', apiKeyPrefix: 'Key ' },
        credentials: { apiKey: { value: secret } },
      })
      assert.equal(res.status, 201)
      const s = res.body.server
      assert.equal(s.authStatus, 'authorized')
      assert.equal(s.authConfig.apiKeyHeader, 'X-Custom-Auth')
      assert.equal(s.authConfig.apiKeyPrefix, 'Key ')
      ctx.assertions.assertMaskedServerDto(s, env.secrets)
      assert.equal(s.credentials.hasApiKey, true)
    },
  })

  registry.add({
    id: 't1-f5-auth-bearer',
    tier: 1,
    features: [5],
    title: 'Create streamable-http server with bearer token auth',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const tok = env.secrets.track('bearer_tok_secret_888')
      const res = await env.http.post('/api/v1/mcp-servers', {
        slug: 'auth-bearer',
        name: 'Bearer HTTP',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        authType: 'bearer',
        credentials: { bearerToken: { value: tok } },
      })
      assert.equal(res.status, 201)
      const s = res.body.server
      assert.equal(s.authStatus, 'authorized')
      ctx.assertions.assertMaskedServerDto(s, env.secrets)
      assert.equal(s.credentials.hasBearerToken, true)
    },
  })

  registry.add({
    id: 't1-f5-auth-custom-headers',
    tier: 1,
    features: [5],
    title: 'Create streamable-http server with multiple custom headers',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const h1 = env.secrets.track('tenant_secret_val_111')
      const h2 = env.secrets.track('env_secret_val_222')
      const res = await env.http.post('/api/v1/mcp-servers', {
        slug: 'auth-headers',
        name: 'Headers HTTP',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        authType: 'headers',
        credentials: {
          headers: [
            { key: 'X-Tenant', value: h1 },
            { key: 'X-Env', value: h2 },
          ],
        },
      })
      assert.equal(res.status, 201)
      const s = res.body.server
      assert.equal(s.authStatus, 'authorized')
      ctx.assertions.assertMaskedServerDto(s, env.secrets)
      assert.deepEqual(s.credentials.headers, [
        { key: 'X-Env', configured: true },
        { key: 'X-Tenant', configured: true },
      ])
    },
  })

  registry.add({
    id: 't1-f5-auth-stdio-env',
    tier: 1,
    features: [5],
    title: 'Create stdio server with encrypted env secrets',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const envSec = env.secrets.track('ghp_stdio_secret_333')
      const res = await env.http.post('/api/v1/mcp-servers', {
        slug: 'auth-stdio-env',
        name: 'Stdio Env',
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
        authType: 'none',
        credentials: {
          env: [
            { key: 'GITHUB_TOKEN', value: envSec },
            { key: 'MODE', value: 'ro' },
          ],
        },
      })
      assert.equal(res.status, 201)
      const s = res.body.server
      assert.equal(s.authStatus, 'authorized')
      ctx.assertions.assertMaskedServerDto(s, env.secrets)
      assert.deepEqual(s.credentials.env, [
        { key: 'GITHUB_TOKEN', configured: true },
        { key: 'MODE', configured: true },
      ])
    },
  })

  // ── Feature 6: Credential Encryption, Masking, Edit (keep: true) & Wipe (6 tests) ──────────────

  registry.add({
    id: 't1-f6-masked-responses-no-plaintext',
    tier: 1,
    features: [6],
    title: 'All read endpoints return masked credentials and zero tracked secrets',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const kSec = env.secrets.track('secret_api_key_read_check')
      const hSec = env.secrets.track('secret_header_read_check')
      const eSec = env.secrets.track('secret_stdio_env_read_check')

      const s1 = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: 'mask-ak',
          name: 'Mask AK',
          transport: 'streamable-http',
          url: 'https://ak.example.com/mcp',
          authType: 'api_key',
          credentials: { apiKey: { value: kSec } },
        })
      ).body.server
      const s2 = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: 'mask-hdr',
          name: 'Mask HDR',
          transport: 'sse',
          url: 'https://hdr.example.com/sse',
          authType: 'headers',
          credentials: { headers: [{ key: 'X-Auth', value: hSec }] },
        })
      ).body.server
      const s3 = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: 'mask-env',
          name: 'Mask ENV',
          transport: 'stdio',
          command: 'node',
          args: ['srv.js'],
          authType: 'none',
          credentials: { env: [{ key: 'SECRET_KEY', value: eSec }] },
        })
      ).body.server

      assert.equal((await env.http.put(`/api/v1/mcp-servers/${s1.id}/bindings/chief`, { enabled: true })).status, 200)

      const listRes = await env.http.get('/api/v1/mcp-servers')
      assert.equal(listRes.status, 200)
      for (const srv of listRes.body.servers) {
        ctx.assertions.assertMaskedServerDto(srv, env.secrets)
      }

      for (const id of [s1.id, s2.id, s3.id]) {
        const getRes = await env.http.get(`/api/v1/mcp-servers/${id}`)
        assert.equal(getRes.status, 200)
        ctx.assertions.assertMaskedServerDto(getRes.body.server, env.secrets)
      }

      const chiefRes = await env.http.get('/api/v1/bots/chief/mcp-servers')
      assert.equal(chiefRes.status, 200)
      assert.equal(chiefRes.body.bindings.length, 1)
      ctx.assertions.assertMaskedServerDto(chiefRes.body.bindings[0].server, env.secrets)
    },
  })

  registry.add({
    id: 't1-f6-patch-keep-true-same-origin',
    tier: 1,
    features: [6],
    title: 'PATCH with keep: true on same-origin URL path change preserves secret',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const tok = env.secrets.track('keep_same_origin_bearer_999')
      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: 'keep-origin',
        name: 'Keep Origin',
        transport: 'streamable-http',
        url: 'https://api.example.com/v1/mcp',
        authType: 'bearer',
        credentials: { bearerToken: { value: tok } },
      })
      assert.equal(createRes.status, 201)
      const id = createRes.body.server.id

      const patchRes = await env.http.patch(`/api/v1/mcp-servers/${id}`, {
        version: 1,
        url: 'https://api.example.com/v2/mcp',
        credentials: { bearerToken: { keep: true } },
      })
      assert.equal(patchRes.status, 200)
      assert.equal(patchRes.body.server.url, 'https://api.example.com/v2/mcp')
      assert.equal(patchRes.body.server.credentials.hasBearerToken, true)
      assert.equal(patchRes.body.server.authStatus, 'authorized')
      ctx.assertions.assertMaskedServerDto(patchRes.body.server, env.secrets)
    },
  })

  registry.add({
    id: 't1-f6-patch-keep-true-headers-env-selective',
    tier: 1,
    features: [6],
    title: 'PATCH with selective keep: true and new keys updates headers and env',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const secA = env.secrets.track('hdr_a_secret_111')
      const secB = env.secrets.track('hdr_b_secret_222')
      const secC = env.secrets.track('hdr_c_secret_333')
      const envA = env.secrets.track('env_a_secret_111')
      const envB = env.secrets.track('env_b_secret_222')
      const envC = env.secrets.track('env_c_secret_333')

      const hCreate = await env.http.post('/api/v1/mcp-servers', {
        slug: 'sel-headers',
        name: 'Sel Headers',
        transport: 'streamable-http',
        url: 'https://sel.example.com/mcp',
        authType: 'headers',
        credentials: {
          headers: [
            { key: 'X-A', value: secA },
            { key: 'X-B', value: secB },
          ],
        },
      })
      assert.equal(hCreate.status, 201)
      const hPatch = await env.http.patch(`/api/v1/mcp-servers/${hCreate.body.server.id}`, {
        version: 1,
        credentials: {
          headers: [
            { key: 'X-A', keep: true },
            { key: 'X-C', value: secC },
          ],
        },
      })
      assert.equal(hPatch.status, 200)
      assert.deepEqual(hPatch.body.server.credentials.headers, [
        { key: 'X-A', configured: true },
        { key: 'X-C', configured: true },
      ])
      ctx.assertions.assertMaskedServerDto(hPatch.body.server, env.secrets)

      const eCreate = await env.http.post('/api/v1/mcp-servers', {
        slug: 'sel-env',
        name: 'Sel Env',
        transport: 'stdio',
        command: 'node',
        args: ['srv.js'],
        authType: 'none',
        credentials: {
          env: [
            { key: 'ENV_A', value: envA },
            { key: 'ENV_B', value: envB },
          ],
        },
      })
      assert.equal(eCreate.status, 201)
      const ePatch = await env.http.patch(`/api/v1/mcp-servers/${eCreate.body.server.id}`, {
        version: 1,
        credentials: {
          env: [
            { key: 'ENV_A', keep: true },
            { key: 'ENV_C', value: envC },
          ],
        },
      })
      assert.equal(ePatch.status, 200)
      assert.deepEqual(ePatch.body.server.credentials.env, [
        { key: 'ENV_A', configured: true },
        { key: 'ENV_C', configured: true },
      ])
      ctx.assertions.assertMaskedServerDto(ePatch.body.server, env.secrets)
    },
  })

  registry.add({
    id: 't1-f6-patch-rotate-secret',
    tier: 1,
    features: [6],
    title: 'PATCH replacing apiKey rotates encrypted credential cleanly',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const oldKey = env.secrets.track('old_api_key_secret_111')
      const newKey = env.secrets.track('new_api_key_secret_222')

      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: 'rotate-ak',
        name: 'Rotate AK',
        transport: 'streamable-http',
        url: 'https://rot.example.com/mcp',
        authType: 'api_key',
        credentials: { apiKey: { value: oldKey } },
      })
      assert.equal(createRes.status, 201)

      const patchRes = await env.http.patch(`/api/v1/mcp-servers/${createRes.body.server.id}`, {
        version: 1,
        credentials: { apiKey: { value: newKey } },
      })
      assert.equal(patchRes.status, 200)
      assert.equal(patchRes.body.server.version, 2)
      assert.equal(patchRes.body.server.credentials.hasApiKey, true)
      ctx.assertions.assertMaskedServerDto(patchRes.body.server, env.secrets)
    },
  })

  registry.add({
    id: 't1-f6-patch-destination-change-clears-secret',
    tier: 1,
    features: [6],
    title: 'PATCH changing URL origin without keep clears prior secret',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const key = env.secrets.track('origin_clear_key_444')
      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: 'clear-origin',
        name: 'Clear Origin',
        transport: 'streamable-http',
        url: 'https://a.example.com/mcp',
        authType: 'api_key',
        credentials: { apiKey: { value: key } },
      })
      assert.equal(createRes.status, 201)
      assert.equal(createRes.body.server.credentials.hasApiKey, true)

      const patchRes = await env.http.patch(`/api/v1/mcp-servers/${createRes.body.server.id}`, {
        version: 1,
        url: 'https://b.example.com/mcp',
      })
      assert.equal(patchRes.status, 200)
      assert.equal(patchRes.body.server.credentials.hasApiKey, false)
      assert.equal(patchRes.body.server.authStatus, 'unconfigured')
    },
  })

  registry.add({
    id: 't1-f6-delete-wipes-credentials',
    tier: 1,
    features: [6],
    title: 'DELETE wipes encrypted credentials and allows clean slug reuse',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const tok = env.secrets.track('reusable_bearer_secret_555')
      const create1 = await env.http.post('/api/v1/mcp-servers', {
        slug: 'reusable',
        name: 'Reusable 1',
        transport: 'streamable-http',
        url: 'https://reuse.example.com/mcp',
        authType: 'bearer',
        credentials: { bearerToken: { value: tok } },
      })
      assert.equal(create1.status, 201)
      assert.equal(create1.body.server.credentials.hasBearerToken, true)

      assert.equal((await env.http.del(`/api/v1/mcp-servers/${create1.body.server.id}`)).status, 200)

      const create2 = await env.http.post('/api/v1/mcp-servers', {
        slug: 'reusable',
        name: 'Reusable 2',
        transport: 'streamable-http',
        url: 'https://reuse.example.com/mcp',
        authType: 'bearer',
      })
      assert.equal(create2.status, 201)
      assert.equal(create2.body.server.credentials.hasBearerToken, false)
      assert.equal(create2.body.server.authStatus, 'unconfigured')
    },
  })

  // ── Feature 7: Per-Super-Agent Binding & Tool Allowlist Persistence (5 tests) ──────────────────

  registry.add({
    id: 't1-f7-bind-chief-null-allowlist',
    tier: 1,
    features: [7],
    title: 'Bind MCP server to chief with allowedTools: null',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'chief-all' }))).body.server

      const putRes = await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/chief`, {
        enabled: true,
        allowedTools: null,
      })
      assert.equal(putRes.status, 200)
      assert.equal(putRes.body.binding.allowedTools, null)

      const listRes = await env.http.get('/api/v1/bots/chief/mcp-servers')
      assert.equal(listRes.status, 200)
      assert.equal(listRes.body.bindings.length, 1)
      assert.equal(listRes.body.bindings[0].serverId, srv.id)
      assert.equal(listRes.body.bindings[0].allowedTools, null)
    },
  })

  registry.add({
    id: 't1-f7-bind-user-bot-allowlist-subset',
    tier: 1,
    features: [7],
    title: 'Bind MCP server to user Bot with explicit allowedTools subset',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const bot = (await env.http.post('/api/v1/bots', { name: 'Subset Bot' })).body.agent
      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'subset-srv' }))).body.server

      const putRes = await env.http.put(`/api/v1/bots/${bot.id}/mcp-servers/${srv.id}`, {
        enabled: true,
        allowedTools: ['echo', 'search'],
      })
      assert.equal(putRes.status, 200)
      assert.deepEqual(putRes.body.binding.allowedTools, ['echo', 'search'])

      const botList = await env.http.get(`/api/v1/bots/${bot.id}/mcp-servers`)
      assert.equal(botList.status, 200)
      assert.deepEqual(botList.body.bindings[0].allowedTools, ['echo', 'search'])

      const srvList = await env.http.get(`/api/v1/mcp-servers/${srv.id}/bindings`)
      assert.equal(srvList.status, 200)
      assert.deepEqual(srvList.body.bindings[0].allowedTools, ['echo', 'search'])
    },
  })

  registry.add({
    id: 't1-f7-update-binding-disable-and-allowlist',
    tier: 1,
    features: [7],
    title: 'Update existing binding enabled=false and narrow allowedTools',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'upd-bind' }))).body.server

      const b1 = (
        await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/chief`, {
          enabled: true,
          allowedTools: ['echo', 'add'],
        })
      ).body.binding
      assert.equal(b1.enabled, true)

      const b2 = (
        await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/chief`, {
          enabled: false,
          allowedTools: ['echo'],
        })
      ).body.binding
      assert.equal(b2.enabled, false)
      assert.deepEqual(b2.allowedTools, ['echo'])
      assert.ok(b2.updatedAt >= b2.createdAt)
      assert.equal(b2.createdAt, b1.createdAt)
    },
  })

  registry.add({
    id: 't1-f7-many-to-many-bindings',
    tier: 1,
    features: [7],
    title: 'Multiple servers bound to chief and user Bot maintain accurate per-agent and per-server lists',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const botA = (await env.http.post('/api/v1/bots', { name: 'Bot A' })).body.agent
      const s1 = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'm2m-1' }))).body.server
      const s2 = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'm2m-2' }))).body.server

      assert.equal((await env.http.put(`/api/v1/mcp-servers/${s1.id}/bindings/chief`, { enabled: true })).status, 200)
      assert.equal((await env.http.put(`/api/v1/mcp-servers/${s2.id}/bindings/chief`, { enabled: true })).status, 200)
      assert.equal((await env.http.put(`/api/v1/mcp-servers/${s1.id}/bindings/${botA.id}`, { enabled: true })).status, 200)

      assert.equal((await env.http.get(`/api/v1/mcp-servers/${s1.id}/bindings`)).body.bindings.length, 2)
      assert.equal((await env.http.get(`/api/v1/mcp-servers/${s2.id}/bindings`)).body.bindings.length, 1)
      assert.equal((await env.http.get('/api/v1/bots/chief/mcp-servers')).body.bindings.length, 2)
      assert.equal((await env.http.get(`/api/v1/bots/${botA.id}/mcp-servers`)).body.bindings.length, 1)
    },
  })

  registry.add({
    id: 't1-f7-unbind-both-endpoints-idempotent',
    tier: 1,
    features: [7],
    title: 'DELETE binding works via server-centric and bot-centric routes idempotently',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const botA = (await env.http.post('/api/v1/bots', { name: 'Unbind Bot' })).body.agent
      const srv = (await env.http.post('/api/v1/mcp-servers', makeRemoteServer({ slug: 'unbind-srv' }))).body.server

      assert.equal((await env.http.put(`/api/v1/mcp-servers/${srv.id}/bindings/chief`, { enabled: true })).status, 200)
      assert.equal((await env.http.put(`/api/v1/bots/${botA.id}/mcp-servers/${srv.id}`, { enabled: true })).status, 200)

      const d1 = await env.http.del(`/api/v1/mcp-servers/${srv.id}/bindings/chief`)
      assert.equal(d1.status, 200)
      assert.deepEqual(d1.body, { ok: true, deleted: true })

      const d2 = await env.http.del(`/api/v1/bots/${botA.id}/mcp-servers/${srv.id}`)
      assert.equal(d2.status, 200)
      assert.deepEqual(d2.body, { ok: true, deleted: true })

      const d1Repeat = await env.http.del(`/api/v1/mcp-servers/${srv.id}/bindings/chief`)
      assert.equal(d1Repeat.status, 200)
      assert.deepEqual(d1Repeat.body, { ok: true, deleted: false })

      const d2Repeat = await env.http.del(`/api/v1/bots/${botA.id}/mcp-servers/${srv.id}`)
      assert.equal(d2Repeat.status, 200)
      assert.deepEqual(d2Repeat.body, { ok: true, deleted: false })
    },
  })

  // ── Feature 8: Deterministic Tool Namespacing & Collision Guard (5 tests) ──────────────────────

  registry.add({
    id: 't1-f8-short-tool-names-deterministic',
    tier: 1,
    features: [8],
    title: 'Short alphanumeric tool names produce deterministic mcp__<slug>__<rawName>',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const res = await env.http.post('/api/v1/mcp-servers', {
        slug: 'github',
        name: 'GitHub',
        transport: 'streamable-http',
        url: 'https://github.example.com/mcp',
        cachedTools: [{ name: 'search' }, { name: 'create_issue' }],
      })
      assert.equal(res.status, 201)
      const tools = res.body.server.cachedTools
      assert.equal(tools.length, 2)
      for (const t of tools) ctx.assertions.assertCachedTool(t, 'github')
      assert.equal(tools[0].publicName, 'mcp__github__search')
      assert.equal(tools[1].publicName, 'mcp__github__create_issue')
    },
  })

  registry.add({
    id: 't1-f8-long-dotted-tool-name-hash-suffix',
    tier: 1,
    features: [8],
    title: 'Long dotted tool name truncates to <=64 chars with 12-hex SHA-256 suffix',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const rawName = 'long.dotted.tool_name_for_truncation_and_collision_testing_1234567890'
      const res = await env.http.post('/api/v1/mcp-servers', {
        slug: 'my-srv',
        name: 'Long Tool Server',
        transport: 'streamable-http',
        url: 'https://long.example.com/mcp',
        cachedTools: [{ name: rawName }],
      })
      assert.equal(res.status, 201)
      const t = res.body.server.cachedTools[0]
      assert.equal(t.publicName.length, 64)
      assert.match(t.publicName, /_[0-9a-f]{12}$/)
      ctx.assertions.assertCachedTool(t, 'my-srv')
    },
  })

  registry.add({
    id: 't1-f8-slug-rename-recomputes-public-names',
    tier: 1,
    features: [8],
    title: 'PATCH changing server slug recomputes cachedTools publicName values',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const createRes = await env.http.post('/api/v1/mcp-servers', {
        slug: 's1',
        name: 'Rename Slug',
        transport: 'streamable-http',
        url: 'https://slug.example.com/mcp',
        cachedTools: [{ name: 'echo' }],
      })
      assert.equal(createRes.status, 201)
      assert.equal(createRes.body.server.cachedTools[0].publicName, 'mcp__s1__echo')

      const patchRes = await env.http.patch(`/api/v1/mcp-servers/${createRes.body.server.id}`, {
        version: 1,
        slug: 's2',
      })
      assert.equal(patchRes.status, 200)
      assert.equal(patchRes.body.server.cachedTools[0].publicName, 'mcp__s2__echo')
      ctx.assertions.assertCachedTool(patchRes.body.server.cachedTools[0], 's2')
    },
  })

  registry.add({
    id: 't1-f8-two-servers-same-raw-tool-isolated',
    tier: 1,
    features: [8],
    title: 'Two servers exposing identical raw tool name produce distinct publicNames',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: true, webProxy: false, browser: false })
      const a = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: 'alpha',
          name: 'Alpha',
          transport: 'streamable-http',
          url: 'https://alpha.example.com/mcp',
          cachedTools: [{ name: 'search' }],
        })
      ).body.server
      const b = (
        await env.http.post('/api/v1/mcp-servers', {
          slug: 'beta',
          name: 'Beta',
          transport: 'streamable-http',
          url: 'https://beta.example.com/mcp',
          cachedTools: [{ name: 'search' }],
        })
      ).body.server

      assert.equal(a.cachedTools[0].publicName, 'mcp__alpha__search')
      assert.equal(b.cachedTools[0].publicName, 'mcp__beta__search')
      assert.notEqual(a.cachedTools[0].publicName, b.cachedTools[0].publicName)

      assert.equal((await env.http.put(`/api/v1/mcp-servers/${a.id}/bindings/chief`, { enabled: true })).status, 200)
      assert.equal((await env.http.put(`/api/v1/mcp-servers/${b.id}/bindings/chief`, { enabled: true })).status, 200)
    },
  })

  registry.add({
    id: 't1-f8-punctuation-tool-names-normalized',
    tier: 1,
    features: [8],
    title: 'Tool names with slashes, colons, spaces normalize cleanly to [A-Za-z0-9_-]',
    async run(ctx) {
      const env = await ctx.createE2EEnv({ device: false, webProxy: false, browser: false })
      const res = await env.http.post('/api/v1/mcp-servers', {
        slug: 'ext',
        name: 'Ext',
        transport: 'streamable-http',
        url: 'https://ext.example.com/mcp',
        cachedTools: [{ name: 'v1/users.get:profile' }, { name: 'read file' }],
      })
      assert.equal(res.status, 201)
      const tools = res.body.server.cachedTools
      assert.equal(tools.length, 2)
      for (const t of tools) {
        ctx.assertions.assertCachedTool(t, 'ext')
        assert.match(t.publicName, /_[0-9a-f]{12}$/)
      }
      assert.notEqual(tools[0].publicName, tools[1].publicName)
    },
  })
}
