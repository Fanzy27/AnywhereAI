// In-process fake hub: MCP (streamable HTTP, JSON responses), board, project-bots, wakes, SSE events. Records what it saw.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ProjectBoardData, ProjectBotDescriptor } from '../../src/hub-client.ts'

export const HUB_TOOLS = [
  'agent_list', 'agent_sessions', 'agent_digest', 'agent_send', 'agent_ask', 'agent_transcript', 'agent_stop',
  'session_open', 'session_resume', 'session_archive', 'task_board',
  'task_create', 'task_assign', 'task_update', 'task_accept', 'task_reassign',
]

export interface FakeWakeInput {
  id: number
  kind: string
  text: string
  hidden?: boolean
  payload?: Record<string, unknown>
  targetAgentId?: string | null
}

export interface FakeHub {
  url: string
  token: string
  /** Replace the board text served at /chief/board. */
  setBoard(text: string | undefined): void
  /** Replace the Vault overview served at /chief/vault-overview (undefined => 404). */
  setVaultOverview(text: string | undefined): void
  /** Make board answer 503 (hub "unreachable"). */
  failBoard(on: boolean): void
  /** Configure managed project bots served at /api/v1/chief/project-bots. */
  setProjectBots(bots: ProjectBotDescriptor[]): void
  /** Configure a project's board JSON served at /api/v1/projects/:id/board. */
  setProjectBoard(projectId: string, board: ProjectBoardData | string | undefined): void
  /** Queue durable wakes served by /api/v1/chief/wakes/next. */
  enqueueWake(wake: FakeWakeInput): void
  /** Push one SSE frame to every connected events client. */
  push(event: { id?: string; event?: string; data: unknown }): void
  /** Drop every events connection (client must reconnect). */
  dropEvents(): void
  seen: {
    auth: Array<{ path: string; ok: boolean }>
    mcpMethods: string[]
    toolCalls: Array<{ name: string; args: unknown }>
    boardFetches: number
    projectBoardFetches: string[]
    projectBotsFetches: number
    wakePolls: Array<{ targetAgentId: string | null }>
    wakeAcks: Array<{ id: number; ok: boolean; error?: string; defer?: boolean }>
    eventConnects: Array<{ lastEventId: string | undefined }>
  }
  close(): Promise<void>
}

