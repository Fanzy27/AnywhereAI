import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, nodeHello, openSse, stopShared, waitFor, type Env } from './helpers.ts'

const decl = (id: string, kind: string, name?: string) => ({
  ...(nodeHello().agents[0] as Record<string, unknown>),
  id,
  kind,
  ...(name ? { name } : {}),
})

let env: Env
let device: TestDevice
let clientToken: string
let deviceToken: string
let agentToken: string

before(async () => {
  env = await makeEnv()
  const devPair = await env.pairDevice('mcp-host', 'device', 'full')
  deviceToken = devPair.token
  device = new TestDevice(env, devPair.token, 'mcp-host')
  device.agents = [
    decl('chief', 'super', 'Anywhere'),
    decl('bot-user-1', 'server-bot', 'Research Bot'),
    decl('ag_monitor', 'server-bot', 'Monitor Worker'),
    decl('ag_reporter', 'server-bot', 'Reporter Worker'),
    decl('bot-fake-mon', 'server-bot', '监控员'),
    decl('bot-fake-rep', 'server-bot', '报告员'),
    decl('agent-cli-1', 'cli', 'Claude Code'),
  ]
  await device.connect()

  const clientPair = await env.pairDevice('mcp-web', 'client', 'full')
  clientToken = clientPair.token

  // Mint an agent-scoped token to verify clientAuth rejects agent tokens
  const agentRow = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', scope: 'full' })
  const agentPaired = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: agentRow.pairingCode,
      device: { id: 'local-agent-tok', name: 'agent-tok', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
      client: { kind: 'node', version: '0' },
    },
    '127.0.0.1',
  )
  await env.db.query(`UPDATE device_tokens SET agent_scope = true WHERE id = $1`, [agentPaired.tokenId])
  agentToken = agentPaired.deviceToken
})

after(async () => {
  device.close()
  await env.close()
  await stopShared()
})

