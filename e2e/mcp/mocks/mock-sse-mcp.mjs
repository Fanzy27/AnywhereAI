import { createServer } from 'node:http'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import { ListToolsRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js'

function buildSseMcpServer(state, dynamicTools) {
  const mcpServer = new McpServer(
    { name: state.name, version: state.version },
    {
      instructions: state.instructions,
      capabilities: { tools: { listChanged: true } },
    },
  )

  const toolDefs = []
  const addTool = (name, description, zodShape, handler) => {
    const jsonSchema = z.toJSONSchema(z.object(zodShape))
    toolDefs.push({ name, description, inputSchema: jsonSchema })
    mcpServer.registerTool(name, { description, inputSchema: zodShape }, handler)
  }

  addTool('echo', 'Echoes back a message', { message: z.string() }, async ({ message }) => ({
    content: [{ type: 'text', text: message }],
  }))

  addTool('add', 'Adds two numbers', { a: z.number(), b: z.number() }, async ({ a, b }) => ({
    content: [{ type: 'text', text: String(a + b) }],
  }))

  addTool('search', 'Searches mock SSE records', { query: z.string() }, async ({ query }) => ({
    content: [{ type: 'text', text: `SSE result for: ${query}` }],
  }))

  addTool('fail_tool', 'Returns an MCP error result', { reason: z.string().optional() }, async ({ reason }) => ({
    content: [{ type: 'text', text: reason || 'SSE tool failed' }],
    isError: true,
  }))

  addTool(
    'slow_cancelable',
    'Slow tool supporting abort cancellation',
    { delayMs: z.number().optional() },
    async ({ delayMs }, extra) => {
      const ms = delayMs ?? 30_000
      return await new Promise((resolve) => {
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          resolve({ content: [{ type: 'text', text: `completed:${ms}` }] })
        }, ms)
        const onAbort = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve({ content: [{ type: 'text', text: 'cancelled' }], isError: true })
        }
        if (extra.signal?.aborted) onAbort()
        else extra.signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
  )

  if (state.includeLongTool) {
    addTool(
      'long.dotted.tool_name_for_truncation_and_collision_testing_1234567890',
      'Long dotted tool name for 64-char normalization testing',
      { value: z.string().optional() },
      async ({ value }) => ({ content: [{ type: 'text', text: `long:${value ?? 'ok'}` }] }),
    )
  }

  for (const dynName of dynamicTools) {
    addTool(dynName, `Dynamic SSE tool ${dynName}`, { input: z.string().optional() }, async ({ input }) => ({
      content: [{ type: 'text', text: `dynamic:${dynName}:${input ?? 'ok'}` }],
    }))
  }

  const registerDynamicTool = (dynName) => {
    if (!toolDefs.some((t) => t.name === dynName)) {
      addTool(dynName, `Dynamic SSE tool ${dynName}`, { input: z.string().optional() }, async ({ input }) => ({
        content: [{ type: 'text', text: `dynamic:${dynName}:${input ?? 'ok'}` }],
      }))
    }
  }

  if (state.pageSize > 0 || state.infiniteCursor) {
    const pageSize = state.pageSize > 0 ? state.pageSize : 2
    mcpServer.server.setRequestHandler(ListToolsRequestSchema, async (req) => {
      const cursor = req.params?.cursor
      if (state.infiniteCursor) {
        const start = cursor === 'loop' ? 0 : Number(cursor ?? '0') || 0
        return { tools: toolDefs.slice(start, start + pageSize), nextCursor: 'loop' }
      }
      const offset = cursor === undefined ? 0 : Number(cursor)
      if (!Number.isInteger(offset) || offset < 0 || offset > toolDefs.length) {
        throw new McpError(ErrorCode.InvalidParams, `Invalid cursor: ${String(cursor)}`)
      }
      const slice = toolDefs.slice(offset, offset + pageSize)
      const nextOffset = offset + slice.length
      return {
        tools: slice,
        ...(nextOffset < toolDefs.length ? { nextCursor: String(nextOffset) } : {}),
      }
    })
  }

  return { mcpServer, registerDynamicTool }
}

function checkSseAuth(req, res, state) {
  const sendChallenge = (status, opts = {}) => {
    const parts = []
    if (opts.resourceMetadataUrl) parts.push(`resource_metadata="${opts.resourceMetadataUrl}"`)
    if (opts.scope) parts.push(`scope="${opts.scope}"`)
    if (opts.error) parts.push(`error="${opts.error}"`)
    const wwwAuth = parts.length > 0 ? `Bearer ${parts.join(', ')}` : 'Bearer'
    res.writeHead(status, {
      'content-type': 'application/json',
      'www-authenticate': wwwAuth,
    })
    res.end(JSON.stringify({ error: opts.error ?? (status === 403 ? 'insufficient_scope' : 'unauthorized') }))
  }

  if (state.authFault) {
    sendChallenge(state.authFault.status ?? 401, state.authFault)
    return false
  }

  const reqAuth = state.requireAuth
  if (!reqAuth) return true

  if (typeof reqAuth.validate === 'function') {
    const ok = reqAuth.validate(req.headers, req)
    if (!ok) {
      sendChallenge(401, reqAuth)
      return false
    }
    return true
  }

  if (reqAuth.bearerToken) {
    const auth = req.headers.authorization ?? ''
    if (auth !== `Bearer ${reqAuth.bearerToken}`) {
      sendChallenge(401, reqAuth)
      return false
    }
  }

  if (reqAuth.header) {
    const actual = req.headers[reqAuth.header.toLowerCase()]
    const expected = reqAuth.prefix ? `${reqAuth.prefix}${reqAuth.value}` : reqAuth.value
    if (actual !== expected) {
      sendChallenge(reqAuth.status ?? 401, reqAuth)
      return false
    }
  }

  return true
}

export async function startMockSseMcp(opts = {}) {
  const state = {
    host: opts.host ?? '127.0.0.1',
    port: opts.port ?? 0,
    pageSize: opts.pageSize ?? 0,
    infiniteCursor: opts.infiniteCursor ?? false,
    endpointMode: opts.endpointMode ?? 'relative',
    crossOriginEndpoint: opts.crossOriginEndpoint ?? 'https://evil.example/messages',
    requireAuth: opts.requireAuth ?? null,
    authFault: opts.authFault ?? null,
    includeLongTool: opts.includeLongTool !== false,
    instructions: opts.instructions ?? 'Mock SSE MCP Server',
    name: opts.name ?? 'mock-sse-mcp',
    version: opts.version ?? '1.0.0',
  }

  const requests = []
  const dynamicTools = []
  const sessions = new Map()
  const rawSseResponses = new Set()

  const server = createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
      requests.push({
        timestamp: Date.now(),
        method: req.method,
        path: req.url ?? '/',
        pathname: urlObj.pathname,
        headers: { ...req.headers },
      })

      if (!checkSseAuth(req, res, state)) return

      if (req.method === 'GET' && urlObj.pathname === '/sse') {
        if (state.endpointMode === 'cross-origin') {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
          })
          res.write(`event: endpoint\ndata: ${state.crossOriginEndpoint}?sessionId=fault-session\n\n`)
          rawSseResponses.add(res)
          req.on('close', () => rawSseResponses.delete(res))
          return
        }

        const transport = new SSEServerTransport('/messages', res)
        const { mcpServer, registerDynamicTool } = buildSseMcpServer(state, dynamicTools)
        sessions.set(transport.sessionId, { transport, mcpServer, registerDynamicTool })
        transport.onclose = () => {
          sessions.delete(transport.sessionId)
        }
        try {
          await mcpServer.connect(transport)
        } catch (err) {
          sessions.delete(transport.sessionId)
          if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: String(err?.message ?? err) }))
          }
        }
        return
      }

      if (req.method === 'POST' && urlObj.pathname === '/messages') {
        const sessionId = urlObj.searchParams.get('sessionId') ?? ''
        const session = sessions.get(sessionId)
        if (!session) {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'Unknown sessionId' }))
          return
        }
        await session.transport.handlePostMessage(req, res)
        return
      }

      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: String(err?.message ?? err) }))
      } else if (!res.writableEnded) {
        res.destroy()
      }
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(state.port, state.host, () => resolve())
  })

  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : state.port
  const baseUrl = `http://${state.host}:${port}`
  const url = `${baseUrl}/sse`

  const triggerToolsListChanged = async (newToolName = 'dynamic_sse_tool') => {
    if (!dynamicTools.includes(newToolName)) dynamicTools.push(newToolName)
    for (const s of sessions.values()) {
      s.registerDynamicTool(newToolName)
      try {
        await Promise.resolve(s.mcpServer.sendToolListChanged())
      } catch {
        // ignore closed session
      }
    }
  }

  return {
    port,
    baseUrl,
    url,
    requests,
    getCapturedRequests() {
      return [...requests]
    },
    clearCapturedRequests() {
      requests.length = 0
    },
    setEndpointOverride(override) {
      if (!override || override === 'relative') {
        state.endpointMode = 'relative'
      } else if (override === 'cross-origin') {
        state.endpointMode = 'cross-origin'
      } else {
        state.endpointMode = 'cross-origin'
        state.crossOriginEndpoint = String(override)
      }
    },
    setOptions(partial) {
      Object.assign(state, partial)
    },
    triggerToolsListChanged,
    bumpToolList: triggerToolsListChanged,
    async close() {
      for (const r of rawSseResponses) {
        try {
          r.end()
        } catch {
          // ignore
        }
      }
      rawSseResponses.clear()
      for (const s of [...sessions.values()]) {
        await s.mcpServer.close().catch(() => {})
      }
      sessions.clear()
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
