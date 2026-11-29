import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { makeEnv, TestDevice, nodeHello, stopShared, waitFor, type Env } from './helpers.ts'
import { mintMcpRelayToken } from '../src/mcp/sync.ts'

const decl = (id: string, kind: string, name?: string) => ({
  ...(nodeHello().agents[0] as Record<string, unknown>),
  id,
  kind,
  ...(name ? { name } : {}),
})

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

describe('MCP Hub Streamable HTTP Relay (/api/v1/mcp/relay/:serverId)', () => {
  let env: Env
  let device: TestDevice
  let clientToken: string
  let chiefAgentToken: string

  before(async () => {
    env = await makeEnv()
    const devPair = await env.pairDevice('relay-host', 'device', 'full')
    device = new TestDevice(env, devPair.token, 'relay-host')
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

    clientToken = (await env.pairDevice('relay-ui', 'client', 'full')).token

    const pc = await env.auth.createPairingCode(
      { kind: 'admin' },
      { role: 'client', scope: 'read', agent: true, agentId: 'chief' },
    )
    const paired = await env.auth.pair(
      {
        protocolVersions: ['1.0'],
        pairingCode: pc.pairingCode,
        device: {
          id: 'chief-agent-dev',
          name: 'chief-agent',
          platform: 'linux',
          os: { name: 'linux' },
          app: { name: 'test', version: '0' },
        },
        client: { kind: 'node', version: '0' },
      },
      '127.0.0.1',
    )
    chiefAgentToken = paired.deviceToken
  })

  after(async () => {
    device.close()
    await env.close()
    await stopShared()
  })

  test('enforces agent eligibility, binding, allowedTools filtering, static auth, 403 masking, and abort cancellation', async () => {
    const upstreamCalls: Array<{ method: string; tool?: string }> = []
    const cancelledRequestIds: Array<string | number> = []
    let rejectNextStatic = false

    const upstream = await startServer(async (req, res) => {
      if (rejectNextStatic) {
        rejectNextStatic = false
        res.writeHead(401, { 'www-authenticate': 'Bearer realm="upstream"' })
        res.end()
        return
      }
      assert.equal(req.headers.authorization, 'Bearer upstream-secret-bearer')
      const body = JSON.parse(await readBody(req)) as any
      upstreamCalls.push({ method: body.method, ...(body.params?.name ? { tool: body.params.name } : {}) })

      if (body.method === 'notifications/cancelled') {
        cancelledRequestIds.push(body.params?.requestId)
        res.writeHead(202)
        res.end()
        return
      }
      if (body.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'up-sess-1' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'relay-up', version: '1.0' },
            },
          }),
        )
        return
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'up-sess-1' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                { name: 'read_notes', inputSchema: { type: 'object' } },
                { name: 'delete_notes', inputSchema: { type: 'object' } },
              ],
            },
          }),
        )
        return
      }
      if (body.method === 'tools/call') {
        if (body.params?.name === 'slow_tool') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'up-sess-1' })
          res.write(': working\n\n')
          // Wait until aborted
          setTimeout(() => {
            if (!res.writableEnded) res.end()
          }, 5_000).unref()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'up-sess-1' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: `ran:${body.params?.name}` }] },
          }),
        )
      }
    })

    try {
      const created = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'relay-static',
          name: 'Relay Static',
          transport: 'streamable-http',
          url: `${upstream.url}/mcp`,
          authType: 'bearer',
          credentials: { bearerToken: { value: 'upstream-secret-bearer' } },
        },
      })
      assert.equal(created.status, 201)
      const serverId = created.body.server.id as string

      // Bind ONLY to chief (with allowedTools: ['read_notes', 'slow_tool']), NOT bot-user-1
      const bindChief = await env.http('PUT', `/api/v1/mcp-servers/${serverId}/bindings/chief`, {
        token: clientToken,
        body: { enabled: true, allowedTools: ['read_notes', 'slow_tool'] },
      })
      assert.equal(bindChief.status, 200)

      // Built-in workers, cli, and unbound bot-user-1 must receive 403!
      for (const badAgent of ['ag_monitor', 'ag_reporter', '监控员', '报告员', 'bot-fake-mon', 'agent-cli-1', 'bot-user-1']) {
        const tok = mintMcpRelayToken(env.core.sources.service.vault, { agentId: badAgent })
        const r = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        })
        assert.equal(r.status, 403, `expected 403 for ${badAgent}, got ${r.status}`)
      }

      // Tampered relay token -> 401
      const badTokRes = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'POST',
        headers: { authorization: 'Bearer aar_invalid.sig', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      assert.equal(badTokRes.status, 401)

      // Valid agent_scope token for chief -> tools/list filtered to allowedTools!
      const listRes = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${chiefAgentToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' }),
      })
      assert.equal(listRes.status, 200)
      const listJson = (await listRes.json()) as any
      assert.deepEqual(
        listJson.result.tools.map((t: { name: string }) => t.name),
        ['read_notes'],
      )

      // Disallowed tools/call must be blocked BEFORE reaching upstream!
      const prevCallCount = upstreamCalls.length
      const disallowedRes = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${chiefAgentToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'delete_notes', arguments: {} },
        }),
      })
      assert.equal(disallowedRes.status, 200)
      const disallowedJson = (await disallowedRes.json()) as any
      assert.equal(disallowedJson.error.code, -32003)
      assert.equal(upstreamCalls.length, prevCallCount, 'disallowed tools/call must NEVER reach upstream')

      // Allowed tools/call via anyAuth + X-Anywhere-Agent-Id works!
      const allowedRes = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${clientToken}`,
          'x-anywhere-agent-id': 'chief',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: { name: 'read_notes', arguments: {} },
        }),
      })
      assert.equal(allowedRes.status, 200)
      const allowedJson = (await allowedRes.json()) as any
      assert.equal(allowedJson.result.content[0].text, 'ran:read_notes')

      // Static upstream 401 -> maps to 403 and strips www-authenticate
      rejectNextStatic = true
      const static401Res = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${chiefAgentToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/list' }),
      })
      assert.equal(static401Res.status, 403)
      assert.equal(static401Res.headers.get('www-authenticate'), null)

      // Client abort on in-flight tools/call sends notifications/cancelled upstream
      const ac = new AbortController()
      const abortReq = fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${chiefAgentToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'slow_tool', arguments: {} },
        }),
        signal: ac.signal,
      }).catch(() => undefined)

      await waitFor(() => upstreamCalls.some((c) => c.tool === 'slow_tool'), 2000)
      ac.abort()
      await abortReq
      await waitFor(() => cancelledRequestIds.includes(99), 2000)
    } finally {
      await upstream.close()
    }
  })

  test('bridges legacy SSE upstream transparently as Streamable HTTP with allowedTools guard', async () => {
    let sseRes: ServerResponse | undefined
    const sseUpstream = await startServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write('event: endpoint\ndata: /post-msg?s=1\n\n')
        sseRes = res
        req.on('close', () => {
          sseRes = undefined
        })
        return
      }
      if (req.method === 'POST' && req.url?.startsWith('/post-msg')) {
        const body = JSON.parse(await readBody(req)) as any
        res.writeHead(202)
        res.end()
        if (body.method === 'initialize') {
          sseRes?.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'sse-up' } },
            })}\n\n`,
          )
        } else if (body.method === 'tools/list') {
          sseRes?.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { tools: [{ name: 'ok_tool' }, { name: 'secret_tool' }] },
            })}\n\n`,
          )
        } else if (body.method === 'tools/call') {
          sseRes?.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { content: [{ type: 'text', text: `sse:${body.params?.name}` }] },
            })}\n\n`,
          )
        }
      }
    })

    try {
      const created = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'relay-sse',
          name: 'Relay SSE',
          transport: 'sse',
          url: `${sseUpstream.url}/sse`,
          authType: 'none',
        },
      })
      const serverId = created.body.server.id as string
      await env.http('PUT', `/api/v1/mcp-servers/${serverId}/bindings/bot-user-1`, {
        token: clientToken,
        body: { enabled: true, allowedTools: ['ok_tool'] },
      })

      const botRelayToken = mintMcpRelayToken(env.core.sources.service.vault, { agentId: 'bot-user-1' })

      // 1) Streamable HTTP initialize -> opens upstream GET /sse & returns Hub Mcp-Session-Id
      const initRes = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${botRelayToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
        }),
      })
      assert.equal(initRes.status, 200)
      const sessionId = initRes.headers.get('mcp-session-id')
      assert.ok(sessionId)

      // 2) tools/list filtered by allowedTools
      const listRes = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${botRelayToken}`,
          'content-type': 'application/json',
          'mcp-session-id': sessionId!,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      })
      assert.equal(listRes.status, 200)
      const listJson = (await listRes.json()) as any
      assert.deepEqual(
        listJson.result.tools.map((t: { name: string }) => t.name),
        ['ok_tool'],
      )

      // 3) tools/call allowed succeeds, disallowed blocked
      const callOk = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${botRelayToken}`,
          'content-type': 'application/json',
          'mcp-session-id': sessionId!,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ok_tool' } }),
      })
      assert.equal(callOk.status, 200)
      assert.equal(((await callOk.json()) as any).result.content[0].text, 'sse:ok_tool')

      const callBad = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${botRelayToken}`,
          'content-type': 'application/json',
          'mcp-session-id': sessionId!,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'secret_tool' } }),
      })
      assert.equal(callBad.status, 200)
      assert.equal(((await callBad.json()) as any).error.code, -32003)

      // 4) DELETE closes bridge -> subsequent POST returns 404
      const delRes = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${botRelayToken}`, 'mcp-session-id': sessionId! },
      })
      assert.equal(delRes.status, 200)

      const staleRes = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${botRelayToken}`,
          'content-type': 'application/json',
          'mcp-session-id': sessionId!,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list' }),
      })
      assert.equal(staleRes.status, 404)
    } finally {
      await sseUpstream.close()
    }
  })

  test('OAuth2 relay: -32001 when signed out, 1x 401 refresh preserves Mcp-Session-Id, signout returns 404 on stale session', async () => {
    let activeToken = 'oauth_tok_1'
    let mockUrl = ''
    const mock = await startServer(async (req, res) => {
      const u = new URL(req.url ?? '/', mockUrl)
      if (u.pathname === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            issuer: mockUrl,
            authorization_endpoint: `${mockUrl}/authorize`,
            token_endpoint: `${mockUrl}/token`,
            registration_endpoint: `${mockUrl}/register`,
            response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'],
          }),
        )
        return
      }
      if (u.pathname === '/register') {
        const regBody = JSON.parse(await readBody(req)) as Record<string, unknown>
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            client_id: 'cid_r',
            token_endpoint_auth_method: 'none',
            redirect_uris: regBody['redirect_uris'],
          }),
        )
        return
      }
      if (u.pathname === '/token') {
        const form = new URLSearchParams(await readBody(req))
        if (form.get('grant_type') === 'refresh_token') {
          activeToken = 'oauth_tok_2'
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            access_token: activeToken,
            refresh_token: 'rt_relay_1',
            token_type: 'Bearer',
            expires_in: 3600,
          }),
        )
        return
      }
      if (u.pathname === '/mcp') {
        if (req.headers.authorization !== `Bearer ${activeToken}`) {
          res.writeHead(401, { 'www-authenticate': 'Bearer' })
          res.end()
          return
        }
        const body = JSON.parse(await readBody(req)) as any
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'up-oa-1' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: body.method === 'initialize'
              ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'oa' } }
              : { tools: [{ name: 'oa_tool' }] },
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    mockUrl = mock.url

    try {
      const created = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'relay-oauth',
          name: 'Relay OAuth',
          transport: 'streamable-http',
          url: `${mockUrl}/mcp`,
          authType: 'oauth2',
        },
      })
      const serverId = created.body.server.id as string
      await env.http('PUT', `/api/v1/mcp-servers/${serverId}/bindings/chief`, {
        token: clientToken,
        body: { enabled: true },
      })

      // Signed out -> JSON-RPC -32001
      const unauthCall = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${chiefAgentToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      assert.equal(unauthCall.status, 200)
      const unauthJson = (await unauthCall.json()) as any
      assert.equal(unauthJson.error.code, -32001)
      assert.equal(unauthJson.error.data.code, 'auth_required')

      // Complete OAuth
      const start = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/start`, {
        token: clientToken,
        body: { mode: 'manual' },
      })
      assert.equal(start.status, 200, JSON.stringify(start.body))
      const state = new URL(start.body.authorizationUrl).searchParams.get('state')!
      await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/finish`, {
        token: clientToken,
        body: { flowId: start.body.flowId, callbackUrl: `?code=c1&state=${encodeURIComponent(state)}` },
      })

      // Initialize session -> gets Mcp-Session-Id
      const initRes = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${chiefAgentToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize' }),
      })
      assert.equal(initRes.status, 200)
      const mcpSessionId = initRes.headers.get('mcp-session-id')!
      assert.equal(mcpSessionId, 'up-oa-1')

      // Simulate upstream token rotation -> upstream returns 401 -> relay refreshes once & keeps Mcp-Session-Id valid!
      activeToken = 'oauth_tok_2'
      const refreshedCall = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${chiefAgentToken}`,
          'content-type': 'application/json',
          'mcp-session-id': mcpSessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
      })
      assert.equal(refreshedCall.status, 200)
      const refreshedJson = (await refreshedCall.json()) as any
      assert.equal(refreshedJson.result.tools[0].name, 'oa_tool')

      // Sign out -> bumps grant_version -> existing Mcp-Session-Id returns 404!
      await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/signout`, {
        token: clientToken,
        body: {},
      })
      const afterSignoutSession = await fetch(`${env.base}/api/v1/mcp/relay/${serverId}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${chiefAgentToken}`,
          'content-type': 'application/json',
          'mcp-session-id': mcpSessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
      })
      assert.equal(afterSignoutSession.status, 404)
    } finally {
      await mock.close()
    }
  })

  test('merges -32003 errors for disallowed batch tools/call on text/event-stream and 202 upstreams, and forwards api_key/custom headers on notifications/cancelled', async () => {
    const upstreamSeenMethods: string[] = []
    const upstreamSeenTools: string[] = []
    const cancelledAuthLogs: Array<{ kind: string; headerVal?: string | undefined; requestId: unknown }> = []

    const sseBatchUpstream = await startServer(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as any
      const items = Array.isArray(body) ? body : [body]
      for (const item of items) {
        if (item?.method) upstreamSeenMethods.push(item.method)
        if (item?.method === 'tools/call' && item?.params?.name) {
          upstreamSeenTools.push(item.params.name)
        }
      }
      if (items.some((i: any) => i.method === 'tools/call')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: 12,
            result: { content: [{ type: 'text', text: 'called:read_notes' }] },
          })}\n\n`,
        )
        res.end()
        return
      }
      res.writeHead(202)
      res.end()
    })

    const apiKeyUpstream = await startServer(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as any
      if (body.method === 'notifications/cancelled') {
        cancelledAuthLogs.push({
          kind: 'api_key',
          headerVal: req.headers['x-search-key'] as string | undefined,
          requestId: body.params?.requestId,
        })
        res.writeHead(202)
        res.end()
        return
      }
      if (body.method === 'tools/call' && body.params?.name === 'slow_tool') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(': keepalive\n\n')
        req.on('close', () => {
          if (!res.writableEnded) res.end()
        })
        return
      }
      res.writeHead(202)
      res.end()
    })

    const headersUpstream = await startServer(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as any
      if (body.method === 'notifications/cancelled') {
        cancelledAuthLogs.push({
          kind: 'headers',
          headerVal: req.headers['x-tenant-auth'] as string | undefined,
          requestId: body.params?.requestId,
        })
        res.writeHead(202)
        res.end()
        return
      }
      if (body.method === 'tools/call' && body.params?.name === 'slow_tool') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(': keepalive\n\n')
        req.on('close', () => {
          if (!res.writableEnded) res.end()
        })
        return
      }
      res.writeHead(202)
      res.end()
    })

    try {
      const srvBatch = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'relay-batch-sse',
          name: 'Relay Batch SSE',
          transport: 'streamable-http',
          url: `${sseBatchUpstream.url}/mcp`,
          authType: 'none',
        },
      })
      assert.equal(srvBatch.status, 201)
      const batchId = srvBatch.body.server.id as string
      await env.http('PUT', `/api/v1/mcp-servers/${batchId}/bindings/chief`, {
        token: clientToken,
        body: { enabled: true, allowedTools: ['read_notes'] },
      })

      // 1) Mixed batch [allowed, disallowed] over text/event-stream upstream must emit both result and -32003 SSE frame
      const sseRes = await fetch(`${env.base}/api/v1/mcp/relay/${batchId}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${chiefAgentToken}`, 'content-type': 'application/json' },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'read_notes', arguments: {} } },
          { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'delete_notes', arguments: {} } },
        ]),
      })
      assert.equal(sseRes.status, 200)
      assert.ok((sseRes.headers.get('content-type') ?? '').includes('text/event-stream'))
      const sseText = await sseRes.text()
      const sseEvents = sseText
        .split(/\r?\n\r?\n/)
        .map((blk) => blk.split(/\r?\n/).find((l) => l.startsWith('data:'))?.slice(5).trim())
        .filter((d): d is string => Boolean(d))
        .map((d) => JSON.parse(d) as Record<string, any>)
      assert.ok(sseEvents.some((e) => e.id === 12 && e.result?.content?.[0]?.text === 'called:read_notes'))
      assert.ok(sseEvents.some((e) => e.id === 13 && e.error?.code === -32003))
      assert.deepEqual(upstreamSeenTools, ['read_notes'])

      // 2) Mixed batch [disallowed, notification] where upstream returns 202 must return 200 JSON with -32003
      const mixed202Res = await fetch(`${env.base}/api/v1/mcp/relay/${batchId}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${chiefAgentToken}`, 'content-type': 'application/json' },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'delete_notes', arguments: {} } },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
        ]),
      })
      assert.equal(mixed202Res.status, 200)
      assert.ok((mixed202Res.headers.get('content-type') ?? '').includes('application/json'))
      const mixed202Json = (await mixed202Res.json()) as Array<Record<string, any>>
      assert.equal(mixed202Json.length, 1)
      assert.equal(mixed202Json[0]?.id, 21)
      assert.equal(mixed202Json[0]?.error?.code, -32003)
      assert.ok(upstreamSeenMethods.includes('notifications/initialized'))

      // 3) notifications/cancelled forwards api_key and custom headers
      const apiKeySrv = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'relay-cancel-apikey',
          name: 'Relay Cancel ApiKey',
          transport: 'streamable-http',
          url: `${apiKeyUpstream.url}/mcp`,
          authType: 'api_key',
          authConfig: { apiKeyHeader: 'X-Search-Key', apiKeyPrefix: 'Key ' },
          credentials: { apiKey: { value: 'ak_secret_99' } },
        },
      })
      assert.equal(apiKeySrv.status, 201)
      const apiKeyId = apiKeySrv.body.server.id as string
      await env.http('PUT', `/api/v1/mcp-servers/${apiKeyId}/bindings/chief`, {
        token: clientToken,
        body: { enabled: true },
      })

      const ac1 = new AbortController()
      const slow1 = await fetch(`${env.base}/api/v1/mcp/relay/${apiKeyId}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${chiefAgentToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'c-ak', method: 'tools/call', params: { name: 'slow_tool' } }),
        signal: ac1.signal,
      })
      const r1 = slow1.body!.getReader()
      await r1.read()
      ac1.abort()
      await r1.cancel().catch(() => undefined)
      await waitFor(() => cancelledAuthLogs.some((l) => l.kind === 'api_key'), 3000)
      const akLog = cancelledAuthLogs.find((l) => l.kind === 'api_key')!
      assert.equal(akLog.headerVal, 'Key ak_secret_99')
      assert.equal(akLog.requestId, 'c-ak')

      const hdrSrv = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'relay-cancel-headers',
          name: 'Relay Cancel Headers',
          transport: 'streamable-http',
          url: `${headersUpstream.url}/mcp`,
          authType: 'headers',
          credentials: { headers: [{ key: 'X-Tenant-Auth', value: 'secret-t' }] },
        },
      })
      assert.equal(hdrSrv.status, 201)
      const hdrId = hdrSrv.body.server.id as string
      await env.http('PUT', `/api/v1/mcp-servers/${hdrId}/bindings/chief`, {
        token: clientToken,
        body: { enabled: true },
      })

      const ac2 = new AbortController()
      const slow2 = await fetch(`${env.base}/api/v1/mcp/relay/${hdrId}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${chiefAgentToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'c-hdr', method: 'tools/call', params: { name: 'slow_tool' } }),
        signal: ac2.signal,
      })
      const r2 = slow2.body!.getReader()
      await r2.read()
      ac2.abort()
      await r2.cancel().catch(() => undefined)
      await waitFor(() => cancelledAuthLogs.some((l) => l.kind === 'headers'), 3000)
      const hdrLog = cancelledAuthLogs.find((l) => l.kind === 'headers')!
      assert.equal(hdrLog.headerVal, 'secret-t')
      assert.equal(hdrLog.requestId, 'c-hdr')
    } finally {
      await sseBatchUpstream.close()
      await apiKeyUpstream.close()
      await headersUpstream.close()
    }
  })
})
