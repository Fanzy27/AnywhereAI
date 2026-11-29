import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const modeArg = process.argv.find((a) => a.startsWith('--mode=')) ?? '--mode=happy'
const mode = modeArg.slice('--mode='.length)

if (mode === 'fail-stderr') {
  const bigErr = 'ERR_CHUNK: ' + 'x'.repeat(18 * 1024) + '\n'
  process.stderr.write(bigErr, () => {
    process.exit(2)
  })
} else if (mode === 'hang-tree') {
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    detached: false,
  })
  if (process.env.PID_FILE) {
    writeFileSync(process.env.PID_FILE, JSON.stringify({ childPid: process.pid, grandchildPid: grandchild.pid }), 'utf8')
  }
  setInterval(() => {}, 1000)
} else {
  if (mode === 'happy') {
    process.stdout.write('[banner] Mock MCP Stdio Server v1.0\n')
    process.stdout.write('WARNING: non-json diagnostic line before handshake\n')
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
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
      const capabilities = mode === 'no-tools' ? {} : { tools: {} }
      const envEcho = JSON.stringify({
        aaSecret: process.env.AA_TEST_SECRET ?? null,
        pgPass: process.env.PGPASSWORD ?? null,
        customKey: process.env.CUSTOM_KEY ?? null,
      })
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities,
            serverInfo: { name: 'mock-stdio-mcp', version: '1.2.3', title: 'Mock Stdio' },
            instructions: envEcho,
          },
        }) + '\n',
      )
      return
    }

    if (msg.method === 'notifications/initialized') {
      return
    }

    if (msg.method === 'tools/list') {
      const cursor = msg.params?.cursor
      if (mode === 'cycle') {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [{ name: 't1', description: 'tool 1', inputSchema: { type: 'object' } }],
              nextCursor: 'loop-cursor',
            },
          }) + '\n',
        )
        return
      }
      if (!cursor) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [{ name: 'alpha_tool', description: 'First tool', inputSchema: { type: 'object' } }],
              nextCursor: 'page-2',
            },
          }) + '\n',
        )
      } else {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [{ name: 'beta_tool', description: 'Second tool', inputSchema: { type: 'object' } }],
            },
          }) + '\n',
        )
      }
    }
  })
}
