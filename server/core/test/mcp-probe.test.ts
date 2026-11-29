import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { makeEnv, TestDevice, openSse, stopShared, waitFor, type Env } from './helpers.ts'

async function readJsonBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : {}
}

async function startMockServer(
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

describe('MCP remote & stdio probing (POST /api/v1/mcp-servers/:id/test)', () => {
  let env: Env
  let clientToken: string

  before(async () => {
    env = await makeEnv()
    clientToken = (await env.pairDevice('probe-ui', 'client', 'full')).token
  })

  after(async () => {
    await env.close()
    await stopShared()
  })

  test('Streamable HTTP: initialize, 405 on GET, 404 session re-init, paginated tools/list, static auth, single-flight & version preserved', async () => {
    let initCalls = 0
    let sessionCounter = 0
    let activeSessionId: string | undefined
    let expireNextToolsList = true
    const seenAuthHeaders: string[] = []

    const mock = await startMockServer(async (req, res) => {
      if (req.headers['x-custom-secret']) {
        seenAuthHeaders.push(String(req.headers['x-custom-secret']))
      }
      if (req.method === 'GET') {
        res.writeHead(405, { Allow: 'POST' })
        res.end()
        return
      }
      if (req.method === 'DELETE') {
        res.writeHead(204)
        res.end()
        return
      }

      const body = await readJsonBody(req)
      if (body.method === 'initialize') {
        initCalls++
        // Delay slightly so two concurrent /test calls coalesce in-flight
        await new Promise((r) => setTimeout(r, 40))
        activeSessionId = `sess_${++sessionCounter}`
        res.writeHead(200, {
          'content-type': 'application/json',
          'mcp-session-id': activeSessionId,
        })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-streamable', version: '2.0.0' },
              instructions: 'Streamable instructions',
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
        const sid = req.headers['mcp-session-id']
        if (sid !== activeSessionId || expireNextToolsList) {
          expireNextToolsList = false
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'session expired' }))
          return
        }
        const cursor = body.params?.cursor
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': activeSessionId })
        if (!cursor) {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [{ name: 'search_docs', description: 'Search docs', inputSchema: { type: 'object' } }],
                nextCursor: 'p2',
              },
            }),
          )
        } else {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [{ name: 'create.item', description: 'Create item', inputSchema: { type: 'object' } }],
              },
            }),
          )
        }
      }
    })

    const sse = await openSse(`${env.base}/api/v1/client/events`, clientToken)
    try {
      const created = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'stream-srv',
          name: 'Streamable Mock',
          transport: 'streamable-http',
          url: `${mock.url}/mcp`,
          authType: 'api_key',
          authConfig: { apiKeyHeader: 'X-Custom-Secret', apiKeyPrefix: 'ak_' },
          credentials: { apiKey: { value: 'topsecret_99' } },
        },
      })
      assert.equal(created.status, 201)
      const serverId = created.body.server.id as string
      assert.equal(created.body.server.version, 1)

      // Fire 2 concurrent test requests -> single-flight coalesces them!
      const [r1, r2] = await Promise.all([
        env.http('POST', `/api/v1/mcp-servers/${serverId}/test`, { token: clientToken, body: {} }),
        env.http('POST', `/api/v1/mcp-servers/${serverId}/test`, { token: clientToken, body: {} }),
      ])

      assert.equal(r1.status, 200, JSON.stringify(r1.body))
      assert.equal(r2.status, 200, JSON.stringify(r2.body))
      assert.equal(r1.body.ok, true, JSON.stringify(r1.body))
      assert.equal(r2.body.ok, true, JSON.stringify(r2.body))

      // 1 initial initialize + 1 re-initialize after 404 = 2 (not 4 from two concurrent probes!)
      assert.equal(initCalls, 2)
      assert.ok(seenAuthHeaders.every((v) => v === 'ak_topsecret_99'))
      assert.equal(r1.body.server.connectionStatus, 'connected')
      assert.equal(r1.body.server.version, 1, 'test connection must NOT bump optimistic concurrency version')
      assert.equal(r1.body.server.serverInfo?.name, 'mock-streamable')
      assert.equal(r1.body.server.instructions, 'Streamable instructions')
      assert.equal(r1.body.server.cachedTools.length, 2)
      assert.equal(r1.body.server.cachedTools[0].publicName, 'mcp__stream-srv__search_docs')
      assert.ok(r1.body.server.cachedTools[1].publicName.startsWith('mcp__stream-srv__create_item_'))

      await waitFor(() =>
        sse.msgs.some((m) => m.type === 'mcp_changed' && m.serverId === serverId && m.action === 'tested'),
      )
    } finally {
      sse.abort()
      await mock.close()
    }
  })

  test('Streamable HTTP: blocks cross-origin 307 redirect without leaking credentials', async () => {
    let evilHit = false
    const evil = await startMockServer((_req, res) => {
      evilHit = true
      res.writeHead(200)
      res.end()
    })
    const redir = await startMockServer((_req, res) => {
      res.writeHead(307, { location: `${evil.url}/mcp` })
      res.end()
    })
    try {
      const created = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'redir-srv',
          name: 'Redirect Trap',
          transport: 'streamable-http',
          url: `${redir.url}/mcp`,
          authType: 'bearer',
          credentials: { bearerToken: { value: 'do-not-leak-bearer' } },
        },
      })
      assert.equal(created.status, 201)
      const serverId = created.body.server.id as string

      const res = await env.http('POST', `/api/v1/mcp-servers/${serverId}/test`, {
        token: clientToken,
        body: {},
      })
      assert.equal(res.status, 200)
      assert.equal(res.body.ok, false)
      assert.equal(res.body.server.connectionStatus, 'error')
      assert.equal(evilHit, false)
      assert.ok(!JSON.stringify(res.body).includes('do-not-leak-bearer'))
    } finally {
      await redir.close()
      await evil.close()
    }
  })

  test('Legacy SSE: supports relative event:endpoint and rejects cross-origin event:endpoint', async () => {
    let sseStream: ServerResponse | undefined
    const goodSse = await startMockServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write('event: endpoint\ndata: /messages?sid=good1\n\n')
        sseStream = res
        req.on('close', () => {
          sseStream = undefined
        })
        return
      }
      if (req.method === 'POST' && req.url?.startsWith('/messages')) {
        const body = await readJsonBody(req)
        res.writeHead(202)
        res.end()
        if (body.method === 'initialize') {
          sseStream?.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'legacy-sse-srv', version: '0.9.0' },
              },
            })}\n\n`,
          )
        } else if (body.method === 'tools/list') {
          sseStream?.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [{ name: 'legacy_tool', description: 'Legacy tool', inputSchema: { type: 'object' } }],
              },
            })}\n\n`,
          )
        }
      }
    })

    const evilSse = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: endpoint\ndata: http://evil.example:9999/messages\n\n')
      res.end()
    })

    try {
      const goodCreated = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'legacy-good',
          name: 'Legacy Good',
          transport: 'sse',
          url: `${goodSse.url}/sse`,
          authType: 'none',
        },
      })
      assert.equal(goodCreated.status, 201)
      const goodRes = await env.http('POST', `/api/v1/mcp-servers/${goodCreated.body.server.id}/test`, {
        token: clientToken,
        body: {},
      })
      assert.equal(goodRes.status, 200)
      assert.equal(goodRes.body.ok, true, JSON.stringify(goodRes.body))
      assert.equal(goodRes.body.server.connectionStatus, 'connected')
      assert.equal(goodRes.body.server.cachedTools.length, 1)
      assert.equal(goodRes.body.server.cachedTools[0].publicName, 'mcp__legacy-good__legacy_tool')

      const badCreated = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'legacy-evil',
          name: 'Legacy Evil',
          transport: 'sse',
          url: `${evilSse.url}/sse`,
          authType: 'none',
        },
      })
      const badRes = await env.http('POST', `/api/v1/mcp-servers/${badCreated.body.server.id}/test`, {
        token: clientToken,
        body: {},
      })
      assert.equal(badRes.status, 200)
      assert.equal(badRes.body.ok, false)
      assert.equal(badRes.body.server.connectionStatus, 'error')
    } finally {
      await goodSse.close()
      await evilSse.close()
    }
  })

  test('Stdio delegation via node.mcp.test handles offline, single device, and ambiguous devices', async () => {
    const created = await env.http('POST', '/api/v1/mcp-servers', {
      token: clientToken,
      body: {
        slug: 'stdio-delegated',
        name: 'Stdio Delegated',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem'],
        authType: 'none',
        credentials: { env: [{ key: 'FS_TOKEN', value: 'fs-secret-123' }] },
      },
    })
    assert.equal(created.status, 201)
    const serverId = created.body.server.id as string

    // 0 online devices -> 503 E_DEVICE_OFFLINE
    const offlineRes = await env.http('POST', `/api/v1/mcp-servers/${serverId}/test`, {
      token: clientToken,
      body: {},
    })
    assert.equal(offlineRes.status, 503)
    assert.equal(offlineRes.body.error.code, 'E_DEVICE_OFFLINE')

    const d1Pair = await env.pairDevice('host-1', 'device', 'full')
    const d1 = new TestDevice(env, d1Pair.token, 'host-1')
    d1.agents = [{ id: 'chief', kind: 'super', name: 'Anywhere', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } }]
    d1.handlers.set('node.mcp.test', (params) => {
      assert.equal(params.command, 'npx')
      assert.equal(params.env?.FS_TOKEN, 'fs-secret-123')
      return {
        ok: true,
        latencyMs: 12,
        serverInfo: { name: 'fs-mcp', version: '1.0.0' },
        protocolVersion: '2025-11-25',
        tools: [{ name: 'read_file', publicName: 'mcp__probe__read_file', description: 'Read file' }],
      }
    })
    await d1.connect()

    const d2Pair = await env.pairDevice('host-2', 'device', 'full')
    const d2 = new TestDevice(env, d2Pair.token, 'host-2')
    d2.agents = d1.agents
    await d2.connect()

    try {
      // 2 online super-hosting devices without deviceId -> 409 E_DEVICE_AMBIGUOUS
      const ambigRes = await env.http('POST', `/api/v1/mcp-servers/${serverId}/test`, {
        token: clientToken,
        body: {},
      })
      assert.equal(ambigRes.status, 409)
      assert.equal(ambigRes.body.error.code, 'E_DEVICE_AMBIGUOUS')

      // Explicit deviceId -> succeeds and normalizes publicName with server slug
      const okRes = await env.http('POST', `/api/v1/mcp-servers/${serverId}/test`, {
        token: clientToken,
        body: { deviceId: d1Pair.deviceId },
      })
      assert.equal(okRes.status, 200, JSON.stringify(okRes.body))
      assert.equal(okRes.body.ok, true)
      assert.equal(okRes.body.server.cachedTools[0].publicName, 'mcp__stdio-delegated__read_file')
      assert.equal(okRes.body.server.connectionStatus, 'connected')
    } finally {
      d1.close()
      d2.close()
      await waitFor(() => !env.hub.isOnline(d1Pair.deviceId) && !env.hub.isOnline(d2Pair.deviceId))
    }
  })
})
