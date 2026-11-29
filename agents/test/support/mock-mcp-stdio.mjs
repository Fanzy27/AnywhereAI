import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const modeArg = process.argv.find((a) => a.startsWith('--mode=')) ?? '--mode=happy'
const mode = modeArg.slice('--mode='.length)

if (mode === 'happy') {
  process.stdout.write('[banner] Mock MCP Stdio Server starting...\n')
  process.stdout.write('DEBUG: non-json stdout noise before JSON-RPC\n')
}

let grandchild = null
if (process.env.SPAWN_GRANDCHILD === '1') {
  const grandchildScript = process.env.TRAP_GRANDCHILD_SIGTERM === '1'
    ? 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'
    : 'setInterval(() => {}, 1000)'
  grandchild = spawn(process.execPath, ['-e', grandchildScript], {
    stdio: 'ignore',
    detached: false,
  })
  if (process.env.EXIT_PARENT_ON_SIGTERM === '1') {
    process.on('SIGTERM', () => {
      process.exit(0)
    })
  }
  if (process.env.PID_FILE) {
    writeFileSync(
      process.env.PID_FILE,
      JSON.stringify({ childPid: process.pid, grandchildPid: grandchild.pid }),
      'utf8',
    )
  }
}

if (mode === 'fail-stderr') {
  const bigErr = 'HEAD_NOISE:' + 'a'.repeat(18 * 1024) + '\nTAIL_FAILURE_MARKER\n'
  process.stderr.write(bigErr, () => {
    process.exit(2)
  })
} else {
  let dynamicAdded = false
  let failListRefresh = false
  const cancelledIds = []
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

  const send = (obj) => {
    process.stdout.write(JSON.stringify(obj) + '\n')
  }

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return
    }

    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'agents-mock-stdio', version: '1.0.0' },
          instructions: 'Mock stdio server instructions',
        },
      })
      return
    }

    if (msg.method === 'notifications/initialized') return

    if (msg.method === 'notifications/cancelled') {
      cancelledIds.push(msg.params?.requestId)
      return
    }

    if (msg.method === 'tools/list') {
      if (failListRefresh) {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: 'refresh failed intentionally' },
        })
        return
      }
      const cursor = msg.params?.cursor
      if (!cursor) {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'echo',
                description: 'Echoes text',
                inputSchema: { type: 'object', properties: { message: { type: 'string' } } },
              },
              {
                name: 'env_dump',
                description: 'Dumps selected env vars',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
            nextCursor: 'page-2',
          },
        })
        return
      }
      if (cursor === 'page-2') {
        const page2Tools = [
          {
            name: 'fail_tool',
            description: 'Returns isError: true',
            inputSchema: { type: 'object', properties: { reason: { type: 'string' } } },
          },
          {
            name: 'slow_tool',
            description: 'Sleeps until cancelled or done',
            inputSchema: { type: 'object', properties: { delayMs: { type: 'number' } } },
          },
          {
            name: 'super_long_tool_name_that_exceeds_the_sixty_four_character_limit_for_models',
            description: 'Long tool name test',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'trigger_list_changed',
            description: 'Triggers notifications/tools/list_changed',
            inputSchema: { type: 'object', properties: { failRefresh: { type: 'boolean' } } },
          },
          {
            name: 'get_cancelled',
            description: 'Returns cancelled request ids',
            inputSchema: { type: 'object', properties: {} },
          },
        ]
        if (dynamicAdded) {
          page2Tools.push({
            name: 'dynamic_tool',
            description: 'Added dynamically',
            inputSchema: { type: 'object', properties: {} },
          })
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { tools: page2Tools } })
        return
      }
    }

    if (msg.method === 'tools/call') {
      const { name, arguments: args = {} } = msg.params ?? {}
      if (name === 'echo') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: `stdio:${String(args.message ?? '')}` }] },
        })
        return
      }
      if (name === 'env_dump') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  AA_SECRET: process.env.AA_SECRET ?? null,
                  ANYWHERE_TOKEN: process.env.ANYWHERE_TOKEN ?? null,
                  DATABASE_URL: process.env.DATABASE_URL ?? null,
                  PGPASSWORD: process.env.PGPASSWORD ?? null,
                  JWT_SECRET: process.env.JWT_SECRET ?? null,
                  OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
                  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
                  DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY ?? null,
                  CANARY_SECRET: process.env.CANARY_SECRET ?? null,
                  MY_CUSTOM_PASSWORD: process.env.MY_CUSTOM_PASSWORD ?? null,
                  NODE_OPTIONS: process.env.NODE_OPTIONS ?? null,
                  DYLD_INSERT_LIBRARIES: process.env.DYLD_INSERT_LIBRARIES ?? null,
                  EXPLICIT_STDIO_ENV: process.env.EXPLICIT_STDIO_ENV ?? null,
                  PATH_SET: Boolean(process.env.PATH),
                }),
              },
            ],
          },
        })
        return
      }
      if (name === 'fail_tool') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `tool failed: ${String(args.reason ?? 'err')}` }],
          },
        })
        return
      }
      if (name === 'slow_tool') {
        const delayMs = typeof args.delayMs === 'number' ? args.delayMs : 5_000
        const t = setTimeout(() => {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: 'slow_done' }] },
          })
        }, delayMs)
        t.unref?.()
        return
      }
      if (name === 'get_cancelled') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify(cancelledIds) }] },
        })
        return
      }
      if (name === 'super_long_tool_name_that_exceeds_the_sixty_four_character_limit_for_models') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'long_ok' }] },
        })
        return
      }
      if (name === 'trigger_list_changed') {
        if (args.failRefresh === true) {
          failListRefresh = true
        } else {
          failListRefresh = false
          dynamicAdded = true
        }
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'triggered' }] },
        })
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: {} })
        return
      }
      if (name === 'dynamic_tool') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'dynamic_ok' }] },
        })
        return
      }
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Unknown tool: ${name}` },
      })
    }
  })
}
