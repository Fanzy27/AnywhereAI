import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { McpServerViewSchema } from '@anywhereai/protocol'
import { probeRemoteMcpServer } from '../src/mcp/client.ts'
import { mintMcpRelayToken } from '../src/mcp/sync.ts'
import { makeEnv, TestDevice, nodeHello, openSse, stopShared, waitFor, type Env } from './helpers.ts'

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
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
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
    port,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

describe('QA MCP Transports, Probe, Relay & Live Sync Edge Cases', () => {
  let env: Env
  let device: TestDevice
  let devPair: { deviceId: string; token: string }
  let clientToken: string

  before(async () => {
    env = await makeEnv()
    devPair = await env.pairDevice('qa-mcp-host', 'device', 'full')
    device = new TestDevice(env, devPair.token, 'qa-mcp-host')
    device.agents = [
      decl('chief', 'super', 'Anywhere'),
      decl('bot-qa-1', 'server-bot', 'QA Bot'),
    ]
    await device.connect()
    clientToken = (await env.pairDevice('qa-mcp-ui', 'client', 'full')).token
  })

  after(async () => {
    device.close()
    await env.close()
    await stopShared()
  })

  test('RemoteMcpSession.close() caps hanging DELETE terminateSession() after tools/list timeout', async () => {
    let deleteStarted = false
    const openResponses: ServerResponse[] = []
    const hangingSrv = await startServer(async (req, res) => {
      if (req.method === 'GET') {
        res.writeHead(405)
        res.end()
        return
      }
      if (req.method === 'DELETE') {
        deleteStarted = true
        openResponses.push(res)
        // Hang DELETE forever until closed
        return
      }
      const body = JSON.parse(await readBody(req)) as any
      if (body.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'hang-sid-1' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'hanging-srv', version: '1.0' },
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
        openResponses.push(res)
        // Hang tools/list forever
      }
    })

    try {
      const t0 = Date.now()
      await assert.rejects(() =>
        probeRemoteMcpServer({
          transport: 'streamable-http',
          url: `${hangingSrv.url}/mcp`,
          timeoutMs: 1_200,
        }),
      )
      const elapsed = Date.now() - t0
      assert.equal(deleteStarted, true)
      // Uncapped terminateSession() would wait another full 1,200ms (~2,400ms total); capped close must return well under 2,100ms
      assert.ok(elapsed < 2_100, `probe timeout + close must cap hanging terminateSession (took ${elapsed}ms)`)
    } finally {
      for (const r of openResponses) {
        if (!r.writableEnded) r.destroy()
      }
      await hangingSrv.close()
    }
  })

  test('probe bounds oversized description/instructions/serverInfo/inputSchema to satisfy McpServerViewSchema and rejects invalid JSON-RPC', async () => {
    let badMode = false
    const mockSrv = await startServer(async (req, res) => {
      if (req.method === 'GET') {
        res.writeHead(405)
        res.end()
        return
      }
      if (req.method === 'DELETE') {
        res.writeHead(204)
        res.end()
        return
      }
      if (badMode) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('<html>not json-rpc</html>')
        return
      }
      const body = JSON.parse(await readBody(req)) as any
      if (body.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'big-1' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'N'.repeat(450), version: 'V'.repeat(200), title: 'T'.repeat(450) },
              instructions: 'I'.repeat(120_000),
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
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'big-1' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'giant_tool',
                  description: 'D'.repeat(20_000),
                  inputSchema: { type: 'object', properties: { huge: { type: 'string', description: 'X'.repeat(90_000) } } },
                },
              ],
            },
          }),
        )
      }
    })

    const created = await env.http('POST', '/api/v1/mcp-servers', {
      token: clientToken,
      body: {
        slug: 'qa-oversized',
        name: 'Oversized Mock',
        transport: 'streamable-http',
        url: `${mockSrv.url}/mcp`,
        authType: 'none',
      },
    })
    assert.equal(created.status, 201)
    const serverId = created.body.server.id as string

    try {
      const okRes = await env.http('POST', `/api/v1/mcp-servers/${serverId}/test`, { token: clientToken, body: {} })
      assert.equal(okRes.status, 200)
      assert.equal(okRes.body.ok, true, JSON.stringify(okRes.body))
      const viewCheck = McpServerViewSchema.safeParse(okRes.body.server)
      assert.equal(viewCheck.success, true, `probed server must satisfy McpServerViewSchema: ${JSON.stringify(viewCheck)}`)
      const schemaLen = JSON.stringify(okRes.body.server.cachedTools[0].inputSchema ?? {}).length
      assert.ok(schemaLen <= 32_768, `oversized tool inputSchema must be bounded (got ${schemaLen})`)

      // Invalid JSON-RPC response marks connectionStatus=error cleanly
      badMode = true
      const badRes = await env.http('POST', `/api/v1/mcp-servers/${serverId}/test`, { token: clientToken, body: {} })
      assert.equal(badRes.status, 200)
      assert.equal(badRes.body.ok, false)
      assert.equal(badRes.body.server.connectionStatus, 'error')
    } finally {
      await env.http('DELETE', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
      await mockSrv.close()
    }
  })

  test('probe does not get stuck in connecting on corrupt ciphertext and does not emit ghost tested SSE if deleted mid-probe', async () => {
    let releaseProbe!: () => void
    const gate = new Promise<void>((r) => { releaseProbe = r })
    let hit = false
    const slowSrv = await startServer(async (req, res) => {
      if (req.method === 'GET') { res.writeHead(405); res.end(); return }
      hit = true
      await gate
      res.writeHead(500)
      res.end('fail')
    })

    const created1 = await env.http('POST', '/api/v1/mcp-servers', {
      token: clientToken,
      body: {
        slug: 'qa-corrupt-cred',
        name: 'Corrupt Cred',
        transport: 'streamable-http',
        url: `${slowSrv.url}/mcp`,
        authType: 'bearer',
        credentials: { bearerToken: { value: 'valid_tok' } },
      },
    })
    const id1 = created1.body.server.id as string

    const created2 = await env.http('POST', '/api/v1/mcp-servers', {
      token: clientToken,
      body: {
        slug: 'qa-delete-mid-probe',
        name: 'Delete Mid Probe',
        transport: 'streamable-http',
        url: `${slowSrv.url}/mcp`,
        authType: 'none',
      },
    })
    const id2 = created2.body.server.id as string
    const sse = await openSse(`${env.base}/api/v1/client/events`, clientToken)

    try {
      // Corrupt secrets_enc directly in DB
      await env.db.query(`UPDATE mcp_server_credentials SET secrets_enc = 'v1:corrupted_base64_data' WHERE server_id = $1`, [id1])
      const rCorrupt = await env.http('POST', `/api/v1/mcp-servers/${id1}/test`, { token: clientToken, body: {} })
      assert.equal(rCorrupt.status, 500)
      const row1 = (await env.db.query<{ connection_status: string }>(`SELECT connection_status FROM mcp_servers WHERE id = $1`, [id1])).rows[0]
      assert.notEqual(row1?.connection_status, 'connecting', 'connection_status must NOT remain stuck at connecting after decrypt error')

      // Start probe on id2, delete id2 mid-flight, then release probe -> must NOT emit tested event
      const probePromise = env.http('POST', `/api/v1/mcp-servers/${id2}/test`, { token: clientToken, body: {} })
      await waitFor(() => hit, 2_000)
      const del = await env.http('DELETE', `/api/v1/mcp-servers/${id2}`, { token: clientToken })
      assert.equal(del.status, 200)
      releaseProbe()
      const probeRes = await probePromise
      assert.equal(probeRes.status, 404)
      await new Promise((r) => setTimeout(r, 60))
      const ghostTested = sse.msgs.filter((m) => m.type === 'mcp_changed' && m.serverId === id2 && m.action === 'tested')
      assert.equal(ghostTested.length, 0, 'deleted server must NOT emit ghost mcp_changed tested event')
    } finally {
      sse.abort()
      await env.http('DELETE', `/api/v1/mcp-servers/${id1}`, { token: clientToken }).catch(() => undefined)
      await slowSrv.close()
    }
  })

  test('Legacy SSE relay: client abort settles cleanly (no hung promise), concurrent out-of-order calls work, empty 202 JSON waits for SSE, embedded-cred endpoint rejected, and stale bridge closes immediately', async () => {
    let sseStream: ServerResponse | undefined
    let sseOpenCount = 0
    let sseClosedCount = 0
    const cancelledIds: Array<string | number> = []
    let sendCredEndpoint = false

    const sseUpstream = await startServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/sse') {
        sseOpenCount++
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        if (sendCredEndpoint) {
          res.write(`event: endpoint\ndata: http://user:pass@127.0.0.1:${sseUpstream.port}/msg\n\n`)
          res.end()
          return
        }
        res.write('event: endpoint\ndata: /msg?s=qa1\n\n')
        sseStream = res
        req.on('close', () => {
          sseClosedCount++
          if (sseStream === res) sseStream = undefined
        })
        return
      }
      if (req.method === 'POST' && req.url?.startsWith('/msg')) {
        const body = JSON.parse(await readBody(req)) as any
        if (body.method === 'notifications/cancelled') {
          cancelledIds.push(body.params?.requestId)
          res.writeHead(202)
          res.end()
          return
        }
        if (body.method === 'initialize') {
          // Return 202 with Content-Type: application/json and EMPTY body — response arrives over SSE!
          res.writeHead(202, { 'content-type': 'application/json' })
          res.end('')
          setTimeout(() => {
            sseStream?.write(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'qa-sse', version: '1.0' } },
              })}\n\n`,
            )
          }, 15)
          return
        }
        if (body.method === 'tools/call') {
          res.writeHead(202)
          res.end()
          const name = body.params?.name
          if (name === 'hang_tool') {
            // Never responds; client will abort
            return
          }
          // Delay inversely to id so responses return out of order
          const delay = name === 'slow_ok' ? 60 : 10
          setTimeout(() => {
            sseStream?.write(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { content: [{ type: 'text', text: `res:${name}:${body.id}` }] },
              })}\n\n`,
            )
          }, delay)
          return
        }
        res.writeHead(202)
        res.end()
      }
    })

    const created = await env.http('POST', '/api/v1/mcp-servers', {
      token: clientToken,
      body: {
        slug: 'qa-sse-relay',
        name: 'QA SSE Relay',
        transport: 'sse',
        url: `${sseUpstream.url}/sse`,
        authType: 'bearer',
        credentials: { bearerToken: { value: 'sse_tok_1' } },
      },
    })
    assert.equal(created.status, 201)
    const serverId = created.body.server.id as string
    await env.http('PUT', `/api/v1/mcp-servers/${serverId}/bindings/chief`, {
      token: clientToken,
      body: { enabled: true },
    })

    const relayTok = mintMcpRelayToken(env.core.sources.service.vault, { agentId: 'chief' })
    const relayUrl = `${env.base}/api/v1/mcp/relay/${serverId}`

    try {
      // 1) Embedded credentials in event: endpoint rejected cleanly with 502
      sendCredEndpoint = true
      const credRes = await fetch(relayUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${relayTok}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      assert.equal(credRes.status, 502)
      sendCredEndpoint = false

      // 2) Initialize works even when upstream POST responds 202 with Content-Type: application/json and empty body!
      const initRes = await fetch(relayUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${relayTok}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      assert.equal(initRes.status, 200)
      const sid = initRes.headers.get('mcp-session-id')!
      assert.ok(sid)
      const initJson = (await initRes.json()) as any
      assert.equal(initJson.result?.serverInfo?.name, 'qa-sse', 'empty 202 application/json must wait for async SSE response')

      // 3) 4 concurrent out-of-order tool calls over the same SSE bridge all resolve accurately
      const calls = await Promise.all([
        fetch(relayUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${relayTok}`, 'content-type': 'application/json', 'mcp-session-id': sid },
          body: JSON.stringify({ jsonrpc: '2.0', id: 'c1', method: 'tools/call', params: { name: 'slow_ok', arguments: {} } }),
        }).then((r) => r.json()),
        fetch(relayUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${relayTok}`, 'content-type': 'application/json', 'mcp-session-id': sid },
          body: JSON.stringify({ jsonrpc: '2.0', id: 'c2', method: 'tools/call', params: { name: 'fast_ok', arguments: {} } }),
        }).then((r) => r.json()),
        fetch(relayUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${relayTok}`, 'content-type': 'application/json', 'mcp-session-id': sid },
          body: JSON.stringify({ jsonrpc: '2.0', id: 'c3', method: 'tools/call', params: { name: 'slow_ok', arguments: {} } }),
        }).then((r) => r.json()),
        fetch(relayUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${relayTok}`, 'content-type': 'application/json', 'mcp-session-id': sid },
          body: JSON.stringify({ jsonrpc: '2.0', id: 'c4', method: 'tools/call', params: { name: 'fast_ok', arguments: {} } }),
        }).then((r) => r.json()),
      ])
      assert.equal((calls[0] as any).result.content[0].text, 'res:slow_ok:c1')
      assert.equal((calls[1] as any).result.content[0].text, 'res:fast_ok:c2')
      assert.equal((calls[2] as any).result.content[0].text, 'res:slow_ok:c3')
      assert.equal((calls[3] as any).result.content[0].text, 'res:fast_ok:c4')

      // 4) Duplicate in-flight JSON-RPC id on SSE bridge does not clobber the first call
      const firstSlow = fetch(relayUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${relayTok}`, 'content-type': 'application/json', 'mcp-session-id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'dup-1', method: 'tools/call', params: { name: 'slow_ok', arguments: {} } }),
      })
      await new Promise((r) => setTimeout(r, 10))
      const dupSecond = await fetch(relayUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${relayTok}`, 'content-type': 'application/json', 'mcp-session-id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'dup-1', method: 'tools/call', params: { name: 'fast_ok', arguments: {} } }),
      })
      assert.equal(dupSecond.status, 502, 'duplicate in-flight JSON-RPC id must be rejected instead of clobbering first waiter')
      const firstSlowJson = (await (await firstSlow).json()) as any
      assert.equal(firstSlowJson.result.content[0].text, 'res:slow_ok:dup-1')

      // 5) Client abort during hanging SSE-bridged tool call settles promptly & sends notifications/cancelled (no hung promise!)
      const ac = new AbortController()
      const abortReq = fetch(relayUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${relayTok}`, 'content-type': 'application/json', 'mcp-session-id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 777, method: 'tools/call', params: { name: 'hang_tool', arguments: {} } }),
        signal: ac.signal,
      }).catch(() => 'aborted')
      await new Promise((r) => setTimeout(r, 40))
      ac.abort()
      assert.equal(await abortReq, 'aborted')
      await waitFor(() => cancelledIds.includes(777), 2_000)

      // 5) After credential rotation, stale session returns 404 AND immediately closes upstream SSE bridge
      const closedBefore = sseClosedCount
      const patchRes = await env.http('PATCH', `/api/v1/mcp-servers/${serverId}`, {
        token: clientToken,
        body: { version: 1, credentials: { bearerToken: { value: 'sse_tok_rotated' } } },
      })
      assert.equal(patchRes.status, 200)
      const staleRes = await fetch(relayUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${relayTok}`, 'content-type': 'application/json', 'mcp-session-id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 888, method: 'tools/list' }),
      })
      assert.equal(staleRes.status, 404)
      await waitFor(() => sseClosedCount > closedBefore, 2_000)
      assert.ok(sseOpenCount >= 1)
    } finally {
      await env.http('DELETE', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
      await sseUpstream.close()
    }
  })

  test('Streamable HTTP relay filters tools/list even when JSON-RPC id is empty string "" and sync skips corrupted stdio server without aborting healthy siblings', async () => {
    const up = await startServer(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as any
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                { name: 'allowed_tool', inputSchema: { type: 'object' } },
                { name: 'forbidden_tool', inputSchema: { type: 'object' } },
              ],
            },
          }),
        )
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
    })

    const sRemote = (
      await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'qa-empty-id-filter',
          name: 'Empty ID Filter',
          transport: 'streamable-http',
          url: `${up.url}/mcp`,
          authType: 'none',
        },
      })
    ).body.server
    await env.http('PUT', `/api/v1/mcp-servers/${sRemote.id}/bindings/chief`, {
      token: clientToken,
      body: { enabled: true, allowedTools: ['allowed_tool'] },
    })

    // Also create 2 stdio servers bound to chief, corrupt one's ciphertext, verify sync still delivers healthy mounts
    const sBadStdio = (
      await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'qa-bad-stdio',
          name: 'Bad Stdio',
          transport: 'stdio',
          command: 'echo',
          args: ['bad'],
          credentials: { env: [{ key: 'K', value: 'v' }] },
        },
      })
    ).body.server
    await env.http('PUT', `/api/v1/mcp-servers/${sBadStdio.id}/bindings/chief`, {
      token: clientToken,
      body: { enabled: true },
    })

    const relayTok = mintMcpRelayToken(env.core.sources.service.vault, { agentId: 'chief' })
    try {
      // JSON-RPC id: "" (valid empty string id) MUST STILL filter forbidden_tool!
      const listRes = await fetch(`${env.base}/api/v1/mcp/relay/${sRemote.id}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${relayTok}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: '', method: 'tools/list' }),
      })
      assert.equal(listRes.status, 200)
      const listJson = (await listRes.json()) as any
      assert.deepEqual(
        listJson.result.tools.map((t: { name: string }) => t.name),
        ['allowed_tool'],
        'tools/list with id="" must NOT bypass allowedTools filtering',
      )

      // Corrupt sBadStdio ciphertext -> buildNodeSyncPayloadForDevice must skip corrupted stdio and still include sRemote!
      await env.db.query(`UPDATE mcp_server_credentials SET secrets_enc = 'v1:corrupted' WHERE server_id = $1`, [sBadStdio.id])
      const payload = await env.core.mcpSync.buildNodeSyncPayloadForDevice(devPair.deviceId)
      assert.ok(payload.agents['chief']?.some((m) => m.serverId === sRemote.id), 'healthy server must still sync when sibling has corrupt ciphertext')
      assert.ok(!payload.agents['chief']?.some((m) => m.serverId === sBadStdio.id), 'corrupt stdio server must be skipped cleanly')

      // cleanupAgentBindings emits mcp_changed binding_changed event
      const sse = await openSse(`${env.base}/api/v1/client/events`, clientToken)
      try {
        await env.http('PUT', `/api/v1/mcp-servers/${sRemote.id}/bindings/bot-qa-1`, {
          token: clientToken,
          body: { enabled: true },
        })
        const beforeCount = sse.msgs.length
        await env.core.mcp.cleanupAgentBindings('bot-qa-1')
        await waitFor(
          () => sse.msgs.slice(beforeCount).some((m) => m.type === 'mcp_changed' && m.agentId === 'bot-qa-1' && m.action === 'binding_changed'),
          2_000,
        )
      } finally {
        sse.abort()
      }
    } finally {
      await env.http('DELETE', `/api/v1/mcp-servers/${sRemote.id}`, { token: clientToken })
      await env.http('DELETE', `/api/v1/mcp-servers/${sBadStdio.id}`, { token: clientToken })
      await up.close()
    }
  })

  test('concurrent stdio probe with explicit deviceId is not poisoned by ambiguous-device probe, and full binding lifecycle emits mcp_changed + monotonic node.mcp.sync', async () => {
    const dev2Pair = await env.pairDevice('qa-mcp-host-2', 'device', 'full')
    const dev2 = new TestDevice(env, dev2Pair.token, 'qa-mcp-host-2')
    dev2.agents = [decl('chief', 'super', 'Anywhere')]
    await dev2.connect()

    const syncPayloads: Array<{ agents: Record<string, any[]>; revision: string }> = []
    device.handlers.set('node.mcp.sync', (p) => {
      syncPayloads.push(p)
      return { applied: true, agentCount: Object.keys(p.agents).length, revision: p.revision }
    })
    dev2.handlers.set('node.mcp.sync', (p) => ({ applied: true, agentCount: Object.keys(p.agents).length, revision: p.revision }))
    device.handlers.set('node.mcp.test', async () => {
      await new Promise((r) => setTimeout(r, 40))
      return {
        ok: true,
        latencyMs: 40,
        serverInfo: { name: 'stdio-real-dev1', version: '1.0' },
        protocolVersion: '2025-11-25',
        tools: [{ name: 'ping_dev1', publicName: 'mcp__probe__ping_dev1' }],
      }
    })

    const sse = await openSse(`${env.base}/api/v1/client/events`, clientToken)
    let serverId = ''
    try {
      const created = await env.http('POST', '/api/v1/mcp-servers', {
        token: clientToken,
        body: {
          slug: 'qa-lifecycle-stdio',
          name: 'QA Lifecycle Stdio',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', 'mock-srv'],
          authType: 'none',
        },
      })
      assert.equal(created.status, 201)
      serverId = created.body.server.id as string

      // Fire ambiguous probe (no deviceId) concurrently with explicit deviceId probe
      const [ambigRes, explicitRes] = await Promise.all([
        env.http('POST', `/api/v1/mcp-servers/${serverId}/test`, { token: clientToken, body: {} }),
        env.http('POST', `/api/v1/mcp-servers/${serverId}/test`, {
          token: clientToken,
          body: { deviceId: devPair.deviceId },
        }),
      ])
      assert.equal(ambigRes.status, 409)
      assert.equal(ambigRes.body.error.code, 'E_DEVICE_AMBIGUOUS')
      assert.equal(explicitRes.status, 200, JSON.stringify(explicitRes.body))
      assert.equal(explicitRes.body.ok, true)

      // Bind -> Update -> Unbind -> Delete lifecycle verifies mcp_changed SSE + monotonic node.mcp.sync
      const syncStart = syncPayloads.length
      await env.http('PUT', `/api/v1/mcp-servers/${serverId}/bindings/chief`, {
        token: clientToken,
        body: { enabled: true, allowedTools: ['ping_dev1'] },
      })
      await waitFor(() => syncPayloads.length >= syncStart + 1, 3_000)
      assert.ok(syncPayloads.at(-1)!.agents['chief']!.some((m: any) => m.serverId === serverId))

      const afterBindCount = syncPayloads.length
      await env.http('PATCH', `/api/v1/mcp-servers/${serverId}`, {
        token: clientToken,
        body: { version: 1, args: ['-y', 'mock-srv-v2'] },
      })
      await waitFor(() => syncPayloads.length > afterBindCount, 3_000)
      const updatedMount = syncPayloads.at(-1)!.agents['chief']!.find((m: any) => m.serverId === serverId)
      assert.deepEqual(updatedMount?.args, ['-y', 'mock-srv-v2'])

      const afterPatchCount = syncPayloads.length
      await env.http('DELETE', `/api/v1/mcp-servers/${serverId}/bindings/chief`, { token: clientToken })
      await waitFor(() => syncPayloads.length > afterPatchCount, 3_000)
      assert.ok(!syncPayloads.at(-1)!.agents['chief']!.some((m: any) => m.serverId === serverId))

      // Verify monotonic revisions across all received sync payloads
      const seqNums = syncPayloads.slice(syncStart).map((p) => Number(p.revision.split('-').pop()))
      for (let i = 1; i < seqNums.length; i++) {
        assert.ok(seqNums[i]! > seqNums[i - 1]!, `revisions must be strictly increasing: ${JSON.stringify(seqNums)}`)
      }

      await env.http('DELETE', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
      serverId = ''

      await waitFor(() => {
        const actions = new Set(sse.msgs.filter((m) => m.type === 'mcp_changed').map((m) => m.action))
        return actions.has('created') && actions.has('tested') && actions.has('binding_changed') && actions.has('updated') && actions.has('deleted')
      }, 3_000)
    } finally {
      sse.abort()
      if (serverId) await env.http('DELETE', `/api/v1/mcp-servers/${serverId}`, { token: clientToken }).catch(() => undefined)
      dev2.close()
      await waitFor(() => !env.hub.isOnline(dev2Pair.deviceId))
    }
  })
})
