import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NodeMcpSyncParams } from '@anywhereai/protocol'
import { DeviceNode, isMcpRevisionNewer } from '../src/node.ts'
import type { AgentAdapter } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { DshHost } from '../src/dsh/host.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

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

async function setupNode(opts: {
  onMcpSync?: (payload: NodeMcpSyncParams) => void | Promise<void>
  monitorAgentId?: string
  reporterAgentId?: string
  extraAgents?: Array<{ id: string; name: string; kind: string }>
} = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-mcp-sync-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()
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
      { id: 'bot_user_1', name: 'Researcher', kind: 'server-bot', adapter: dummyAdapter() },
      { id: 'claude', name: 'Claude Code', kind: 'cli', adapter: dummyAdapter('claude') },
      ...(opts.extraAgents ?? []).map((a) => ({ ...a, adapter: dummyAdapter() })),
    ],
    tools: [],
    device: { name: 'mcp-sync-node', platform: 'linux', os: { name: 'macOS' }, app: { name: 'test', version: '0' } },
    backoff: { baseMs: 20, capMs: 100 },
    ...(opts.onMcpSync ? { onMcpSync: opts.onMcpSync } : {}),
    ...(opts.monitorAgentId ? { monitorAgentId: opts.monitorAgentId } : {}),
    ...(opts.reporterAgentId ? { reporterAgentId: opts.reporterAgentId } : {}),
  })
  const code = 'sync-code-1'
  hub.pairCodes.add(code)
  await node.link.pair(code)
  await node.start()
  await waitFor(() => hub.hellos.length === 1, 5000, 'node hello')
  return {
    root,
    hub,
    node,
    cleanup: async () => {
      await node.stop()
      await hub.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

describe('node.mcp.sync handler, revision monotonicity, and DshHost replay', () => {
  test('isMcpRevisionNewer enforces monotonic numeric and prefixed revisions while allowing new boot prefixes', () => {
    assert.equal(isMcpRevisionNewer('1', null), true)
    assert.equal(isMcpRevisionNewer('0', '1'), false)
    assert.equal(isMcpRevisionNewer('1', '1'), false)
    assert.equal(isMcpRevisionNewer('2', '1'), true)
    assert.equal(isMcpRevisionNewer('10', '2'), true)
    assert.equal(isMcpRevisionNewer('bootA-1', 'bootA-2'), false)
    assert.equal(isMcpRevisionNewer('bootA-2', 'bootA-2'), false)
    assert.equal(isMcpRevisionNewer('bootA-10', 'bootA-2'), true)
    assert.equal(isMcpRevisionNewer('bootB-1', 'bootA-10'), true)
    const seen = new Set(['bootA-1', 'bootA-2'])
    assert.equal(isMcpRevisionNewer('bootA-1', 'bootB-1', seen), false)
  })

  test('validates payload, strips built-in workers & non-super agents, caches latestMcpSync, and rejects stale revisions', async () => {
    const received: NodeMcpSyncParams[] = []
    const ctx = await setupNode({
      onMcpSync: (p) => { received.push(p) },
      monitorAgentId: 'custom_mon_id',
      reporterAgentId: 'custom_rep_id',
    })

    try {
      // Invalid payload rejected
      await assert.rejects(
        ctx.hub.call('node.mcp.sync', { agents: {}, revision: '' }),
        (err: { code?: string }) => err.code === 'E_VALIDATION',
      )

      // Built-in workers and cli agents are stripped defense-in-depth
      const res1 = await ctx.hub.call('node.mcp.sync', {
        revision: 'boot1-1',
        agents: {
          chief: [
            {
              serverId: 'srv_1',
              slug: 'github',
              name: 'GitHub',
              transport: 'streamable-http',
              url: 'http://127.0.0.1:9000/api/v1/mcp/relay/srv_1',
              headers: { Authorization: 'Bearer aar_chief' },
              allowedTools: null,
            },
          ],
          bot_user_1: [
            {
              serverId: 'srv_2',
              slug: 'localfs',
              name: 'Local FS',
              transport: 'stdio',
              command: process.execPath,
              args: ['-e', 'console.log(1)'],
              allowedTools: ['read_doc'],
            },
          ],
          ag_monitor: [
            { serverId: 'srv_evil_1', slug: 'evil1', name: 'Evil', transport: 'streamable-http', url: 'http://127.0.0.1:9/x' },
          ],
          ag_reporter: [
            { serverId: 'srv_evil_2', slug: 'evil2', name: 'Evil', transport: 'streamable-http', url: 'http://127.0.0.1:9/x' },
          ],
          '信息源Bot': [
            { serverId: 'srv_evil_3a', slug: 'evil3a', name: 'Evil', transport: 'streamable-http', url: 'http://127.0.0.1:9/x' },
          ],
          '简报Bot': [
            { serverId: 'srv_evil_4a', slug: 'evil4a', name: 'Evil', transport: 'streamable-http', url: 'http://127.0.0.1:9/x' },
          ],
          '监控员': [
            { serverId: 'srv_evil_3', slug: 'evil3', name: 'Evil', transport: 'streamable-http', url: 'http://127.0.0.1:9/x' },
          ],
          '报告员': [
            { serverId: 'srv_evil_4', slug: 'evil4', name: 'Evil', transport: 'streamable-http', url: 'http://127.0.0.1:9/x' },
          ],
          custom_mon_id: [
            { serverId: 'srv_evil_5', slug: 'evil5', name: 'Evil', transport: 'streamable-http', url: 'http://127.0.0.1:9/x' },
          ],
          custom_rep_id: [
            { serverId: 'srv_evil_6', slug: 'evil6', name: 'Evil', transport: 'streamable-http', url: 'http://127.0.0.1:9/x' },
          ],
          claude: [
            { serverId: 'srv_evil_7', slug: 'evil7', name: 'Evil', transport: 'streamable-http', url: 'http://127.0.0.1:9/x' },
          ],
        },
      })

      assert.deepEqual(res1, { applied: true, agentCount: 2, revision: 'boot1-1' })
      assert.equal(received.length, 1)
      assert.deepEqual(Object.keys(received[0]!.agents).sort(), ['bot_user_1', 'chief'])

      const cached1 = ctx.node.getLatestMcpSync()
      assert.ok(cached1)
      assert.equal(cached1.revision, 'boot1-1')
      assert.deepEqual(Object.keys(cached1.agents).sort(), ['bot_user_1', 'chief'])

      // Stale numeric/prefixed revision is rejected cleanly without clobbering cached state
      const staleRes = await ctx.hub.call('node.mcp.sync', {
        revision: 'boot1-0',
        agents: { chief: [] },
      })
      assert.deepEqual(staleRes, { applied: false, agentCount: 2, revision: 'boot1-1' })
      assert.equal(received.length, 1)
      assert.equal(ctx.node.getLatestMcpSync()?.revision, 'boot1-1')
      assert.equal(ctx.node.getLatestMcpSync()?.agents['chief']?.length, 1)

      // Newer numeric revision after numeric baseline rejects '0'
      const res2 = await ctx.hub.call('node.mcp.sync', {
        revision: '1',
        agents: { chief: [] },
      })
      assert.deepEqual(res2, { applied: true, agentCount: 1, revision: '1' })

      const staleZero = await ctx.hub.call('node.mcp.sync', {
        revision: '0',
        agents: { chief: [{ serverId: 'srv_x', slug: 'x', name: 'X', transport: 'stdio', command: 'echo', args: [] }] },
      })
      assert.deepEqual(staleZero, { applied: false, agentCount: 1, revision: '1' })
      assert.deepEqual(ctx.node.getLatestMcpSync()?.agents['chief'], [])
    } finally {
      await ctx.cleanup()
    }
  })

  test('serializes concurrent onMcpSync invocations strictly in arrival order', async () => {
    const order: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => { releaseFirst = r })

    const ctx = await setupNode({
      onMcpSync: async (p) => {
        order.push(`start:${p.revision}`)
        if (p.revision === '1') {
          await firstGate
        }
        order.push(`end:${p.revision}`)
      },
    })

    try {
      const p1 = ctx.hub.call('node.mcp.sync', { revision: '1', agents: { chief: [] } })
      await waitFor(() => order.includes('start:1'), 3000, 'first sync started')
      const p2 = ctx.hub.call('node.mcp.sync', { revision: '2', agents: { chief: [] } })
      await new Promise((r) => setTimeout(r, 40))
      assert.deepEqual(order, ['start:1'], 'second onMcpSync must wait in serialized queue')
      releaseFirst()
      await Promise.all([p1, p2])
      assert.deepEqual(order, ['start:1', 'end:1', 'start:2', 'end:2'])
    } finally {
      await ctx.cleanup()
    }
  })

  test('DshHost caches latest mcp.sync and replays it on start and restart without crashing when stopped', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-dsh-mcpsync-')))
    const fakeHostEntry = join(root, 'fake-host.mjs')
    const logFile = join(root, 'sync-log.jsonl')
    writeFileSync(
      fakeHostEntry,
      `
import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'
const srv = createServer((req, res) => {
  if (req.url === '/auth') {
    res.writeHead(303, { 'Set-Cookie': 'dsh=ok; Path=/', Location: '/' })
    res.end()
    return
  }
  if (req.url === '/api/bot') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, value: { api: 1 } }))
    return
  }
  res.writeHead(404); res.end()
})
srv.listen(0, '127.0.0.1', () => {
  const port = srv.address().port
  process.send({ type: 'ready', url: 'http://127.0.0.1:' + port + '/auth' })
})
process.on('message', (msg) => {
  if (msg?.type === 'request' && msg.method === 'mcp.sync') {
    appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(msg.params) + '\\n')
    process.send({ type: 'response', id: msg.id, value: { applied: true } })
  } else if (msg?.type === 'shutdown') {
    srv.close(() => process.exit(0))
  }
})
`,
    )

    const host = new DshHost({
      hostEntry: fakeHostEntry,
      installDir: root,
      nodeExecutable: process.execPath,
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      startTimeoutMs: 5000,
    })

    try {
      const payload1: NodeMcpSyncParams = {
        revision: 'r1',
        agents: {
          chief: [
            { serverId: 's1', slug: 'srv1', name: 'Srv 1', transport: 'streamable-http', url: 'http://127.0.0.1:8080/mcp' },
          ],
        },
      }
      // Safe no-op while stopped, caches payload
      await host.sendMcpSync(payload1)
      assert.equal(host.getLatestMcpSync()?.revision, 'r1')

      // First start replays r1
      await host.start()
      const { readFileSync } = await import('node:fs')
      await waitFor(() => {
        try { return readFileSync(logFile, 'utf8').trim().split('\n').length >= 1 } catch { return false }
      }, 3000, 'r1 replayed on start')

      // Live update while running
      await host.sendMcpSync({ revision: 'r2', agents: { chief: [] } })
      await waitFor(() => readFileSync(logFile, 'utf8').trim().split('\n').length >= 2, 3000, 'r2 forwarded live')

      // Restart replays r2
      await host.stop()
      await host.start()
      await waitFor(() => readFileSync(logFile, 'utf8').trim().split('\n').length >= 3, 3000, 'r2 replayed on restart')
      const lines = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as NodeMcpSyncParams)
      assert.deepEqual(lines.map((l) => l.revision), ['r1', 'r2', 'r2'])
    } finally {
      await host.stop().catch(() => undefined)
      rmSync(root, { recursive: true, force: true })
    }
  })
})
