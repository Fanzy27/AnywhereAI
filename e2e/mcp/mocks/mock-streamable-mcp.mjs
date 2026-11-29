import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ListToolsRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js'

function buildStreamableMcpServer(state, dynamicTools) {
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

  addTool('search', 'Searches mock streamable records', { query: z.string() }, async ({ query }) => ({
    content: [{ type: 'text', text: `Streamable result for: ${query}` }],
  }))

  addTool('fail_tool', 'Returns an MCP error result', { reason: z.string().optional() }, async ({ reason }) => ({
    content: [{ type: 'text', text: reason || 'Streamable tool failed' }],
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
    addTool(dynName, `Dynamic Streamable tool ${dynName}`, { input: z.string().optional() }, async ({ input }) => ({
      content: [{ type: 'text', text: `dynamic:${dynName}:${input ?? 'ok'}` }],
    }))
  }

  const registerDynamicTool = (dynName) => {
    if (!toolDefs.some((t) => t.name === dynName)) {
      addTool(dynName, `Dynamic Streamable tool ${dynName}`, { input: z.string().optional() }, async ({ input }) => ({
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

async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw.trim()) return undefined
  return JSON.parse(raw)
}

function sendChallenge(res, status, opts = {}) {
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

function checkStreamableAuth(req, res, state) {
  if (state.authFault) {
    sendChallenge(res, state.authFault.status ?? 401, state.authFault)
    return false
  }

  if (typeof state.validateToken === 'function') {
    const result = state.validateToken(req.headers.authorization, req)
    if (result === true) return true
    if (result === false) {
      sendChallenge(res, 401, { resourceMetadataUrl: state.resourceMetadataUrl })
      return false
    }
    if (result && result.ok === false) {
      sendChallenge(res, result.status ?? 401, {
        resourceMetadataUrl: result.resourceMetadataUrl ?? state.resourceMetadataUrl,
        scope: result.scope,
        error: result.error,
      })
      return false
    }
  }

  const reqAuth = state.requireAuth
  if (!reqAuth) return true

  if (reqAuth.bearerToken) {
    if (req.headers.authorization !== `Bearer ${reqAuth.bearerToken}`) {
      sendChallenge(res, 401, {
        resourceMetadataUrl: reqAuth.resourceMetadataUrl ?? state.resourceMetadataUrl,
        scope: reqAuth.scope,
        error: reqAuth.error,
      })
      return false
    }
  }

  if (reqAuth.header) {
    const actual = req.headers[reqAuth.header.toLowerCase()]
    const expected = reqAuth.prefix ? `${reqAuth.prefix}${reqAuth.value}` : reqAuth.value
    if (actual !== expected) {
      sendChallenge(res, reqAuth.status ?? 401, {
        resourceMetadataUrl: reqAuth.resourceMetadataUrl ?? state.resourceMetadataUrl,
        scope: reqAuth.scope,
        error: reqAuth.error,
      })
      return false
    }
  }

  return true
}

export async function startMockStreamableMcp(opts = {}) {
  const state = {
    host: opts.host ?? '127.0.0.1',
    port: opts.port ?? 0,
    path: opts.path ?? '/mcp',
    stateful: opts.stateful !== false,
    enableJsonResponse: opts.enableJsonResponse ?? false,
    pageSize: opts.pageSize ?? 0,
    infiniteCursor: opts.infiniteCursor ?? false,
    allowGet: opts.allowGet !== false,
    allowDelete: opts.allowDelete !== false,
    redirectFault: opts.redirectFault ?? null,
    authFault: opts.authFault ?? null,
    requireAuth: opts.requireAuth ?? null,
    validateToken: opts.validateToken ?? null,
    resourceMetadataUrl: opts.resourceMetadataUrl ?? undefined,
    requiredProtocolVersion: opts.requiredProtocolVersion ?? null,
    includeLongTool: opts.includeLongTool !== false,
    instructions: opts.instructions ?? 'Mock Streamable HTTP MCP Server',
    name: opts.name ?? 'mock-streamable-mcp',
    version: opts.version ?? '1.0.0',
  }

  const requests = []
  const dynamicTools = []
  const sessions = new Map()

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

      if (urlObj.pathname !== state.path) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Not found' }))
        return
      }

      if (state.redirectFault) {
        res.writeHead(state.redirectFault.status ?? 302, {
          location: state.redirectFault.location,
          'content-type': 'text/plain',
        })
        res.end('Redirecting')
        return
      }

      if (req.method === 'GET' && !state.allowGet) {
        res.writeHead(405, { 'content-type': 'application/json', allow: 'POST, DELETE' })
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method Not Allowed' }, id: null }))
        return
      }
      if (req.method === 'DELETE' && !state.allowDelete) {
        res.writeHead(405, { 'content-type': 'application/json', allow: 'GET, POST' })
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method Not Allowed' }, id: null }))
        return
      }

      if (!checkStreamableAuth(req, res, state)) return

      if (state.requiredProtocolVersion) {
        const protoVer = req.headers['mcp-protocol-version']
        if (protoVer && protoVer !== state.requiredProtocolVersion) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: 'Unsupported Mcp-Protocol-Version' }, id: null }))
          return
        }
      }

      if (!state.stateful) {
        const { mcpServer } = buildStreamableMcpServer(state, dynamicTools)
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: state.enableJsonResponse,
        })
        res.on('close', () => {
          void transport.close().catch(() => {})
          void mcpServer.close().catch(() => {})
        })
        await mcpServer.connect(transport)
        await transport.handleRequest(req, res)
        return
      }

      const sidHeader = req.headers['mcp-session-id']
      const sid = Array.isArray(sidHeader) ? sidHeader[0] : sidHeader

      if (sid) {
        const session = sessions.get(sid)
        if (!session) {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }))
          return
        }
        await session.transport.handleRequest(req, res)
        return
      }

      if (req.method !== 'POST') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: Mcp-Session-Id header is required' }, id: null }))
        return
      }

      let parsedBody
      try {
        parsedBody = await readJsonBody(req)
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }))
        return
      }

      const isInit = Array.isArray(parsedBody)
        ? parsedBody.some((m) => m?.method === 'initialize')
        : parsedBody?.method === 'initialize'

      if (!isInit) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: Mcp-Session-Id header is required' }, id: null }))
        return
      }

      const { mcpServer, registerDynamicTool } = buildStreamableMcpServer(state, dynamicTools)
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: state.enableJsonResponse,
        onsessioninitialized: (id) => {
          sessions.set(id, { transport, mcpServer, registerDynamicTool })
        },
        onsessionclosed: (id) => {
          sessions.delete(id)
        },
      })
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId)
      }
      await mcpServer.connect(transport)
      await transport.handleRequest(req, res, parsedBody)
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
  const url = `${baseUrl}${state.path}`

  const triggerToolsListChanged = async (newToolName = 'dynamic_streamable_tool') => {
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
    getSessionIds() {
      return [...sessions.keys()]
    },
    async expireSession(targetSessionId) {
      const ids = targetSessionId ? [targetSessionId] : [...sessions.keys()]
      for (const id of ids) {
        const s = sessions.get(id)
        sessions.delete(id)
        if (s) {
          await s.mcpServer.close().catch(() => {})
        }
      }
    },
    setAuthMode(modeOrFault) {
      if (!modeOrFault || modeOrFault === 'none') {
        state.authFault = null
        state.requireAuth = null
        state.validateToken = null
        return
      }
      if (modeOrFault === '401') {
        state.authFault = { status: 401, resourceMetadataUrl: state.resourceMetadataUrl }
        return
      }
      if (modeOrFault === '403') {
        state.authFault = { status: 403, error: 'insufficient_scope', scope: 'mcp:admin' }
        return
      }
      if (typeof modeOrFault === 'object') {
        if (modeOrFault.status === 401 || modeOrFault.status === 403) {
          state.authFault = modeOrFault
        } else {
          state.authFault = null
          state.requireAuth = modeOrFault
        }
      }
    },
    setOptions(partial) {
      Object.assign(state, partial)
    },
    triggerToolsListChanged,
    bumpToolList: triggerToolsListChanged,
    async close() {
      for (const s of [...sessions.values()]) {
        await s.mcpServer.close().catch(() => {})
      }
      sessions.clear()
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