export async function startFakeHub(token = 'tok-test-0123456789'): Promise<FakeHub> {
  let board: string | undefined = 'sessions: none'
  let vaultOverview: string | undefined
  let boardDown = false
  let projectBots: ProjectBotDescriptor[] = []
  const projectBoards = new Map<string, ProjectBoardData | string>()
  const wakeQueue: FakeWakeInput[] = []
  const clients = new Set<ServerResponse>()
  const seen: FakeHub['seen'] = {
    auth: [],
    mcpMethods: [],
    toolCalls: [],
    boardFetches: 0,
    projectBoardFetches: [],
    projectBotsFetches: 0,
    wakePolls: [],
    wakeAcks: [],
    eventConnects: [],
  }

  const readBody = (req: IncomingMessage): Promise<string> => new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => { raw += String(chunk) })
    req.on('end', () => resolve(raw))
  })

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const ok = req.headers.authorization === `Bearer ${token}`
    seen.auth.push({ path: url.pathname, ok })
    if (!ok) { res.writeHead(401).end('unauthorized'); return }
    if (url.pathname === '/api/v1/chief/board') {
      seen.boardFetches += 1
      if (boardDown || board === undefined) { res.writeHead(503).end('down'); return }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(board)
      return
    }
    if (url.pathname === '/api/v1/chief/vault-overview') {
      if (boardDown || vaultOverview === undefined) { res.writeHead(404).end('not configured'); return }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ text: vaultOverview }))
      return
    }
    if (url.pathname === '/api/v1/chief/project-bots') {
      seen.projectBotsFetches += 1
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ projectBots }))
      return
    }
    const projBoardMatch = /^\/api\/v1\/projects\/([^/]+)\/board$/.exec(url.pathname)
    if (projBoardMatch) {
      const projectId = decodeURIComponent(projBoardMatch[1]!)
      seen.projectBoardFetches.push(projectId)
      const data = projectBoards.get(projectId)
      if (boardDown || data === undefined) { res.writeHead(503).end('down'); return }
      if (typeof data === 'string') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(data)
      } else {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(data))
      }
      return
    }
    if (url.pathname === '/api/v1/chief/wakes/next') {
      const target = url.searchParams.get('targetAgentId')
      seen.wakePolls.push({ targetAgentId: target })
      let idx = -1
      if (target === '*') {
        idx = wakeQueue.length > 0 ? 0 : -1
      } else if (target === null || target === '') {
        idx = wakeQueue.findIndex((w) => !w.targetAgentId)
      } else {
        idx = wakeQueue.findIndex((w) => w.targetAgentId === target)
      }
      const wake = idx >= 0 ? wakeQueue.splice(idx, 1)[0] ?? null : null
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ wake }))
      return
    }
    const ackMatch = /^\/api\/v1\/chief\/wakes\/([^/]+)\/ack$/.exec(url.pathname)
    if (ackMatch && req.method === 'POST') {
      const id = Number(decodeURIComponent(ackMatch[1]!))
      const body = JSON.parse(await readBody(req) || '{}') as { ok?: boolean; error?: string; defer?: boolean }
      seen.wakeAcks.push({ id, ok: Boolean(body.ok), ...(typeof body.error === 'string' ? { error: body.error } : {}), ...(body.defer === true ? { defer: true } : {}) })
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ ok: true, ...(body.defer === true ? { deferred: true } : {}) }))
      return
    }
    if (url.pathname === '/api/v1/chief/events') {
      seen.eventConnects.push({ lastEventId: req.headers['last-event-id'] as string | undefined })
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write(': hello\n\n')
      clients.add(res)
      req.on('close', () => clients.delete(res))
      return
    }
    if (url.pathname === '/api/v1/mcp') {
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return }
      const message = JSON.parse(await readBody(req)) as { id?: number | string; method: string; params?: Record<string, unknown> }
      seen.mcpMethods.push(message.method)
      if (message.id === undefined) { res.writeHead(202).end(); return }
      const reply = (result: unknown): void => {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      }
      switch (message.method) {
        case 'initialize':
          reply({ protocolVersion: (message.params as { protocolVersion?: string })?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake-hub', version: '0.0.0' } })
          return
        case 'ping': reply({}); return
        case 'tools/list':
          reply({ tools: HUB_TOOLS.map((name) => ({ name, description: `fake ${name}`, inputSchema: { type: 'object', properties: {}, additionalProperties: true } })) })
          return
        case 'tools/call': {
          const params = message.params as { name: string; arguments?: unknown }
          seen.toolCalls.push({ name: params.name, args: params.arguments })
          reply({ content: [{ type: 'text', text: params.name === 'agent_list' ? JSON.stringify([{ id: 'se_fake1', name: 'Fake Claude Code', kind: 'claude-code', state: 'idle' }]) : `ok:${params.name}` }] })
          return
        }
        default:
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }))
      }
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    seen,
    setBoard(text) { board = text },
    setVaultOverview(text) { vaultOverview = text },
    failBoard(on) { boardDown = on },
    setProjectBots(bots) { projectBots = [...bots] },
    setProjectBoard(projectId, data) {
      if (data === undefined) projectBoards.delete(projectId)
      else projectBoards.set(projectId, data)
    },
    enqueueWake(wake) { wakeQueue.push(wake) },
    push({ id, event, data }) {
      const frame = `${id === undefined ? '' : `id: ${id}\n`}${event === undefined ? '' : `event: ${event}\n`}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`
      for (const client of clients) client.write(frame)
    },
    dropEvents() { for (const client of clients) client.destroy(); clients.clear() },
    close() {
      for (const client of clients) client.destroy()
      server.closeAllConnections()
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}
