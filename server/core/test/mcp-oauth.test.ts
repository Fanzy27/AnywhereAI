import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { makeEnv, TestDevice, stopShared, waitFor, type Env } from './helpers.ts'

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(err))
    })
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
  const port = (srv.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

describe('MCP OAuth 2.0/2.1 Engine', () => {
  let env: Env
  let clientToken: string
  let device: TestDevice
  let syncCalls: Array<{ revision: string; agents: Record<string, unknown[]> }>

  before(async () => {
    env = await makeEnv()
    const devPair = await env.pairDevice('oauth-node', 'device', 'full')
    device = new TestDevice(env, devPair.token, 'oauth-node')
    device.agents = [
      {
        id: 'chief',
        kind: 'super',
        name: 'Anywhere',
        engine: { runtime: 'claude' },
        state: 'ready',
        capabilities: {
          fork: 'none',
          ask: ['digest'],
          steer: true,
          queue: { supported: true, durable: false },
          withdraw: true,
          discover: false,
        },
      },
    ]
    syncCalls = []
    device.handlers.set('node.mcp.sync', (p) => {
      syncCalls.push(p)
      return { applied: true, agentCount: Object.keys(p.agents).length, revision: p.revision }
    })
    await device.connect()
    clientToken = (await env.pairDevice('oauth-ui', 'client', 'full')).token
  })

  after(async () => {
    device.close()
    await env.close()
    await stopShared()
  })

  test('full OAuth flow: discovery (RFC 9728 + RFC 8414), DCR + reuse, PKCE S256, RFC 9207 iss, callback HTML, wait, single-flight refresh, invalid_grant, transient 503, signout RFC 7009', async () => {
    let dcrCount = 0
    let refreshCount = 0
    let tokenMode: 'normal' | 'transient_503' | 'invalid_grant' = 'normal'
    let activeAccessToken = 'at_initial_1'
    let activeRefreshToken = 'rt_rotated_1'
    let expiresInSec = 10 // within 60s proactive margin -> triggers proactive refresh!
    const expectedChallenges = new Map<string, string>()
    const revokedTokens: Array<{ token: string; hint?: string | null }> = []
    let mockUrl = ''

    const mock = await startServer(async (req, res) => {
      const u = new URL(req.url ?? '/', mockUrl)

      if (u.pathname === '/.well-known/oauth-protected-resource/mcp') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            resource: `${mockUrl}/mcp`,
            authorization_servers: [mockUrl],
            scopes_supported: ['mcp:read', 'mcp:write'],
          }),
        )
        return
      }

      if (u.pathname === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            issuer: mockUrl,
            authorization_endpoint: `${mockUrl}/authorize`,
            token_endpoint: `${mockUrl}/token`,
            registration_endpoint: `${mockUrl}/register`,
            revocation_endpoint: `${mockUrl}/revoke`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            code_challenge_methods_supported: ['S256'],
            scopes_supported: ['mcp:read', 'mcp:write', 'offline_access'],
            token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
            revocation_endpoint_auth_methods_supported: ['client_secret_post'],
            authorization_response_iss_parameter_supported: true,
          }),
        )
        return
      }

      if (u.pathname === '/register' && req.method === 'POST') {
        dcrCount++
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>
        assert.ok(Array.isArray(body['redirect_uris']))
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            client_id: `dcr_client_${dcrCount}`,
            client_secret: `dcr_secret_${dcrCount}`,
            token_endpoint_auth_method: 'client_secret_post',
            redirect_uris: body['redirect_uris'],
          }),
        )
        return
      }

      if (u.pathname === '/token' && req.method === 'POST') {
        const form = new URLSearchParams(await readBody(req))
        const grantType = form.get('grant_type')

        if (grantType === 'authorization_code') {
          const code = form.get('code') ?? ''
          const verifier = form.get('code_verifier') ?? ''
          const expectedChallenge = expectedChallenges.get(code)
          assert.ok(expectedChallenge, 'unexpected auth code')
          const computed = createHash('sha256').update(verifier).digest('base64url')
          assert.equal(computed, expectedChallenge, 'PKCE S256 verifier must match challenge')
          assert.equal(form.get('resource'), `${mockUrl}/mcp`, 'RFC 8707 resource must be sent')
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              access_token: activeAccessToken,
              refresh_token: activeRefreshToken,
              token_type: 'Bearer',
              expires_in: expiresInSec,
              scope: 'mcp:read offline_access',
            }),
          )
          return
        }

        if (grantType === 'refresh_token') {
          refreshCount++
          if (tokenMode === 'transient_503') {
            res.writeHead(503, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'temporarily_unavailable' }))
            return
          }
          if (tokenMode === 'invalid_grant') {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'refresh token revoked' }))
            return
          }
          const presentedRt = form.get('refresh_token')
          assert.equal(presentedRt, activeRefreshToken, 'single-flight refresh must not reuse rotated refresh token')
          await new Promise((r) => setTimeout(r, 40))
          activeAccessToken = `at_refreshed_${refreshCount}`
          activeRefreshToken = `rt_rotated_${refreshCount + 1}`
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              access_token: activeAccessToken,
              refresh_token: activeRefreshToken,
              token_type: 'Bearer',
              expires_in: 3600,
            }),
          )
          return
        }
      }

      if (u.pathname === '/revoke' && req.method === 'POST') {
        const form = new URLSearchParams(await readBody(req))
        revokedTokens.push({ token: form.get('token') ?? '', hint: form.get('token_type_hint') })
        res.writeHead(200)
        res.end()
        return
      }

      if (u.pathname === '/mcp' && req.method === 'POST') {
        const auth = req.headers.authorization
        if (auth !== `Bearer ${activeAccessToken}`) {
          res.writeHead(401, {
            'www-authenticate': `Bearer resource_metadata="${mockUrl}/.well-known/oauth-protected-resource/mcp", scope="mcp:read"`,
          })
          res.end()
          return
        }
        const body = JSON.parse(await readBody(req)) as any
        if (body.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2025-11-25',
                capabilities: { tools: {} },
                serverInfo: { name: 'oauth-mcp', version: '1.0.0' },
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
              result: { tools: [{ name: 'oauth_tool', inputSchema: { type: 'object' } }] },
            }),
          )
          return
        }
      }

      res.writeHead(404)
      res.end()
    })
    mockUrl = mock.url

    try {
      const created = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'oauth-test',
          name: 'OAuth Test',
          transport: 'streamable-http',
          url: `${mockUrl}/mcp`,
          authType: 'oauth2',
        },
      })
      assert.equal(created.status, 201)
      const serverId = created.body.server.id as string
      assert.equal(created.body.server.authStatus, 'signed_out')

      // Bind to Chief so sync triggers are observable
      const bound = await env.http('PUT', `/api/v1/mcp-servers/${serverId}/bindings/chief`, {
        token: clientToken,
        body: { enabled: true },
      })
      assert.equal(bound.status, 200)
      syncCalls.length = 0

      // 1) Start OAuth -> runs discovery + DCR
      const start1 = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/start`, {
        token: clientToken,
        body: {},
      })
      assert.equal(start1.status, 200, JSON.stringify(start1.body))
      assert.equal(dcrCount, 1)
      const authUrl1 = new URL(start1.body.authorizationUrl)
      assert.equal(authUrl1.searchParams.get('client_id'), 'dcr_client_1')
      assert.equal(authUrl1.searchParams.get('code_challenge_method'), 'S256')
      assert.equal(authUrl1.searchParams.get('resource'), `${mockUrl}/mcp`)
      assert.ok(authUrl1.searchParams.get('scope')?.includes('offline_access'))
      const state1 = authUrl1.searchParams.get('state')!
      const challenge1 = authUrl1.searchParams.get('code_challenge')!
      expectedChallenges.set('code_1', challenge1)

      // 2) Start again -> reuses DCR registration for same (issuer, redirectUri)
      const start2 = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/start`, {
        token: clientToken,
        body: {},
      })
      assert.equal(start2.status, 200)
      assert.equal(dcrCount, 1, 'must reuse DCR client registration when (issuer, redirectUri) match')
      const authUrl2 = new URL(start2.body.authorizationUrl)
      const state2 = authUrl2.searchParams.get('state')!
      const challenge2 = authUrl2.searchParams.get('code_challenge')!
      expectedChallenges.set('code_2', challenge2)

      // Superseded flow state1 should be rejected
      const cbSuperseded = await fetch(
        `${env.base}/api/v1/mcp-servers/oauth/callback?code=code_1&state=${encodeURIComponent(state1)}&iss=${encodeURIComponent(mockUrl)}`,
      )
      assert.equal(cbSuperseded.status, 400)

      // Duplicate query parameter rejected
      const cbDup = await fetch(
        `${env.base}/api/v1/mcp-servers/oauth/callback?code=code_2&code=extra&state=${encodeURIComponent(state2)}&iss=${encodeURIComponent(mockUrl)}`,
      )
      assert.equal(cbDup.status, 400)

      // RFC 9207 issuer mismatch rejected (marks attempt failed, so start a fresh one afterwards)
      const cbBadIss = await fetch(
        `${env.base}/api/v1/mcp-servers/oauth/callback?code=code_2&state=${encodeURIComponent(state2)}&iss=${encodeURIComponent('https://evil.example')}`,
      )
      assert.equal(cbBadIss.status, 400)

      // Start fresh flow3 + long-poll /oauth/wait concurrently with callback
      const start3 = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/start`, {
        token: clientToken,
        body: {},
      })
      assert.equal(start3.status, 200)
      const authUrl3 = new URL(start3.body.authorizationUrl)
      const state3 = authUrl3.searchParams.get('state')!
      expectedChallenges.set('code_3', authUrl3.searchParams.get('code_challenge')!)

      const waitPromise = env.http(
        'GET',
        `/api/v1/mcp-servers/${serverId}/oauth/wait?flowId=${start3.body.flowId}&timeoutMs=5000`,
        { token: clientToken },
      )

      const cbRes = await fetch(
        `${env.base}/api/v1/mcp-servers/oauth/callback?code=code_3&state=${encodeURIComponent(state3)}&iss=${encodeURIComponent(mockUrl)}`,
      )
      assert.equal(cbRes.status, 200)
      const html = await cbRes.text()
      assert.ok(html.includes('anywhereai:mcp-oauth'))
      assert.ok(html.includes('"ok":true'))

      const waited = await waitPromise
      assert.equal(waited.status, 200)
      assert.equal(waited.body.status, 'completed')
      assert.equal(waited.body.authStatus, 'authorized')

      // Replay of same callback must fail
      const cbReplay = await fetch(
        `${env.base}/api/v1/mcp-servers/oauth/callback?code=code_3&state=${encodeURIComponent(state3)}&iss=${encodeURIComponent(mockUrl)}`,
      )
      assert.equal(cbReplay.status, 400)

      // Completion bumped grant_version and fired node.mcp.sync
      await waitFor(() => syncCalls.length >= 1, 2000)
      const gvRow1 = (
        await env.db.query<{ grant_version: number }>(
          `SELECT grant_version FROM mcp_server_credentials WHERE server_id = $1`,
          [serverId],
        )
      ).rows[0]!
      const gvAfterAuth = gvRow1.grant_version
      assert.ok(gvAfterAuth >= 2)

      // 3) Single-flight proactive refresh (expiresInSec=10 < 60s margin) across 5 concurrent callers!
      syncCalls.length = 0
      const refreshedList = await Promise.all([
        env.core.mcpOAuth.getUsableAccessToken(serverId),
        env.core.mcpOAuth.getUsableAccessToken(serverId),
        env.core.mcpOAuth.getUsableAccessToken(serverId),
        env.core.mcpOAuth.getUsableAccessToken(serverId),
        env.core.mcpOAuth.getUsableAccessToken(serverId),
      ])
      assert.equal(refreshCount, 1, '5 concurrent proactive refreshes must coalesce into 1 AS request')
      for (const t of refreshedList) {
        assert.equal(t?.accessToken, 'at_refreshed_1')
      }

      // Silent refresh must NOT bump grant_version and must NOT trigger node.mcp.sync
      const gvAfterRefresh = (
        await env.db.query<{ grant_version: number }>(
          `SELECT grant_version FROM mcp_server_credentials WHERE server_id = $1`,
          [serverId],
        )
      ).rows[0]!.grant_version
      assert.equal(gvAfterRefresh, gvAfterAuth, 'silent refresh must NOT bump grant_version')
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(syncCalls.length, 0, 'silent refresh must NOT trigger node.mcp.sync')

      // 4) Single-flight 401-reactive refresh across 5 concurrent callers
      const rejectedTok = activeAccessToken
      const reactiveList = await Promise.all([
        env.core.mcpOAuth.refreshOnUnauthorized(serverId, rejectedTok),
        env.core.mcpOAuth.refreshOnUnauthorized(serverId, rejectedTok),
        env.core.mcpOAuth.refreshOnUnauthorized(serverId, rejectedTok),
        env.core.mcpOAuth.refreshOnUnauthorized(serverId, rejectedTok),
        env.core.mcpOAuth.refreshOnUnauthorized(serverId, rejectedTok),
      ])
      assert.equal(refreshCount, 2, '5 concurrent 401 refreshes must coalesce into 1 AS request')
      for (const t of reactiveList) {
        assert.equal(t?.accessToken, 'at_refreshed_2')
      }

      // 5) Transient 503 preserves tokens!
      tokenMode = 'transient_503'
      await assert.rejects(
        () => env.core.mcpOAuth.refreshOnUnauthorized(serverId, activeAccessToken),
        (err: any) => err.code === 'E_CONNECTOR_UNAVAILABLE',
      )
      const after503 = await env.http('GET', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
      assert.equal(after503.body.server.credentials.hasAccessToken, true, 'transient 503 must preserve tokens')
      assert.equal(after503.body.server.authStatus, 'authorized')

      // 6) InvalidGrantError -> needs_reauth, clears tokens, bumps grant_version, triggers sync!
      tokenMode = 'invalid_grant'
      syncCalls.length = 0
      const lost = await env.core.mcpOAuth.refreshOnUnauthorized(serverId, activeAccessToken)
      assert.equal(lost, null)
      const afterLoss = await env.http('GET', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
      assert.equal(afterLoss.body.server.authStatus, 'needs_reauth')
      assert.equal(afterLoss.body.server.credentials.hasAccessToken, false)
      assert.equal(afterLoss.body.server.credentials.hasRefreshToken, false)
      await waitFor(() => syncCalls.length >= 1, 2000)

      // 7) Re-auth via manual paste (/oauth/finish) + signout RFC 7009 revocation
      tokenMode = 'normal'
      expiresInSec = 3600
      const start4 = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/start`, {
        token: clientToken,
        body: { mode: 'manual' },
      })
      const authUrl4 = new URL(start4.body.authorizationUrl)
      const state4 = authUrl4.searchParams.get('state')!
      expectedChallenges.set('code_4', authUrl4.searchParams.get('code_challenge')!)

      const finishRes = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/finish`, {
        token: clientToken,
        body: {
          flowId: start4.body.flowId,
          callbackUrl: `http://127.0.0.1:9999/unused?code=code_4&state=${encodeURIComponent(state4)}&iss=${encodeURIComponent(mockUrl)}`,
        },
      })
      assert.equal(finishRes.status, 200, JSON.stringify(finishRes.body))
      assert.equal(finishRes.body.ok, true)
      assert.equal(finishRes.body.authStatus, 'authorized')

      // Sign-out triggers RFC 7009 revocation (refresh_token + access_token)
      const signoutRes = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/signout`, {
        token: clientToken,
        body: {},
      })
      assert.equal(signoutRes.status, 200)
      assert.equal(signoutRes.body.authStatus, 'signed_out')
      assert.ok(revokedTokens.some((r) => r.hint === 'refresh_token'))
      assert.ok(revokedTokens.some((r) => r.hint === 'access_token'))
    } finally {
      await mock.close()
    }
  })

  test('supports 2025-03-26 origin fallback, CIMD URL client_id, preconfigured client, and issuer mismatch rejection', async () => {
    let dcrCalled = false
    let cimdClientSeen: string | undefined
    let mockUrl = ''

    const mock = await startServer(async (req, res) => {
      const u = new URL(req.url ?? '/', mockUrl)

      // Intentionally return 404 for /.well-known/oauth-protected-resource to exercise 2025-03-26 fallback!
      if (u.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        res.writeHead(404)
        res.end()
        return
      }

      if (u.pathname === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            issuer: mockUrl,
            authorization_endpoint: `${mockUrl}/authorize`,
            token_endpoint: `${mockUrl}/token`,
            response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'],
            client_id_metadata_document_supported: true,
            token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
          }),
        )
        return
      }

      if (u.pathname === '/register') {
        dcrCalled = true
        res.writeHead(500)
        res.end()
        return
      }

      if (u.pathname === '/token' && req.method === 'POST') {
        const form = new URLSearchParams(await readBody(req))
        cimdClientSeen = form.get('client_id') ?? undefined
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'cimd_at', token_type: 'Bearer', expires_in: 3600 }))
        return
      }

      if (u.pathname === '/mcp' && req.method === 'POST') {
        res.writeHead(401, { 'www-authenticate': 'Bearer scope="basic"' })
        res.end()
        return
      }

      res.writeHead(404)
      res.end()
    })
    mockUrl = mock.url

    try {
      // CIMD server
      const cimdSrv = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'oauth-cimd',
          name: 'OAuth CIMD',
          transport: 'streamable-http',
          url: `${mockUrl}/mcp`,
          authType: 'oauth2',
          authConfig: {
            oauthMode: 'cimd',
            clientId: 'https://client.example.com/oauth/client-metadata.json',
          },
        },
      })
      assert.equal(cimdSrv.status, 201)
      const cimdId = cimdSrv.body.server.id as string

      const start = await env.http('POST', `/api/v1/mcp-servers/${cimdId}/oauth/start`, {
        token: clientToken,
        body: { mode: 'manual' },
      })
      assert.equal(start.status, 200, JSON.stringify(start.body))
      assert.equal(dcrCalled, false, 'CIMD must never call DCR')
      const authUrl = new URL(start.body.authorizationUrl)
      assert.equal(authUrl.searchParams.get('client_id'), 'https://client.example.com/oauth/client-metadata.json')

      const state = authUrl.searchParams.get('state')!
      const finish = await env.http('POST', `/api/v1/mcp-servers/${cimdId}/oauth/finish`, {
        token: clientToken,
        body: { flowId: start.body.flowId, callbackUrl: `?code=cimd_code&state=${encodeURIComponent(state)}` },
      })
      assert.equal(finish.status, 200, JSON.stringify(finish.body))
      assert.equal(finish.body.ok, true)
      assert.equal(cimdClientSeen, 'https://client.example.com/oauth/client-metadata.json')

      // Preconfigured server
      const preSrv = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'oauth-pre',
          name: 'OAuth Pre',
          transport: 'streamable-http',
          url: `${mockUrl}/mcp`,
          authType: 'oauth2',
          authConfig: {
            oauthMode: 'preconfigured',
            clientId: 'pre_cid_123',
          },
          credentials: {
            oauthClientSecret: { value: 'pre_csec_456' },
          },
        },
      })
      assert.equal(preSrv.status, 201)
      const preStart = await env.http('POST', `/api/v1/mcp-servers/${preSrv.body.server.id}/oauth/start`, {
        token: clientToken,
        body: {},
      })
      assert.equal(preStart.status, 200, JSON.stringify(preStart.body))
      assert.equal(dcrCalled, false)
      assert.equal(new URL(preStart.body.authorizationUrl).searchParams.get('client_id'), 'pre_cid_123')
    } finally {
      await mock.close()
    }
  })

  test('rejects AS metadata issuer mismatch per RFC 8414', async () => {
    let mockUrl = ''
    const mock = await startServer((req, res) => {
      const u = new URL(req.url ?? '/', mockUrl)
      if (u.pathname === '/mcp') {
        res.writeHead(401, { 'www-authenticate': 'Bearer' })
        res.end()
        return
      }
      if (u.pathname === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            issuer: 'https://wrong-issuer.example.com',
            authorization_endpoint: `${mockUrl}/authorize`,
            token_endpoint: `${mockUrl}/token`,
            response_types_supported: ['code'],
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    mockUrl = mock.url

    try {
      const srv = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'oauth-bad-iss',
          name: 'Bad Issuer',
          transport: 'streamable-http',
          url: `${mockUrl}/mcp`,
          authType: 'oauth2',
        },
      })
      const start = await env.http('POST', `/api/v1/mcp-servers/${srv.body.server.id}/oauth/start`, {
        token: clientToken,
        body: {},
      })
      assert.equal(start.status, 409)
    } finally {
      await mock.close()
    }
  })

  test('rejects OAuth callback/finish when server destination origin changes after /oauth/start (including concurrent race)', async () => {
    let tokenCalledForA = 0
    let revokeCalledForRace = false
    let racePatchFn: (() => Promise<void>) | undefined
    let mockAUrl = ''
    let mockBUrl = ''

    const makeMockAs = (label: 'A' | 'B') =>
      startServer(async (req, res) => {
        const base = label === 'A' ? mockAUrl : mockBUrl
        const u = new URL(req.url ?? '/', base)
        if (u.pathname === '/mcp') {
          res.writeHead(401, { 'www-authenticate': 'Bearer' })
          res.end()
          return
        }
        if (u.pathname === '/.well-known/oauth-authorization-server') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              issuer: base,
              authorization_endpoint: `${base}/authorize`,
              token_endpoint: `${base}/token`,
              registration_endpoint: `${base}/register`,
              revocation_endpoint: `${base}/revoke`,
              response_types_supported: ['code'],
              grant_types_supported: ['authorization_code', 'refresh_token'],
              code_challenge_methods_supported: ['S256'],
              token_endpoint_auth_methods_supported: ['none'],
              authorization_response_iss_parameter_supported: true,
            }),
          )
          return
        }
        if (u.pathname === '/register' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req)) as Record<string, unknown>
          res.writeHead(201, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              client_id: `cid_${label}`,
              token_endpoint_auth_method: 'none',
              redirect_uris: body['redirect_uris'],
            }),
          )
          return
        }
        if (u.pathname === '/token' && req.method === 'POST') {
          if (label === 'A') {
            tokenCalledForA++
            if (racePatchFn) {
              const fn = racePatchFn
              racePatchFn = undefined
              await fn()
            }
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              access_token: `at_${label}_${tokenCalledForA}`,
              refresh_token: `rt_${label}_${tokenCalledForA}`,
              token_type: 'Bearer',
              expires_in: 3600,
            }),
          )
          return
        }
        if (u.pathname === '/revoke' && req.method === 'POST') {
          if (label === 'A') revokeCalledForRace = true
          res.writeHead(200)
          res.end()
          return
        }
        res.writeHead(404)
        res.end()
      })

    const mockA = await makeMockAs('A')
    const mockB = await makeMockAs('B')
    mockAUrl = mockA.url
    mockBUrl = mockB.url

    try {
      // 1) PATCH destination origin between /oauth/start and /oauth/callback & /oauth/finish
      const created = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'oauth-origin-guard',
          name: 'OAuth Origin Guard',
          transport: 'streamable-http',
          url: `${mockAUrl}/mcp`,
          authType: 'oauth2',
        },
      })
      assert.equal(created.status, 201)
      const serverId = created.body.server.id as string

      const start1 = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/start`, {
        token: clientToken,
        body: {},
      })
      assert.equal(start1.status, 200, JSON.stringify(start1.body))
      const flowId1 = start1.body.flowId as string
      const state1 = new URL(start1.body.authorizationUrl).searchParams.get('state')!

      const patched = await env.http('PATCH', `/api/v1/mcp-servers/${serverId}`, {
        token: clientToken,
        body: { version: 1, url: `${mockBUrl}/mcp` },
      })
      assert.equal(patched.status, 200, JSON.stringify(patched.body))
      assert.equal(patched.body.server.authStatus, 'signed_out')

      const attemptRow = (
        await env.db.query<{ status: string; error: string | null }>(
          `SELECT status, error FROM mcp_oauth_attempts WHERE flow_id = $1`,
          [flowId1],
        )
      ).rows[0]!
      assert.equal(attemptRow.status, 'expired')
      assert.equal(attemptRow.error, 'destination_changed')

      const cb1 = await fetch(
        `${env.base}/api/v1/mcp-servers/oauth/callback?code=c1&state=${encodeURIComponent(state1)}&iss=${encodeURIComponent(mockAUrl)}`,
      )
      assert.equal(cb1.status, 400)
      const cb1Html = await cb1.text()
      assert.ok(cb1Html.includes('"ok":false'))

      const finish1 = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/finish`, {
        token: clientToken,
        body: {
          flowId: flowId1,
          callbackUrl: `?code=c1&state=${encodeURIComponent(state1)}&iss=${encodeURIComponent(mockAUrl)}`,
        },
      })
      assert.equal(finish1.status, 409)
      assert.equal(finish1.body.error.code, 'E_CONFLICT')
      assert.equal(tokenCalledForA, 0, 'token endpoint on origin A must never be called for expired attempt')

      const cred1 = (
        await env.db.query<{ oauth_tokens_enc: string | null }>(
          `SELECT oauth_tokens_enc FROM mcp_server_credentials WHERE server_id = $1`,
          [serverId],
        )
      ).rows[0]
      assert.equal(cred1?.oauth_tokens_enc ?? null, null)

      // 2) Concurrent PATCH racing during exchangeAuthorization: revokes orphaned token & preserves patched authStatus
      const created2 = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'oauth-origin-race',
          name: 'OAuth Origin Race',
          transport: 'streamable-http',
          url: `${mockAUrl}/mcp`,
          authType: 'oauth2',
        },
      })
      assert.equal(created2.status, 201)
      const serverId2 = created2.body.server.id as string

      const start2 = await env.http('POST', `/api/v1/mcp-servers/${serverId2}/oauth/start`, {
        token: clientToken,
        body: {},
      })
      assert.equal(start2.status, 200)
      const state2 = new URL(start2.body.authorizationUrl).searchParams.get('state')!

      racePatchFn = async () => {
        const racePatch = await env.http('PATCH', `/api/v1/mcp-servers/${serverId2}`, {
          token: clientToken,
          body: { version: 1, url: `${mockBUrl}/mcp` },
        })
        assert.equal(racePatch.status, 200)
      }

      const cb2 = await fetch(
        `${env.base}/api/v1/mcp-servers/oauth/callback?code=c2&state=${encodeURIComponent(state2)}&iss=${encodeURIComponent(mockAUrl)}`,
      )
      assert.equal(cb2.status, 400)
      const cb2Html = await cb2.text()
      assert.ok(cb2Html.includes('"ok":false'))

      await waitFor(() => revokeCalledForRace, 2000)

      const cred2 = (
        await env.db.query<{ oauth_tokens_enc: string | null }>(
          `SELECT oauth_tokens_enc FROM mcp_server_credentials WHERE server_id = $1`,
          [serverId2],
        )
      ).rows[0]
      assert.equal(cred2?.oauth_tokens_enc ?? null, null)

      const srv2After = await env.http('GET', `/api/v1/mcp-servers/${serverId2}`, { token: clientToken })
      assert.equal(srv2After.status, 200)
      assert.equal(srv2After.body.server.authStatus, 'signed_out', 'stale callback must not overwrite patched authStatus with error')
    } finally {
      await mockA.close()
      await mockB.close()
    }
  })

  test('rejects concurrent OAuth invalidations during /token exchange (enabled=false, signout, authConfig, superseding start)', async () => {
    let mockUrl = ''
    let dcrSeq = 0
    let tokenSeq = 0
    let raceHook: (() => Promise<void>) | undefined
    const revoked: Array<{ clientId: string | null; token: string; hint: string | null }> = []

    const mock = await startServer(async (req, res) => {
      const u = new URL(req.url ?? '/', mockUrl)
      if (u.pathname === '/mcp') {
        res.writeHead(401, { 'www-authenticate': 'Bearer' })
        res.end()
        return
      }
      if (u.pathname === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            issuer: mockUrl,
            authorization_endpoint: `${mockUrl}/authorize`,
            token_endpoint: `${mockUrl}/token`,
            registration_endpoint: `${mockUrl}/register`,
            revocation_endpoint: `${mockUrl}/revoke`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['none'],
            authorization_response_iss_parameter_supported: true,
          }),
        )
        return
      }
      if (u.pathname === '/register' && req.method === 'POST') {
        dcrSeq++
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            client_id: `race_cid_${dcrSeq}`,
            token_endpoint_auth_method: 'none',
            redirect_uris: body['redirect_uris'],
          }),
        )
        return
      }
      if (u.pathname === '/token' && req.method === 'POST') {
        tokenSeq++
        const seq = tokenSeq
        if (raceHook) {
          const fn = raceHook
          raceHook = undefined
          await fn()
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            access_token: `race_at_${seq}`,
            refresh_token: `race_rt_${seq}`,
            token_type: 'Bearer',
            expires_in: 3600,
          }),
        )
        return
      }
      if (u.pathname === '/revoke' && req.method === 'POST') {
        const form = new URLSearchParams(await readBody(req))
        revoked.push({
          clientId: form.get('client_id'),
          token: form.get('token') ?? '',
          hint: form.get('token_type_hint'),
        })
        res.writeHead(200)
        res.end()
        return
      }
      res.writeHead(404)
      res.end()
    })
    mockUrl = mock.url

    try {
      // Helper to create an OAuth server and start a flow
      const setupFlow = async (slug: string) => {
        const created = await env.http('POST', '/api/v1/mcp-servers', {
          token: clientToken,
          body: {
            slug,
            name: slug,
            transport: 'streamable-http',
            url: `${mockUrl}/mcp`,
            authType: 'oauth2',
          },
        })
        assert.equal(created.status, 201)
        const serverId = created.body.server.id as string
        const started = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/start`, {
          token: clientToken,
          body: {},
        })
        assert.equal(started.status, 200)
        const state = new URL(started.body.authorizationUrl).searchParams.get('state')!
        return { serverId, flowId: started.body.flowId as string, state }
      }

      // Case A: Concurrent PATCH { enabled: false } during /token exchange
      {
        revoked.length = 0
        const { serverId, flowId, state } = await setupFlow('oauth-race-disable')
        raceHook = async () => {
          const r = await env.http('PATCH', `/api/v1/mcp-servers/${serverId}`, {
            token: clientToken,
            body: { version: 1, enabled: false },
          })
          assert.equal(r.status, 200)
        }
        const cb = await fetch(
          `${env.base}/api/v1/mcp-servers/oauth/callback?code=cA&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(mockUrl)}`,
        )
        assert.equal(cb.status, 400)
        assert.ok((await cb.text()).includes('"ok":false'))
        await waitFor(() => revoked.length >= 2, 2000)

        const cred = (
          await env.db.query<{ oauth_tokens_enc: string | null }>(
            `SELECT oauth_tokens_enc FROM mcp_server_credentials WHERE server_id = $1`,
            [serverId],
          )
        ).rows[0]
        assert.equal(cred?.oauth_tokens_enc ?? null, null)
        const att = (
          await env.db.query<{ status: string; error: string | null }>(
            `SELECT status, error FROM mcp_oauth_attempts WHERE flow_id = $1`,
            [flowId],
          )
        ).rows[0]!
        assert.equal(att.status, 'expired')
        assert.equal(att.error, 'server_disabled')
        const srv = await env.http('GET', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
        assert.equal(srv.body.server.enabled, false)
        assert.equal(srv.body.server.authStatus, 'signed_out')
      }

      // Case B: Concurrent POST /oauth/signout during /token exchange (also via /oauth/finish -> 409)
      {
        revoked.length = 0
        const { serverId, flowId, state } = await setupFlow('oauth-race-signout')
        raceHook = async () => {
          const r = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/signout`, {
            token: clientToken,
            body: {},
          })
          assert.equal(r.status, 200)
        }
        const finish = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/finish`, {
          token: clientToken,
          body: {
            flowId,
            callbackUrl: `?code=cB&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(mockUrl)}`,
          },
        })
        assert.equal(finish.status, 409)
        assert.equal(finish.body.error.code, 'E_CONFLICT')
        await waitFor(() => revoked.length >= 2, 2000)

        const cred = (
          await env.db.query<{ oauth_tokens_enc: string | null }>(
            `SELECT oauth_tokens_enc FROM mcp_server_credentials WHERE server_id = $1`,
            [serverId],
          )
        ).rows[0]
        assert.equal(cred?.oauth_tokens_enc ?? null, null)
        const att = (
          await env.db.query<{ status: string; error: string | null }>(
            `SELECT status, error FROM mcp_oauth_attempts WHERE flow_id = $1`,
            [flowId],
          )
        ).rows[0]!
        assert.equal(att.status, 'expired')
        assert.equal(att.error, 'signed_out')
        const srv = await env.http('GET', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
        assert.equal(srv.body.server.authStatus, 'signed_out')
      }

      // Case C: Concurrent PATCH { authConfig } during /token exchange
      {
        revoked.length = 0
        const { serverId, flowId, state } = await setupFlow('oauth-race-authconfig')
        raceHook = async () => {
          const r = await env.http('PATCH', `/api/v1/mcp-servers/${serverId}`, {
            token: clientToken,
            body: { version: 1, authConfig: { scopes: ['other:scope'] } },
          })
          assert.equal(r.status, 200)
        }
        const cb = await fetch(
          `${env.base}/api/v1/mcp-servers/oauth/callback?code=cC&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(mockUrl)}`,
        )
        assert.equal(cb.status, 400)
        assert.ok((await cb.text()).includes('"ok":false'))
        await waitFor(() => revoked.length >= 2, 2000)

        const cred = (
          await env.db.query<{ oauth_tokens_enc: string | null }>(
            `SELECT oauth_tokens_enc FROM mcp_server_credentials WHERE server_id = $1`,
            [serverId],
          )
        ).rows[0]
        assert.equal(cred?.oauth_tokens_enc ?? null, null)
        const att = (
          await env.db.query<{ status: string; error: string | null }>(
            `SELECT status, error FROM mcp_oauth_attempts WHERE flow_id = $1`,
            [flowId],
          )
        ).rows[0]!
        assert.equal(att.status, 'expired')
        assert.equal(att.error, 'auth_config_changed')
        const srv = await env.http('GET', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
        assert.equal(srv.body.server.authStatus, 'signed_out')
      }

      // Case D: Concurrent superseding POST /oauth/start (Flow 2) during Flow 1's /token exchange
      {
        revoked.length = 0
        const { serverId, flowId: flow1, state: state1 } = await setupFlow('oauth-race-supersede')
        const cid1 = `race_cid_${dcrSeq}`
        let flow2 = ''
        let state2 = ''
        raceHook = async () => {
          // Use a distinct loopback origin so Flow 2 registers a new DCR client_id without any PATCH
          const start2 = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/start`, {
            token: clientToken,
            body: { origin: 'http://localhost:5173' },
          })
          assert.equal(start2.status, 200)
          flow2 = start2.body.flowId as string
          state2 = new URL(start2.body.authorizationUrl).searchParams.get('state')!
        }

        const cb1 = await fetch(
          `${env.base}/api/v1/mcp-servers/oauth/callback?code=cD1&state=${encodeURIComponent(state1)}&iss=${encodeURIComponent(mockUrl)}`,
        )
        assert.equal(cb1.status, 400)
        assert.ok((await cb1.text()).includes('"ok":false'))
        await waitFor(() => revoked.length >= 2, 2000)
        assert.ok(revoked.every((r) => r.clientId === cid1), 'orphaned Flow 1 tokens must be revoked with Flow 1 client_id')

        const credAfterCb1 = (
          await env.db.query<{ oauth_tokens_enc: string | null; oauth_meta_json: { client?: { client_id?: string } } }>(
            `SELECT oauth_tokens_enc, oauth_meta_json FROM mcp_server_credentials WHERE server_id = $1`,
            [serverId],
          )
        ).rows[0]!
        assert.equal(credAfterCb1.oauth_tokens_enc, null, 'Flow 1 tokens must NOT be stored')
        assert.equal(credAfterCb1.oauth_meta_json.client?.client_id, `race_cid_${dcrSeq}`, 'Flow 2 DCR client metadata must stay intact')

        const att1 = (
          await env.db.query<{ status: string; error: string | null }>(
            `SELECT status, error FROM mcp_oauth_attempts WHERE flow_id = $1`,
            [flow1],
          )
        ).rows[0]!
        assert.equal(att1.status, 'expired')
        assert.equal(att1.error, 'superseded')

        const att2 = (
          await env.db.query<{ status: string }>(
            `SELECT status FROM mcp_oauth_attempts WHERE flow_id = $1`,
            [flow2],
          )
        ).rows[0]!
        assert.equal(att2.status, 'pending')

        const srvMid = await env.http('GET', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
        assert.equal(srvMid.body.server.authStatus, 'authorizing', 'Flow 2 authorizing state must be preserved')

        // Flow 2 can now complete cleanly
        const cb2 = await fetch(
          `${env.base}/api/v1/mcp-servers/oauth/callback?code=cD2&state=${encodeURIComponent(state2)}&iss=${encodeURIComponent(mockUrl)}`,
        )
        assert.equal(cb2.status, 200)
        assert.ok((await cb2.text()).includes('"ok":true'))
        const srvDone = await env.http('GET', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
        assert.equal(srvDone.body.server.authStatus, 'authorized')
      }
    } finally {
      await mock.close()
    }
  })
})
