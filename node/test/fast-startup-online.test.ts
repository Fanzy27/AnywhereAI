import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import type { AgentAdapter, CatalogInfo } from '../src/adapters/types.ts'
import { FakeHub } from './helpers/fake-hub.ts'

test('DeviceNode.start() connects online immediately without blocking on slow probeCapabilities/catalog, then enriches via core.node.update', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-fast-start-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()

  let releaseSlowProbes!: () => void
  const slowGate = new Promise<void>((resolve) => { releaseSlowProbes = resolve })
  let forkCap: 'none' | 'native' = 'none'
  let catalogCalls = 0

  const slowAdapter: AgentAdapter = {
    kind: 'codex',
    async detect() {
      return { found: true, signedIn: 'yes', version: '0.173.0' }
    },
    async probeCapabilities() {
      await slowGate
      forkCap = 'native'
    },
    async listModels() { return [] },
    async catalog(): Promise<CatalogInfo> {
      catalogCalls++
      await slowGate
      return {
        models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
        model: 'gpt-5.4',
        canSwitch: true,
        source: 'runtime',
      }
    },
    capabilities: () => ({
      fork: forkCap,
      ask: forkCap === 'native' ? ['fork'] : [],
      steer: true,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: true,
    }),
    dispose: async () => undefined,
    open: async () => { throw new Error('not opened in test') },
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
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'fast-mac', platform: 'macos', os: { name: 'darwin' }, app: { name: 'AnywhereAI', version: '0.1.2' } },
    agents: [{ id: 'codex', name: 'Codex', adapter: slowAdapter }],
  })

  try {
    hub.pairCodes.add('fast-code-1234')
    await node.link.pair('fast-code-1234')
    const t0 = Date.now()
    await node.start()
    const deadline = Date.now() + 2_000
    while (node.link.state() !== 'online' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    const elapsed = Date.now() - t0
    assert.equal(node.link.state(), 'online', 'DeviceNode must reach online immediately without waiting for slow probes')
    assert.ok(elapsed < 1_500, `Expected fast online connect (<1500ms), got ${elapsed}ms`)

    const initialHello = hub.hellos.at(-1)
    assert.ok(initialHello, 'Hub should receive initial core.hello')
    assert.equal(initialHello.node.agents[0]?.state, 'ready')
    assert.equal(initialHello.node.agents[0]?.engine.version, '0.173.0')

    // Release slow probes and verify background enrichment pushes core.node.update
    releaseSlowProbes()
    const enrichDeadline = Date.now() + 2_000
    while (Date.now() < enrichDeadline) {
      const latest = hub.updates.at(-1) as { agents?: Array<{ engine?: { model?: string }; capabilities?: { fork?: string } }> } | undefined
      if (latest?.agents?.[0]?.engine?.model === 'gpt-5.4' && latest.agents?.[0]?.capabilities?.fork === 'native') break
      await new Promise((r) => setTimeout(r, 20))
    }
    const enriched = hub.updates.at(-1) as { agents?: Array<{ engine?: { model?: string }; capabilities?: { fork?: string } }> } | undefined
    assert.equal(enriched?.agents?.[0]?.engine?.model, 'gpt-5.4')
    assert.equal(enriched?.agents?.[0]?.capabilities?.fork, 'native')

    // Concurrent on-demand catalog call reuses the cache/in-flight probe without spawning a second CLI
    const cat = await node.agentCatalog('codex')
    assert.equal(cat.model, 'gpt-5.4')
    assert.equal(catalogCalls, 1)
  } finally {
    releaseSlowProbes()
    await node.stop().catch(() => undefined)
    await hub.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})
