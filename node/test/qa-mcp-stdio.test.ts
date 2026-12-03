import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeMcpTestResultSchema, type NodeMcpSyncParams } from '@anywhereai/protocol'
import { buildScrubbedStdioEnv, probeStdioMcpServer } from '../src/mcp.ts'
import { DeviceNode } from '../src/node.ts'
import type { AgentAdapter } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function dummyAdapter(kind = 'fake-super'): AgentAdapter {
  return {
    kind,
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    catalog: async () => ({ models: [], source: 'runtime', canSwitch: false }),
    capabilities: () => ({
      fork: 'none',
      ask: ['digest'],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: false,
    }),
    dispose: async () => undefined,
    open: async () => {
      throw new Error('not used')
    },
  }
}

describe('QA node/src/mcp.ts adversarial stdio probing & cleanup', () => {
  test('fails fast on stdout ReadBuffer overflow (>16 MiB without newline) and kills child + grandchild', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-qa-stdio-ovf-')))
    const pidFile = join(root, 'pids.json')
    const script = join(root, 'flood-stdout.mjs')
    writeFileSync(
      script,
      `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: false })
writeFileSync(process.env.PID_FILE, JSON.stringify({ childPid: process.pid, grandchildPid: g.pid }))
const chunk = Buffer.alloc(1024 * 1024, 'A')
for (let i = 0; i < 20; i++) {
  process.stdout.write(chunk)
}
setInterval(() => {}, 1000)
`,
    )

    try {
      const t0 = Date.now()
      const res = await probeStdioMcpServer({
        transport: 'stdio',
        command: process.execPath,
        args: [script],
        env: { PID_FILE: pidFile },
        timeoutMs: 10_000,
      })
      const elapsed = Date.now() - t0
      assert.equal(res.ok, false)
      assert.ok(elapsed < 5_000, `ReadBuffer overflow must fail fast instead of waiting for 10s timeout (took ${elapsed}ms)`)

      const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as { childPid: number; grandchildPid: number }
      await waitFor(() => !isPidAlive(pids.childPid) && !isPidAlive(pids.grandchildPid), 3_000, 'flood process tree dead')
      assert.equal(isPidAlive(pids.childPid), false)
      assert.equal(isPidAlive(pids.grandchildPid), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('redacts user env secrets echoed to stderr on crash and captures immediate crash stderr', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-qa-stdio-redact-')))
    const secretVal = 'super_secret_stdio_env_val_994411'
    const script = join(root, 'crash-echo.mjs')
    writeFileSync(
      script,
      `
process.stderr.write('FATAL: failed auth with token=' + process.env.MY_API_SECRET + '\\n')
process.exit(1)
`,
    )

    try {
      const res = await probeStdioMcpServer({
        transport: 'stdio',
        command: process.execPath,
        args: [script],
        env: { MY_API_SECRET: secretVal },
        timeoutMs: 5_000,
      })
      assert.equal(res.ok, false)
      assert.ok(res.error?.includes('FATAL: failed auth'), `stderr diagnostic must be captured; got: ${res.error}`)
      assert.ok(!res.error?.includes(secretVal), `env secret must be redacted in probe error; got: ${res.error}`)
      assert.ok(res.error?.includes('[redacted]'))
      assert.equal(NodeMcpTestResultSchema.safeParse(res).success, true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('kills surviving grandchild when stdio child crashes immediately with non-zero exit code', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-qa-stdio-crash-gc-')))
    const pidFile = join(root, 'pids.json')
    const script = join(root, 'crash-with-gc.mjs')
    writeFileSync(
      script,
      `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: false })
writeFileSync(process.env.PID_FILE, JSON.stringify({ childPid: process.pid, grandchildPid: g.pid }))
process.stderr.write('child crashed early\\n', () => process.exit(3))
`,
    )

    try {
      const res = await probeStdioMcpServer({
        transport: 'stdio',
        command: process.execPath,
        args: [script],
        env: { PID_FILE: pidFile },
        timeoutMs: 5_000,
      })
      assert.equal(res.ok, false)
      const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as { childPid: number; grandchildPid: number }
      await waitFor(() => !isPidAlive(pids.grandchildPid), 3_000, 'grandchild killed after early child crash')
      assert.equal(isPidAlive(pids.grandchildPid), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('bounds oversized tool schemas, huge descriptions, invalid/overlong tool names so NodeMcpTestResultSchema passes', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-qa-stdio-big-')))
    const script = join(root, 'huge-tools.mjs')
    writeFileSync(
      script,
      `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const t = line.trim()
  if (!t) return
  let msg
  try { msg = JSON.parse(t) } catch { return }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'S'.repeat(500), version: 'V'.repeat(200), title: 'T'.repeat(500) },
        instructions: 'I'.repeat(120_000),
      },
    }) + '\\n')
    return
  }
  if (msg.method === 'tools/list') {
    const hugeSchema = { type: 'object', properties: { blob: { type: 'string', description: 'X'.repeat(80_000) } } }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          { name: 'normal_huge_schema', description: 'D'.repeat(20_000), inputSchema: hugeSchema },
          { name: 'N'.repeat(250), description: 'overlong name tool', inputSchema: { type: 'object' } },
          { name: '', description: 'empty name tool', inputSchema: { type: 'object' } },
        ],
      },
    }) + '\\n')
  }
})
`,
    )

    try {
      const res = await probeStdioMcpServer({
        transport: 'stdio',
        command: process.execPath,
        args: [script],
        timeoutMs: 5_000,
      })
      assert.equal(res.ok, true, JSON.stringify(res))
      const parsed = NodeMcpTestResultSchema.safeParse(res)
      assert.equal(parsed.success, true, `result must satisfy NodeMcpTestResultSchema: ${JSON.stringify(parsed)}`)
      const hugeTool = res.tools?.find((t) => t.name === 'normal_huge_schema')
      assert.ok(hugeTool)
      assert.ok((hugeTool.description?.length ?? 0) <= 8_000)
      const schemaLen = JSON.stringify(hugeTool.inputSchema ?? {}).length
      assert.ok(schemaLen <= 32_768, `oversized inputSchema must be bounded (got ${schemaLen} bytes)`)
      assert.ok((res.tools ?? []).every((t) => t.name.length >= 1 && t.name.length <= 200))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('handles ENOENT command, invalid cwd, and scrubbed env safely', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-qa-stdio-err-')))
    const regularFile = join(root, 'not-a-dir.txt')
    writeFileSync(regularFile, 'hello')
    const prevKey = process.env['OPENAI_API_KEY']
    process.env['OPENAI_API_KEY'] = 'sk-parent-secret-must-not-leak'
    try {
      const env = buildScrubbedStdioEnv({
        GOOD_KEY: 'ok',
        'BAD=KEY': 'no',
        __proto__: 'pollute',
      } as Record<string, string>)
      assert.equal(env['OPENAI_API_KEY'], undefined)
      assert.equal(env['GOOD_KEY'], 'ok')
      assert.equal(env['BAD=KEY'], undefined)
      assert.equal(Object.prototype.hasOwnProperty.call(env, '__proto__'), false)

      const enoent = await probeStdioMcpServer({
        transport: 'stdio',
        command: '/nonexistent-binary-qa-mcp-12345',
        args: [],
        timeoutMs: 2_000,
      })
      assert.equal(enoent.ok, false)
      assert.ok(enoent.error)

      const relCwd = await probeStdioMcpServer({
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', ''],
        cwd: 'relative/path',
        timeoutMs: 2_000,
      })
      assert.equal(relCwd.ok, false)

      const fileCwd = await probeStdioMcpServer({
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', ''],
        cwd: regularFile,
        timeoutMs: 2_000,
      })
      assert.equal(fileCwd.ok, false)
    } finally {
      if (prevKey === undefined) delete process.env['OPENAI_API_KEY']
      else process.env['OPENAI_API_KEY'] = prevKey
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('DeviceNode node.mcp.sync reconciles additions, updates, stale removals, and idempotent duplicates cleanly', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-qa-node-reconcile-')))
    const homeDir = join(root, 'home'); mkdirSync(homeDir)
    const workspace = join(root, 'workspace'); mkdirSync(workspace)
    const hub = await FakeHub.start()

    const appliedRevs: NodeMcpSyncParams[] = []
    let failNext = false
    const locations = resolveLocations({
      homeDir,
      userDataDir: join(root, 'shell'),
      args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace },
    })
    const node = new DeviceNode({
      hubUrl: hub.url,
      homeDir,
      stateDir: join(root, 'state'),
      locations,
      store: fileTokenStore(join(root, 'token.json')),
      agents: [
        { id: 'chief', name: 'Anywhere', kind: 'super', adapter: dummyAdapter() },
        { id: 'bot_1', name: 'Helper', kind: 'server-bot', adapter: dummyAdapter() },
      ],
      tools: [],
      device: { name: 'qa-reconcile-node', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
      backoff: { baseMs: 20, capMs: 100 },
      onMcpSync: async (payload) => {
        if (failNext) {
          failNext = false
          throw new Error('simulated transient adapter failure')
        }
        appliedRevs.push(payload)
      },
    })

    try {
      hub.pairCodes.add('qa-reconcile-code')
      await node.link.pair('qa-reconcile-code')
      await node.start()
      await waitFor(() => hub.hellos.length === 1, 5_000, 'node hello')

      // 1) Initial mount for chief + bot_1
      const r1 = await hub.call('node.mcp.sync', {
        revision: 'bootX-1',
        agents: {
          chief: [{ serverId: 'mcp_1', slug: 'srv1', name: 'Srv 1', transport: 'streamable-http', url: 'http://127.0.0.1:19250/api/v1/mcp/relay/mcp_1' }],
          bot_1: [{ serverId: 'mcp_2', slug: 'srv2', name: 'Srv 2', transport: 'stdio', command: 'echo', args: ['hi'] }],
        },
      })
      assert.deepEqual(r1, { applied: true, agentCount: 2, revision: 'bootX-1' })

      // 2) Duplicate revision is idempotent no-op
      const rDup = await hub.call('node.mcp.sync', {
        revision: 'bootX-1',
        agents: { chief: [], bot_1: [] },
      })
      assert.deepEqual(rDup, { applied: false, agentCount: 2, revision: 'bootX-1' })
      assert.equal(appliedRevs.length, 1)

      // 3) Transient onMcpSync error does not wedge subsequent revision
      failNext = true
      await assert.rejects(() =>
        hub.call('node.mcp.sync', {
          revision: 'bootX-2',
          agents: { chief: [], bot_1: [] },
        }),
      )

      // 4) Next revision removes stale servers cleanly
      const r3 = await hub.call('node.mcp.sync', {
        revision: 'bootX-3',
        agents: { chief: [], bot_1: [] },
      })
      assert.deepEqual(r3, { applied: true, agentCount: 2, revision: 'bootX-3' })
      assert.equal(appliedRevs.length, 2)
      assert.deepEqual(appliedRevs[1]?.agents, { chief: [], bot_1: [] })
    } finally {
      await node.stop()
      await hub.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
