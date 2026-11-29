import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DeviceNode } from '../src/node.ts'
import type { AgentAdapter } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { probeStdioMcpServer, terminateChildTree } from '../src/mcp.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const FIXTURE_PATH = join(__dirname, 'fixtures', 'mock-mcp-stdio.mjs')

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

describe('node.mcp.test stdio probe', () => {
  test('probes happy stdio server with non-JSON banner lines, pagination, and env scrubbing via DeviceNode RPC', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-mcp-node-')))
    const homeDir = join(root, 'home'); mkdirSync(homeDir)
    const workspace = join(root, 'workspace'); mkdirSync(workspace)
    const hub = await FakeHub.start()

    const prevSecret = process.env['AA_TEST_SECRET']
    const prevPg = process.env['PGPASSWORD']
    process.env['AA_TEST_SECRET'] = 'super-secret-should-not-leak'
    process.env['PGPASSWORD'] = 'pg-secret-should-not-leak'

    const dummyAdapter: AgentAdapter = {
      kind: 'fake-super',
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
      agents: [{ id: 'chief', name: 'Anywhere', kind: 'super', adapter: dummyAdapter }],
      tools: [],
      device: { name: 'mcp-node', platform: 'linux', os: { name: 'macOS' }, app: { name: 'test', version: '0' } },
      backoff: { baseMs: 20, capMs: 100 },
    })

    try {
      const code = 'mcp-code-1234'
      hub.pairCodes.add(code)
      await node.link.pair(code)
      await node.start()
      await waitFor(() => hub.hellos.length === 1, 5000, 'node hello')

      const res = await hub.call('node.mcp.test', {
        transport: 'stdio',
        command: process.execPath,
        args: [FIXTURE_PATH, '--mode=happy'],
        env: { CUSTOM_KEY: 'allowed-custom-val' },
        cwd: workspace,
        timeoutMs: 10_000,
      })

      assert.equal(res.ok, true, JSON.stringify(res))
      assert.equal(res.protocolVersion, '2025-11-25')
      assert.equal(res.serverInfo?.name, 'mock-stdio-mcp')
      assert.equal(res.serverInfo?.version, '1.2.3')
      assert.equal(res.tools?.length, 2)
      assert.deepEqual(
        res.tools.map((t: { name: string }) => t.name),
        ['alpha_tool', 'beta_tool'],
      )

      const echoed = JSON.parse(res.instructions) as { aaSecret: string | null; pgPass: string | null; customKey: string | null }
      assert.equal(echoed.aaSecret, null, 'parent AA_* env vars must be scrubbed')
      assert.equal(echoed.pgPass, null, 'parent PG* env vars must be scrubbed')
      assert.equal(echoed.customKey, 'allowed-custom-val', 'explicit user env must be passed')
    } finally {
      if (prevSecret === undefined) delete process.env['AA_TEST_SECRET']
      else process.env['AA_TEST_SECRET'] = prevSecret
      if (prevPg === undefined) delete process.env['PGPASSWORD']
      else process.env['PGPASSWORD'] = prevPg
      await node.stop()
      await hub.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('handles server without tools capability cleanly', async () => {
    const res = await probeStdioMcpServer({
      transport: 'stdio',
      command: process.execPath,
      args: [FIXTURE_PATH, '--mode=no-tools'],
      timeoutMs: 5_000,
    })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.deepEqual(res.tools, [])
  })

  test('captures bounded stderr on startup failure', async () => {
    const res = await probeStdioMcpServer({
      transport: 'stdio',
      command: process.execPath,
      args: [FIXTURE_PATH, '--mode=fail-stderr'],
      timeoutMs: 5_000,
    })
    assert.equal(res.ok, false)
    assert.ok(res.error?.includes('ERR_CHUNK:'))
    assert.ok(res.error?.includes('(truncated)'))
    assert.ok((res.error?.length ?? 0) <= 4_000)
  })

  test('detects pagination cursor cycle cleanly', async () => {
    const res = await probeStdioMcpServer({
      transport: 'stdio',
      command: process.execPath,
      args: [FIXTURE_PATH, '--mode=cycle'],
      timeoutMs: 5_000,
    })
    assert.equal(res.ok, false)
    assert.ok(res.error?.includes('pagination cursor cycle'))
  })

  test('times out hanging stdio server and terminates entire process tree including grandchild', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-mcp-tree-')))
    const pidFile = join(root, 'pids.json')
    try {
      const res = await probeStdioMcpServer({
        transport: 'stdio',
        command: process.execPath,
        args: [FIXTURE_PATH, '--mode=hang-tree'],
        env: { PID_FILE: pidFile },
        timeoutMs: 600,
      })

      assert.equal(res.ok, false)
      assert.ok(res.error?.includes('timed out'))

      const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as { childPid: number; grandchildPid: number }
      // Give OS a brief tick to reap killed processes if needed
      await waitFor(() => !isPidAlive(pids.childPid) && !isPidAlive(pids.grandchildPid), 2000, 'process tree dead')
      assert.equal(isPidAlive(pids.childPid), false, 'child PID must be dead')
      assert.equal(isPidAlive(pids.grandchildPid), false, 'grandchild PID must be dead')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('terminateChildTree kills SIGTERM-trapping grandchild with SIGKILL when direct child exits 0 on SIGTERM', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-mcp-trap-')))
    const pidFile = join(root, 'pids.json')
    try {
      const child = spawn(
        process.execPath,
        [
          '-e',
          `
            const { spawn } = require('node:child_process');
            const { writeFileSync } = require('node:fs');
            const g = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: false });
            writeFileSync(process.env.PID_FILE, JSON.stringify({ childPid: process.pid, grandchildPid: g.pid }));
            process.on('SIGTERM', () => process.exit(0));
            setInterval(() => {}, 1000);
          `,
        ],
        {
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, PID_FILE: pidFile },
        },
      )
      await waitFor(() => {
        try {
          const parsed = JSON.parse(readFileSync(pidFile, 'utf8'))
          return typeof parsed.grandchildPid === 'number'
        } catch {
          return false
        }
      }, 2000, 'pid file written')
      const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as { childPid: number; grandchildPid: number }
      await new Promise((r) => setTimeout(r, 80))

      await terminateChildTree(child, 100)
      await waitFor(() => !isPidAlive(pids.childPid) && !isPidAlive(pids.grandchildPid), 2000, 'trapping grandchild killed')
      assert.equal(isPidAlive(pids.childPid), false)
      assert.equal(isPidAlive(pids.grandchildPid), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('standalone process: terminateChildTree completes top-level await (status 0) and kills SIGTERM-trapping grandchild without keepalive', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-mcp-standalone-')))
    const pidFile = join(root, 'pids.json')
    const runnerPath = join(root, 'runner.mjs')
    const mcpUrl = pathToFileURL(join(__dirname, '..', 'src', 'mcp.ts')).href

    writeFileSync(
      runnerPath,
      [
        `import { spawn } from 'node:child_process';`,
        `import { readFileSync } from 'node:fs';`,
        `import { terminateChildTree } from ${JSON.stringify(mcpUrl)};`,
        `const childScript = [`,
        `  "const { spawn } = require('node:child_process');",`,
        `  "const { writeFileSync } = require('node:fs');",`,
        `  "const g = spawn(process.execPath, ['-e', 'process.on(\\"SIGTERM\\", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: false });",`,
        `  "writeFileSync(process.env.PID_FILE, JSON.stringify({ childPid: process.pid, grandchildPid: g.pid }));",`,
        `  "process.on('SIGTERM', () => process.exit(0));",`,
        `  "setInterval(() => {}, 1000);"`,
        `].join('\\n');`,
        `const child = spawn(process.execPath, ['-e', childScript], {`,
        `  detached: process.platform !== 'win32',`,
        `  stdio: ['pipe', 'pipe', 'pipe'],`,
        `  env: { ...process.env, PID_FILE: ${JSON.stringify(pidFile)} },`,
        `});`,
        `while (true) {`,
        `  try {`,
        `    const parsed = JSON.parse(readFileSync(${JSON.stringify(pidFile)}, 'utf8'));`,
        `    if (typeof parsed.grandchildPid === 'number') break;`,
        `  } catch {}`,
        `  await new Promise((r) => setTimeout(r, 15));`,
        `}`,
        `await new Promise((r) => setTimeout(r, 100));`,
        `await terminateChildTree(child, 120);`,
        `console.log('RUNNER_B_DONE');`,
      ].join('\n'),
      'utf8',
    )

    let pids: { childPid: number; grandchildPid: number } | undefined
    try {
      const res = spawnSync(process.execPath, [runnerPath], { encoding: 'utf8', timeout: 10_000 })
      const parsedPids = JSON.parse(readFileSync(pidFile, 'utf8')) as { childPid: number; grandchildPid: number }
      pids = parsedPids

      assert.equal(res.status, 0, `expected exit 0, got ${res.status}; stderr=${res.stderr}`)
      assert.equal(res.stdout.trim(), 'RUNNER_B_DONE')
      assert.equal(res.stderr.trim(), '')
      assert.throws(() => process.kill(parsedPids.grandchildPid, 0), { code: 'ESRCH' })
      assert.equal(isPidAlive(parsedPids.childPid), false)
      assert.equal(isPidAlive(parsedPids.grandchildPid), false)
    } finally {
      if (pids) {
        try { process.kill(pids.grandchildPid, 'SIGKILL') } catch { /* gone */ }
      }
      rmSync(root, { recursive: true, force: true })
    }
  })
})
