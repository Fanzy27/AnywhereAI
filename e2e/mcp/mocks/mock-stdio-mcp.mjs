import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const DEFAULT_LARGE_PAYLOAD_BYTES = 11 * 1024 * 1024 // >10 MiB

/**
 * Build CLI command descriptor for spawning this Stdio MCP mock.
 * Keeps `env` minimal and explicit so host/test secrets never leak implicitly.
 */
export function mockStdioMcpCommand(opts = {}) {
  const args = [SCRIPT_PATH]
  if (opts.banner) args.push('--banner', String(opts.banner))
  if (opts.pageSize && opts.pageSize > 0) args.push('--page-size', String(opts.pageSize))
  if (opts.infiniteCursor) args.push('--infinite-cursor')
  if (opts.largePayloadBytes) args.push('--large-payload-bytes', String(opts.largePayloadBytes))
  if (opts.spawnChild) args.push('--spawn-child')
  if (opts.pidFile) args.push('--pid-file', String(opts.pidFile))
  if (opts.childMarker) args.push('--child-marker', String(opts.childMarker))
  if (opts.cancelFile) args.push('--cancel-file', String(opts.cancelFile))
  if (opts.malformedMode === 'banner' || opts.malformed) args.push('--malformed')
  if (opts.malformedMode === 'rpc') args.push('--malformed-rpc')
  if (opts.listChangedDelayMs && opts.listChangedDelayMs > 0) {
    args.push('--list-changed-ms', String(opts.listChangedDelayMs))
  }
  if (opts.extraToolPrefix) args.push('--prefix', String(opts.extraToolPrefix))
  if (opts.includeLongTool === false) args.push('--no-long-tool')
  if (opts.instructions) args.push('--instructions', String(opts.instructions))
  if (opts.name) args.push('--name', String(opts.name))
  if (opts.version) args.push('--version', String(opts.version))

  return {
    command: process.execPath,
    args,
    env: { ...(opts.env ?? {}) },
  }
}

function parseCliArgs(argv) {
  const out = {
    banner: process.env.MOCK_STDIO_BANNER ?? '',
    pageSize: Number(process.env.MOCK_STDIO_PAGE_SIZE ?? '0') || 0,
    infiniteCursor: process.env.MOCK_STDIO_INFINITE_CURSOR === '1',
    largePayloadBytes: Number(process.env.MOCK_STDIO_LARGE_BYTES ?? '') || DEFAULT_LARGE_PAYLOAD_BYTES,
    spawnChild: process.env.MOCK_STDIO_SPAWN_CHILD === '1',
    pidFile: process.env.MOCK_STDIO_PID_FILE ?? '',
    childMarker: process.env.MOCK_STDIO_CHILD_MARKER ?? `aa-e2e-stdio-child-${process.pid}`,
    cancelFile: process.env.MOCK_STDIO_CANCEL_FILE ?? '',
    malformed: process.env.MOCK_STDIO_MALFORMED === '1',
    malformedRpc: process.env.MOCK_STDIO_MALFORMED_RPC === '1',
    listChangedMs: Number(process.env.MOCK_STDIO_LIST_CHANGED_MS ?? '0') || 0,
    prefix: process.env.MOCK_STDIO_PREFIX ?? '',
    includeLongTool: process.env.MOCK_STDIO_NO_LONG_TOOL !== '1',
    instructions: process.env.MOCK_STDIO_INSTRUCTIONS ?? 'Mock Stdio MCP Server',
    name: process.env.MOCK_STDIO_NAME ?? 'mock-stdio-mcp',
    version: process.env.MOCK_STDIO_VERSION ?? '1.0.0',
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => (i + 1 < argv.length ? argv[++i] : '')
    if (a === '--banner') out.banner = next()
    else if (a === '--page-size') out.pageSize = Number(next()) || 0
    else if (a === '--infinite-cursor') out.infiniteCursor = true
    else if (a === '--large-payload-bytes') out.largePayloadBytes = Number(next()) || DEFAULT_LARGE_PAYLOAD_BYTES
    else if (a === '--spawn-child') out.spawnChild = true
    else if (a === '--pid-file') out.pidFile = next()
    else if (a === '--child-marker') out.childMarker = next()
    else if (a === '--cancel-file') out.cancelFile = next()
    else if (a === '--malformed') out.malformed = true
    else if (a === '--malformed-rpc') out.malformedRpc = true
    else if (a === '--list-changed-ms') out.listChangedMs = Number(next()) || 0
    else if (a === '--prefix') out.prefix = next()
    else if (a === '--no-long-tool') out.includeLongTool = false
    else if (a === '--instructions') out.instructions = next()
    else if (a === '--name') out.name = next()
    else if (a === '--version') out.version = next()
  }
  return out
}