describe('MCP registry, SecretVault credentials & built-in worker isolation', () => {
  test('enforces clientAuth (rejects device & agent tokens)', async () => {
    const rUnauth = await env.http('GET', '/api/v1/mcp-servers', { token: null })
    assert.equal(rUnauth.status, 401)

    const rDevice = await env.http('GET', '/api/v1/mcp-servers', { token: deviceToken })
    assert.equal(rDevice.status, 403)

    const rAgent = await env.http('GET', '/api/v1/mcp-servers', { token: agentToken })
    assert.equal(rAgent.status, 403)

    const rClient = await env.http('GET', '/api/v1/mcp-servers', { token: clientToken })
    assert.equal(rClient.status, 200)
  })

  test('POST /api/v1/mcp-servers/parse works and validates input', async () => {
    const r = await env.http('POST', '/api/v1/mcp-servers/parse', {
      token: clientToken,
      body: { input: 'claude mcp add --transport sse docs https://docs.example.com/sse -H "Authorization: Bearer secret_parse_tok"' },
    })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.servers.length, 1)
    assert.equal(r.body.servers[0].slug, 'docs')
    assert.equal(r.body.servers[0].transport, 'sse')
    assert.equal(r.body.servers[0].authType, 'bearer')
    assert.equal(r.body.servers[0].bearerToken, 'secret_parse_tok')
  })

  test('CRUD, static auth modes, SecretVault encryption, masking & SSE privacy', async () => {
    const sse = await openSse(`${env.base}/api/v1/client/events`, clientToken)
    try {
      const secretToken = 'ghp_super_secret_bearer_token_9988'
      const createRes = await env.http('POST', '/api/v1/mcp-servers', {
        body: {
          slug: 'github-test',
          name: 'GitHub MCP',
          transport: 'streamable-http',
          url: 'https://api.githubcopilot.com:443/mcp/',
          authType: 'bearer',
          credentials: { bearerToken: { value: secretToken } },
          cachedTools: [
            { name: 'create_issue', description: 'Create issue' },
            { name: 'admin.reset', description: 'Reset admin' },
          ],
        },
      })
      assert.equal(createRes.status, 201, JSON.stringify(createRes.body))
      const srv = createRes.body.server
      assert.equal(srv.version, 1)
      assert.equal(srv.authStatus, 'authorized')
      assert.equal(srv.credentials.hasBearerToken, true)
      assert.ok(!JSON.stringify(srv).includes(secretToken), 'GET/POST response must never expose plaintext secret')
      assert.equal(srv.cachedTools[0].publicName, 'mcp__github-test__create_issue')
      assert.ok(srv.cachedTools[1].publicName.startsWith('mcp__github-test__admin_reset_'))

      // Verify SecretVault encryption in Postgres directly
      const credRow = (
        await env.db.query<{ secrets_enc: string | null }>(
          `SELECT secrets_enc FROM mcp_server_credentials WHERE server_id = $1`,
          [srv.id],
        )
      ).rows[0]
      assert.ok(credRow?.secrets_enc?.startsWith('v1:'), 'DB must store AES-256-GCM v1: ciphertext')
      assert.ok(!credRow!.secrets_enc!.includes(secretToken), 'DB ciphertext must not contain plaintext')

      // Verify SSE broadcast does NOT contain plaintext secret
      await waitFor(() => sse.msgs.some((m) => m.type === 'mcp_changed' && m.serverId === srv.id))
      const ssePayload = JSON.stringify(sse.msgs)
      assert.ok(!ssePayload.includes(secretToken), 'SSE event must never contain plaintext secret')

      // Reserved slug 'anywhere' and duplicate slug rejected with 409
      const reservedRes = await env.http('POST', '/api/v1/mcp-servers', {
        body: { slug: 'anywhere', name: 'Reserved', transport: 'sse', url: 'https://x.dev/sse' },
      })
      assert.equal(reservedRes.status, 409)

      const dupRes = await env.http('POST', '/api/v1/mcp-servers', {
        body: { slug: 'GITHUB-TEST', name: 'Dup', transport: 'sse', url: 'https://x.dev/sse' },
      })
      assert.equal(dupRes.status, 409)

      // Duplicate raw tool rejected with 409
      const dupToolRes = await env.http('POST', '/api/v1/mcp-servers', {
        body: {
          slug: 'dup-tool-srv',
          name: 'Dup Tool',
          transport: 'sse',
          url: 'https://x.dev/sse',
          cachedTools: [{ name: 'ping' }, { name: 'ping' }],
        },
      })
      assert.equal(dupToolRes.status, 409)

      // keep: true succeeds on same-origin path change (:443 normalized to default)
      const sameOriginPatch = await env.http('PATCH', `/api/v1/mcp-servers/${srv.id}`, {
        body: {
          version: 1,
          url: 'https://api.githubcopilot.com/v2/mcp',
          credentials: { bearerToken: { keep: true } },
        },
      })
      assert.equal(sameOriginPatch.status, 200, JSON.stringify(sameOriginPatch.body))
      assert.equal(sameOriginPatch.body.server.version, 2)
      assert.equal(sameOriginPatch.body.server.credentials.hasBearerToken, true)

      // Stale version rejected with 409 mcp_server_stale
      const stalePatch = await env.http('PATCH', `/api/v1/mcp-servers/${srv.id}`, {
        body: { version: 1, name: 'Stale Edit' },
      })
      assert.equal(stalePatch.status, 409)
      assert.equal(stalePatch.body.error.details.reason, 'mcp_server_stale')

      // keep: true rejected with 409 when URL origin changes
      const originChangedPatch = await env.http('PATCH', `/api/v1/mcp-servers/${srv.id}`, {
        body: {
          version: 2,
          url: 'https://evil.example.com/mcp',
          credentials: { bearerToken: { keep: true } },
        },
      })
      assert.equal(originChangedPatch.status, 409)
      assert.equal(originChangedPatch.body.error.details.reason, 'destination_changed')

      // Delete wipes credentials
      const delRes = await env.http('DELETE', `/api/v1/mcp-servers/${srv.id}`)
      assert.equal(delRes.status, 200)
      const afterCred = await env.db.query(`SELECT 1 FROM mcp_server_credentials WHERE server_id = $1`, [srv.id])
      assert.equal(afterCred.rowCount, 0)
    } finally {
      sse.abort()
    }
  })

  test('stdio keep: true allows args-only edit and rejects command change', async () => {
    const stdioCreate = await env.http('POST', '/api/v1/mcp-servers', {
      body: {
        slug: 'fs-local',
        name: 'Local FS',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
        authType: 'none',
        credentials: {
          env: [{ key: 'FS_SECRET', value: 'fs_tok_123' }],
        },
      },
    })
    assert.equal(stdioCreate.status, 201, JSON.stringify(stdioCreate.body))
    const id = stdioCreate.body.server.id
    assert.deepEqual(stdioCreate.body.server.credentials.env, [{ key: 'FS_SECRET', configured: true }])

    // Args-only edit with keep: true succeeds
    const argsPatch = await env.http('PATCH', `/api/v1/mcp-servers/${id}`, {
      body: {
        version: 1,
        args: ['-y', '@modelcontextprotocol/server-filesystem', '/var/tmp'],
        credentials: { env: [{ key: 'FS_SECRET', keep: true }] },
      },
    })
    assert.equal(argsPatch.status, 200, JSON.stringify(argsPatch.body))
    assert.equal(argsPatch.body.server.version, 2)

    // Command change with keep: true fails 409
    const cmdPatch = await env.http('PATCH', `/api/v1/mcp-servers/${id}`, {
      body: {
        version: 2,
        command: 'uvx',
        credentials: { env: [{ key: 'FS_SECRET', keep: true }] },
      },
    })
    assert.equal(cmdPatch.status, 409)

    await env.http('DELETE', `/api/v1/mcp-servers/${id}`)
  })

  test('enforces strict stdio authType === none and preserves non-authorized OAuth state on patch', async () => {
    // Reject stdio create with non-none authType
    for (const badAuth of ['api_key', 'bearer', 'headers', 'oauth2']) {
      const badCreate = await env.http('POST', '/api/v1/mcp-servers', {
        body: {
          slug: 'bad-stdio',
          name: 'Bad Stdio',
          transport: 'stdio',
          command: 'npx',
          authType: badAuth,
        },
      })
      assert.equal(badCreate.status, 400, `POST stdio with authType=${badAuth} must return 400`)
    }

    // Reject PATCH setting non-none authType on existing stdio server
    const stdioSrv = (
      await env.http('POST', '/api/v1/mcp-servers', {
        body: {
          slug: 'strict-stdio',
          name: 'Strict Stdio',
          transport: 'stdio',
          command: 'npx',
        },
      })
    ).body.server
    const badStdioPatch = await env.http('PATCH', `/api/v1/mcp-servers/${stdioSrv.id}`, {
      body: { version: 1, authType: 'bearer' },
    })
    assert.equal(badStdioPatch.status, 400)
    await env.http('DELETE', `/api/v1/mcp-servers/${stdioSrv.id}`)

    // Switching HTTP bearer server to stdio: explicit authType='bearer' rejects; omitted authType resets to 'none'
    const httpSrv = (
      await env.http('POST', '/api/v1/mcp-servers', {
        body: {
          slug: 'http-to-stdio',
          name: 'Switchable',
          transport: 'streamable-http',
          url: 'https://switch.example.com/mcp',
          authType: 'bearer',
          credentials: { bearerToken: { value: 'tok_switch' } },
        },
      })
    ).body.server
    const badSwitch = await env.http('PATCH', `/api/v1/mcp-servers/${httpSrv.id}`, {
      body: { version: 1, transport: 'stdio', command: 'npx', authType: 'bearer' },
    })
    assert.equal(badSwitch.status, 400)

    const goodSwitch = await env.http('PATCH', `/api/v1/mcp-servers/${httpSrv.id}`, {
      body: { version: 1, transport: 'stdio', command: 'npx' },
    })
    assert.equal(goodSwitch.status, 200, JSON.stringify(goodSwitch.body))
    assert.equal(goodSwitch.body.server.transport, 'stdio')
    assert.equal(goodSwitch.body.server.authType, 'none')
    assert.equal(goodSwitch.body.server.credentials.hasBearerToken, false)
    await env.http('DELETE', `/api/v1/mcp-servers/${httpSrv.id}`)

    // Preserve non-authorized OAuth state (needs_reauth / expired / error) when patching client secret/metadata
    const oauthSrv = (
      await env.http('POST', '/api/v1/mcp-servers', {
        body: {
          slug: 'oauth-state-test',
          name: 'OAuth State Test',
          transport: 'streamable-http',
          url: 'https://oauth.example.com/mcp',
          authType: 'oauth2',
          authConfig: { oauthMode: 'preconfigured', clientId: 'cid-1' },
          credentials: { oauthClientSecret: { value: 'sec-1' } },
        },
      })
    ).body.server

    const staleTokensEnc = env.core.mcp.vault.encryptJson({ accessToken: 'stale_access_tok' })
    await env.db.query(
      `UPDATE mcp_server_credentials SET oauth_tokens_enc = $2 WHERE server_id = $1`,
      [oauthSrv.id, staleTokensEnc],
    )

    let ver = oauthSrv.version
    for (const status of ['needs_reauth', 'expired', 'error'] as const) {
      await env.db.query(`UPDATE mcp_servers SET auth_status = $2 WHERE id = $1`, [oauthSrv.id, status])
      const patched = await env.http('PATCH', `/api/v1/mcp-servers/${oauthSrv.id}`, {
        body: {
          version: ver,
          name: `OAuth ${status}`,
          credentials: { oauthClientSecret: { value: `sec-${status}` } },
        },
      })
      assert.equal(patched.status, 200, JSON.stringify(patched.body))
      assert.equal(
        patched.body.server.authStatus,
        status,
        `patching oauthClientSecret must preserve ${status} even with stale accessToken`,
      )
      assert.equal(patched.body.server.credentials.hasAccessToken, true)
      ver = patched.body.server.version
    }

    // Changing URL origin clears stale OAuth tokens and resets authStatus to signed_out
    const originChanged = await env.http('PATCH', `/api/v1/mcp-servers/${oauthSrv.id}`, {
      body: { version: ver, url: 'https://other-oauth.example.com/mcp' },
    })
    assert.equal(originChanged.status, 200, JSON.stringify(originChanged.body))
    assert.equal(originChanged.body.server.authStatus, 'signed_out')
    assert.equal(originChanged.body.server.credentials.hasAccessToken, false)
    await env.http('DELETE', `/api/v1/mcp-servers/${oauthSrv.id}`)
  })

  test('Super Agent bindings (chief + user bot) & strict built-in worker isolation', async () => {
    // Create two servers: api_key and headers
    const s1 = (
      await env.http('POST', '/api/v1/mcp-servers', {
        body: {
          slug: 'search-api',
          name: 'Search',
          transport: 'streamable-http',
          url: 'https://search.example.com/mcp',
          authType: 'api_key',
          authConfig: { apiKeyHeader: 'X-Search-Key', apiKeyPrefix: 'Key ' },
          credentials: { apiKey: { value: 'sk_12345' } },
        },
      })
    ).body.server
    const s2 = (
      await env.http('POST', '/api/v1/mcp-servers', {
        body: {
          slug: 'custom-hdr',
          name: 'Custom Headers',
          transport: 'sse',
          url: 'https://hdr.example.com/sse',
          authType: 'headers',
          credentials: { headers: [{ key: 'X-Tenant', value: 'acme' }] },
        },
      })
    ).body.server

    // Bind s1 to chief and s2 to bot-user-1; ensure server version does NOT bump
    const bindChief = await env.http('PUT', `/api/v1/mcp-servers/${s1.id}/bindings/chief`, {
      body: { enabled: true, allowedTools: ['web_search'] },
    })
    assert.equal(bindChief.status, 200, JSON.stringify(bindChief.body))
    assert.equal(bindChief.body.binding.agentId, 'chief')
    assert.deepEqual(bindChief.body.binding.allowedTools, ['web_search'])

    const bindBot = await env.http('PUT', `/api/v1/bots/bot-user-1/mcp-servers/${s2.id}`, {
      body: { enabled: true, allowedTools: null },
    })
    assert.equal(bindBot.status, 200, JSON.stringify(bindBot.body))
    assert.equal(bindBot.body.binding.agentId, 'bot-user-1')

    // Verify server versions remained 1 after binding mutations
    const s1After = await env.http('GET', `/api/v1/mcp-servers/${s1.id}`)
    assert.equal(s1After.body.server.version, 1)

    // Verify GET routes for chief and bot-user-1
    const botList = await env.http('GET', `/api/v1/bots/bot-user-1/mcp-servers`)
    assert.equal(botList.status, 200)
    assert.equal(botList.body.bindings.length, 1)
    assert.equal(botList.body.bindings[0].server.slug, 'custom-hdr')
    assert.ok(!JSON.stringify(botList.body).includes('acme'), 'masked server in bot bindings must hide secret header values')

    // Verify buildEffectiveMcpConfigForAgent returns decrypted headers for eligible Super Agents
    const chiefMounts = await env.core.mcp.buildEffectiveMcpConfigForAgent('chief')
    assert.equal(chiefMounts.length, 1)
    assert.deepEqual(chiefMounts[0]?.headers, { 'X-Search-Key': 'Key sk_12345' })
    assert.deepEqual(chiefMounts[0]?.allowedTools, ['web_search'])

    const botMounts = await env.core.mcp.buildEffectiveMcpConfigForAgent('bot-user-1')
    assert.equal(botMounts.length, 1)
    assert.deepEqual(botMounts[0]?.headers, { 'X-Tenant': 'acme' })

    // Strict isolation: built-in workers & cli agent MUST be rejected 403 on GET/PUT/DELETE binding endpoints
    const ineligibleIds = ['ag_monitor', 'ag_reporter', 'bot-fake-mon', 'bot-fake-rep', '监控员', '报告员', 'agent-cli-1']
    for (const badId of ineligibleIds) {
      const enc = encodeURIComponent(badId)
      const put1 = await env.http('PUT', `/api/v1/mcp-servers/${s1.id}/bindings/${enc}`, { body: { enabled: true } })
      assert.equal(put1.status, 403, `PUT server binding should reject ${badId}`)

      const get1 = await env.http('GET', `/api/v1/mcp-servers/${s1.id}/bindings/${enc}`)
      assert.equal(get1.status, 403, `GET server binding should reject ${badId}`)

      const del1 = await env.http('DELETE', `/api/v1/mcp-servers/${s1.id}/bindings/${enc}`)
      assert.equal(del1.status, 403, `DELETE server binding should reject ${badId}`)

      const list2 = await env.http('GET', `/api/v1/bots/${enc}/mcp-servers`)
      assert.equal(list2.status, 403, `GET bot mcp-servers should reject ${badId}`)

      const put2 = await env.http('PUT', `/api/v1/bots/${enc}/mcp-servers/${s1.id}`, { body: { enabled: true } })
      assert.equal(put2.status, 403, `PUT bot mcp-server should reject ${badId}`)

      const get2 = await env.http('GET', `/api/v1/bots/${enc}/mcp-servers/${s1.id}`)
      assert.equal(get2.status, 403, `GET bot mcp-server should reject ${badId}`)

      const del2 = await env.http('DELETE', `/api/v1/bots/${enc}/mcp-servers/${s1.id}`)
      assert.equal(del2.status, 403, `DELETE bot mcp-server should reject ${badId}`)
    }

    // Confirm ZERO DB rows were inserted for ineligible agents
    const badRows = await env.db.query(
      `SELECT agent_id FROM mcp_agent_bindings WHERE agent_id = ANY($1::text[])`,
      [ineligibleIds],
    )
    assert.equal(badRows.rowCount, 0)

    // Defense-in-depth: even if stale DB rows are forced into SQL directly, buildEffectiveMcpConfigForAgent MUST return []
    const now = Date.now()
    for (const badId of ['ag_monitor', 'ag_reporter', 'bot-fake-mon', 'bot-fake-rep', 'agent-cli-1']) {
      await env.db.query(
        `INSERT INTO mcp_agent_bindings (server_id, agent_id, enabled, allowed_tools_json, created_at, updated_at)
         VALUES ($1, $2, true, NULL, $3, $3)`,
        [s1.id, badId, now],
      )
      const mounts = await env.core.mcp.buildEffectiveMcpConfigForAgent(badId)
      assert.deepEqual(mounts, [], `buildEffectiveMcpConfigForAgent must return [] for ${badId} even with stale DB row`)
    }

    // And listBindingsForServer filters out stale ineligible rows
    const serverBindings = await env.http('GET', `/api/v1/mcp-servers/${s1.id}/bindings`)
    assert.equal(serverBindings.status, 200)
    assert.deepEqual(
      serverBindings.body.bindings.map((b: { agentId: string }) => b.agentId),
      ['chief'],
    )

    // Unbind chief & bot-user-1
    assert.equal((await env.http('DELETE', `/api/v1/mcp-servers/${s1.id}/bindings/chief`)).status, 200)
    assert.equal((await env.http('DELETE', `/api/v1/bots/bot-user-1/mcp-servers/${s2.id}`)).status, 200)
    assert.deepEqual(await env.core.mcp.buildEffectiveMcpConfigForAgent('chief'), [])
    assert.deepEqual(await env.core.mcp.buildEffectiveMcpConfigForAgent('bot-user-1'), [])

    // List summary & stdio mount + deleteBot cleanup
    const sStdio = (
      await env.http('POST', '/api/v1/mcp-servers', {
        body: {
          slug: 'stdio-env',
          name: 'Stdio Env',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', 'srv'],
          credentials: { env: [{ key: 'API_TOKEN', value: 'tok_stdio' }] },
        },
      })
    ).body.server
    assert.equal(
      (await env.http('PUT', `/api/v1/bots/bot-user-1/mcp-servers/${sStdio.id}`, { body: { enabled: true } })).status,
      200,
    )
    const listAll = await env.http('GET', '/api/v1/mcp-servers')
    assert.equal(listAll.status, 200)
    const stdioSummary = listAll.body.servers.find((x: { id: string }) => x.id === sStdio.id)
    assert.equal(stdioSummary.bindingCount, 1)
    assert.ok(!JSON.stringify(listAll.body).includes('tok_stdio'))

    const stdioMounts = await env.core.mcp.buildEffectiveMcpConfigForAgent('bot-user-1')
    assert.equal(stdioMounts.length, 1)
    assert.deepEqual(stdioMounts[0]?.env, { API_TOKEN: 'tok_stdio' })

    device.handlers.set('node.bot.delete', () => ({ deleted: true }))
    device.handlers.set('node.session.archive', () => ({ archived: true }))
    const delBot = await env.http('DELETE', '/api/v1/bots/bot-user-1')
    assert.equal(delBot.status, 200)
    const leftBindings = await env.db.query(`SELECT 1 FROM mcp_agent_bindings WHERE agent_id = 'bot-user-1'`)
    assert.equal(leftBindings.rowCount, 0)
  })
})
