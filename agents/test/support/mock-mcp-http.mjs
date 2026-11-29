import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export async function startMockStreamableHttpServer({
  requireHeader,
  simulate404Once = false,
  always404ToolsList = false,
  authRequiredMode = false,
} = {}) {
  let activeSessionId = null
  let did404 = false
  let sessionCount = 0
  let toolsList404Count = 0
  let authRequired = authRequiredMode
  const capturedRequests = []
  const getStreams = new Set()

  const server = createServer(async (req, res) => {
    capturedRequests.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
    })

    if (requireHeader) {
      const actual = req.headers[requireHeader.name.toLowerCase()]
      if (actual !== requireHeader.value) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
    }

    if (req.method === 'DELETE') {
      activeSessionId = null
      res.writeHead(200)
      res.end()
      return
    }

    if (req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      res.write(': keepalive\n\n')
      getStreams.add(res)
      req.on('close', () => {
        getStreams.delete(res)
        res.end()
      })
      return
    }

    if (req.method !== 'POST') {
      res.writeHead(405)
      res.end()
      return
    }

    const raw = await readBody(req)
    const msg = JSON.parse(raw)

    if (msg.method === 'initialize') {
      sessionCount += 1
      activeSessionId = `sess-${sessionCount}-${randomUUID().slice(0, 8)}`
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': activeSessionId,
      })
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: 'mock-streamable-http', version: '1.0.0' },
          },
        }),
      )
      return
    }

    const reqSessionId = req.headers['mcp-session-id']
    if (!activeSessionId || reqSessionId !== activeSessionId) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32000, message: 'Session ended' } }))
      return
    }

    if (msg.method === 'notifications/initialized') {
      res.writeHead(202)
      res.end()
      return
    }

    if (msg.method === 'tools/list') {
      if (always404ToolsList) {
        toolsList404Count += 1
        activeSessionId = null
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Session ended' } }))
        return
      }
      if (authRequired) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32001,
              message: 'Sign in needed',
              data: { code: 'auth_required', authStatus: 'needs_reauth' },
            },
          }),
        )
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'http_echo',
                description: 'Streamable HTTP echo',
                inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
              },
              {
                name: 'http_fail',
                description: 'Streamable HTTP error tool',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          },
        }),
      )
      return
    }

    if (msg.method === 'tools/call') {
      if (simulate404Once && !did404) {
        did404 = true
        activeSessionId = null
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Session ended' } }))
        return
      }
      if (authRequired) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32001,
              message: 'Sign in needed',
              data: { code: 'auth_required', authStatus: 'needs_reauth' },
            },
          }),
        )
        return
      }
      const { name, arguments: args = {} } = msg.params ?? {}
      if (name === 'http_echo') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: `http:${String(args.text ?? '')}:s${sessionCount}` }] },
          }),
        )
        return
      }
      if (name === 'http_fail') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { isError: true, content: [{ type: 'text', text: 'http tool isError' }] },
          }),
        )
        return
      }
    }

    res.writeHead(400)
    res.end()
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    getSessionCount: () => sessionCount,
    getToolsList404Count: () => toolsList404Count,
    setAlways404ToolsList: (v) => { always404ToolsList = Boolean(v) },
    setAuthRequired: (v) => { authRequired = Boolean(v) },
    emitListChanged: () => {
      const frame = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: {} })}\n\n`
      for (const s of getStreams) {
        s.write(frame)
      }
    },
    getCapturedRequests: () => capturedRequests,
    close: () => new Promise((resolve) => {
      for (const s of getStreams) s.end()
      getStreams.clear()
      server.closeAllConnections?.()
      server.close(() => resolve())
    }),
  }
}

export async function startMockSseServer({ requireHeader } = {}) {
  const streams = new Map()
  const capturedRequests = []

  const server = createServer(async (req, res) => {
    capturedRequests.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
    })

    if (requireHeader) {
      const actual = req.headers[requireHeader.name.toLowerCase()]
      if (actual !== requireHeader.value) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
    }

    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/sse') {
      const sid = randomUUID()
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      streams.set(sid, res)
      res.write(`event: endpoint\ndata: /messages?sessionId=${sid}\n\n`)
      req.on('close', () => {
        streams.delete(sid)
      })
      return
    }

    if (req.method === 'POST' && url.pathname === '/messages') {
      const sid = url.searchParams.get('sessionId')
      const stream = sid ? streams.get(sid) : undefined
      if (!stream) {
        res.writeHead(404)
        res.end()
        return
      }
      const raw = await readBody(req)
      const msg = JSON.parse(raw)
      res.writeHead(202)
      res.end()

      const emit = (payload) => {
        stream.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
      }

      if (msg.method === 'initialize') {
        emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-sse', version: '1.0.0' },
          },
        })
      } else if (msg.method === 'tools/list') {
        emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'sse_search',
                description: 'SSE search tool',
                inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
              },
            ],
          },
        })
      } else if (msg.method === 'tools/call') {
        const { name, arguments: args = {} } = msg.params ?? {}
        if (name === 'sse_search') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: `sse:${String(args.query ?? '')}` }] },
          })
        }
      }
      return
    }

    res.writeHead(404)
    res.end()
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}/sse`,
    getCapturedRequests: () => capturedRequests,
    close: () => new Promise((resolve) => {
      for (const s of streams.values()) s.end()
      streams.clear()
      server.closeAllConnections?.()
      server.close(() => resolve())
    }),
  }
}