async function runStdioServer() {
  const cfg = parseCliArgs(process.argv.slice(2))
  const spawnedChildren = []

  if (cfg.spawnChild) {
    // Spawn a child sleeper in the SAME process group (detached: false) so process-group kill
    // terminates the entire tree, while also writing PIDs to --pid-file for assertion.
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 60000)', '--', `--e2e-orphan-marker=${cfg.childMarker}`],
      { detached: false, stdio: 'ignore' },
    )
    spawnedChildren.push(child)
    if (cfg.pidFile) {
      writeFileSync(
        cfg.pidFile,
        JSON.stringify({ parentPid: process.pid, childPid: child.pid, marker: cfg.childMarker }),
      )
    }
  }

  const cleanupChildren = () => {
    for (const c of spawnedChildren) {
      try {
        c.kill('SIGKILL')
      } catch {
        // already exited
      }
    }
  }
  process.on('SIGTERM', () => {
    cleanupChildren()
    process.exit(0)
  })
  process.on('SIGINT', () => {
    cleanupChildren()
    process.exit(0)
  })

  if (cfg.malformedRpc) {
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', () => {
      process.stdout.write('{not-valid-json-rpc\n')
    })
    return
  }

  if (cfg.banner) {
    process.stdout.write(`${cfg.banner}\n`)
  }
  if (cfg.malformed) {
    process.stdout.write('{non-json-noise-banner\n')
  }

  const mcpServer = new McpServer(
    { name: cfg.name, version: cfg.version },
    {
      instructions: cfg.instructions,
      capabilities: { tools: { listChanged: true } },
    },
  )

  const toolDefs = []
  const addTool = (name, description, zodShape, handler) => {
    const fullName = cfg.prefix ? `${cfg.prefix}${name}` : name
    const jsonSchema = z.toJSONSchema(z.object(zodShape))
    toolDefs.push({ name: fullName, description, inputSchema: jsonSchema })
    mcpServer.registerTool(fullName, { description, inputSchema: zodShape }, handler)
    return fullName
  }

  addTool('echo', 'Echoes back a message', { message: z.string() }, async ({ message }) => ({
    content: [{ type: 'text', text: message }],
  }))

  addTool('add', 'Adds two numbers', { a: z.number(), b: z.number() }, async ({ a, b }) => ({
    content: [{ type: 'text', text: String(a + b) }],
  }))

  addTool('search', 'Searches mock records', { query: z.string() }, async ({ query }) => ({
    content: [{ type: 'text', text: `Result for: ${query}` }],
  }))

  addTool('fail_tool', 'Returns an MCP tool error', { reason: z.string().optional() }, async ({ reason }) => ({
    content: [{ type: 'text', text: reason || 'Tool execution failed' }],
    isError: true,
  }))

  addTool(
    'slow_cancelable',
    'Waits until delayMs expires or request is cancelled',
    { delayMs: z.number().optional() },
    async ({ delayMs }, extra) => {
      const ms = delayMs ?? 30_000
      return await new Promise((resolve) => {
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          extra.signal?.removeEventListener('abort', onAbort)
          resolve({ content: [{ type: 'text', text: `completed after ${ms}ms` }] })
        }, ms)
        const onAbort = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (cfg.cancelFile) {
            try {
              writeFileSync(
                cfg.cancelFile,
                JSON.stringify({ cancelled: true, at: Date.now(), reason: String(extra.signal?.reason ?? 'aborted') }),
              )
            } catch {
              // ignore write error during teardown
            }
          }
          process.stderr.write('[mock-stdio] slow_cancelable aborted via notifications/cancelled\n')
          resolve({ content: [{ type: 'text', text: 'cancelled' }], isError: true })
        }
        if (extra.signal?.aborted) {
          onAbort()
        } else {
          extra.signal?.addEventListener('abort', onAbort, { once: true })
        }
      })
    },
  )

  addTool(
    'env_echo',
    'Returns process.env or a single env variable',
    { key: z.string().optional() },
    async ({ key }) => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify(key ? { [key]: process.env[key] ?? null } : process.env),
        },
      ],
    }),
  )

  addTool(
    'large_payload',
    'Returns a large text payload exceeding 10 MiB by default',
    { bytes: z.number().optional() },
    async ({ bytes }) => ({
      content: [{ type: 'text', text: 'x'.repeat(bytes ?? cfg.largePayloadBytes) }],
    }),
  )

  addTool(
    'trigger_list_changed',
    'Registers a dynamic tool and emits notifications/tools/list_changed',
    { toolName: z.string().optional() },
    async ({ toolName }) => {
      const dynName = toolName || 'dynamic_stdio_tool'
      if (!toolDefs.some((t) => t.name === dynName)) {
        addTool(dynName, 'Dynamically added tool', { input: z.string().optional() }, async ({ input }) => ({
          content: [{ type: 'text', text: `dynamic:${input ?? 'ok'}` }],
        }))
      }
      await mcpServer.sendToolListChanged()
      return { content: [{ type: 'text', text: `triggered:${dynName}` }] }
    },
  )

  if (cfg.includeLongTool) {
    addTool(
      'long.dotted.tool_name_for_truncation_and_collision_testing_1234567890',
      'Long dotted tool name for 64-char normalization testing',
      { value: z.string().optional() },
      async ({ value }) => ({
        content: [{ type: 'text', text: `long:${value ?? 'ok'}` }],
      }),
    )
  }

  if (cfg.pageSize > 0 || cfg.infiniteCursor) {
    const pageSize = cfg.pageSize > 0 ? cfg.pageSize : 2
    mcpServer.server.setRequestHandler(ListToolsRequestSchema, async (req) => {
      const cursor = req.params?.cursor
      if (cfg.infiniteCursor) {
        const start = cursor === 'loop' ? 0 : Number(cursor ?? '0') || 0
        const slice = toolDefs.slice(start, start + pageSize)
        return { tools: slice, nextCursor: 'loop' }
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

  let listChangedTimer
  if (cfg.listChangedMs > 0) {
    mcpServer.server.oninitialized = () => {
      listChangedTimer = setTimeout(() => {
        if (!toolDefs.some((t) => t.name === 'delayed_dynamic_tool')) {
          addTool('delayed_dynamic_tool', 'Delayed dynamic tool', {}, async () => ({
            content: [{ type: 'text', text: 'delayed' }],
          }))
        }
        try {
          mcpServer.sendToolListChanged()
        } catch {
          // ignore
        }
      }, cfg.listChangedMs)
    }
  }

  const transport = new StdioServerTransport()
  transport.onclose = () => {
    if (listChangedTimer) clearTimeout(listChangedTimer)
    cleanupChildren()
  }
  await mcpServer.connect(transport)
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
if (isMain) {
  runStdioServer().catch((err) => {
    process.stderr.write(`[mock-stdio] fatal: ${err?.stack ?? err}\n`)
    process.exit(1)
  })
}
