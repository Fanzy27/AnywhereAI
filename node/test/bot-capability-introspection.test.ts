/**
 * Regression suite for DeviceNode & Adapter capability introspection:
 *  1. Custom ACP profile extending `antigravity` advertises canonical `dialect: 'antigravity'` and `mcpServers: true`.
 *  2. DeviceNode adopts live HTTP-probed tools when CLI confirms MCP server `Connected` without enumerating `tools[]`,
 *     normalizes MCP tool-name prefix aliases (`mcp_anywhere_`, `anywhere:`, `anywhere-memory:`),
 *     and (0.2.0) gates `E_BOT_CIRCUIT_OPEN` on `expectedKernelTools` so plugin churn never trips the breaker
 *     while genuine missing kernel tools STILL strictly trip `E_BOT_CIRCUIT_OPEN`.
 *  3. Codex `inspectCapabilities()` polls through cold-start `connecting` state and parses both array `tools`
 *     and `{ type: 'Connected' }` `runtimeStatus`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { DeviceNode } from '../src/node.ts'
import { createCustomAcpAdapter } from '../src/adapters/acp.ts'
import { createCodexAdapter } from '../src/adapters/codex.ts'
import type { AdapterSession, AgentAdapter, LiveCapabilitySnapshot } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

test('Custom ACP profile extending antigravity advertises canonical dialect=antigravity and mcpServers=true', async () => {
  const adapter = createCustomAcpAdapter({
    id: 'agy-work',
    name: 'Antigravity Work',
    command: 'agy',
    args: ['acp'],
    extends: 'antigravity',
  })
  try {
    const caps = adapter.capabilities() as Record<string, unknown>
    assert.equal(caps['transport'], 'acp')
    assert.equal(caps['dialect'], 'antigravity', 'must advertise effective base dialect rather than profile id')
    assert.equal(caps['mcpServers'], true)
  } finally {
    await adapter.dispose()
  }
})

test('DeviceNode handles connected unenumerated MCP tools, alias prefixes, and 0.2.0 expectedKernelTools breaker isolation', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-cap-intro-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const projectDir = join(root, 'proj'); mkdirSync(projectDir, { recursive: true })
  const hub = await FakeHub.start()

  let liveHubTools = ['session_list', 'session_read', 'agent_send']
  let liveMemTools = ['memory_read', 'memory_write']
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const isMem = url.includes('/bots/')
    const tools = (isMem ? liveMemTools : liveHubTools).map((name) => ({ name }))
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch

  let nextSnap: LiveCapabilitySnapshot = {
    isolated: true,
    liveVerified: true,
    liveMcpProbed: false,
    mountedTools: [],
    mountedMemoryTools: [],
    mcpServerStatuses: [
      { name: 'anywhere', status: 'Connected', toolCount: 0 },
      { name: 'anywhere-memory', status: 'Ready', toolCount: 0 },
    ],
  }

  let emit: ((d: SessionEventDraft) => void) | undefined
  let seq = 0
  const sid = 'S_CAP_INTRO_1'
  let state: 'idle' | 'running' | 'closed' = 'idle'
  const session: AdapterSession = {
    sessionId: sid,
    engineRef: () => 'eng-cap-intro',
    whenEngineRef: () => Promise.resolve('eng-cap-intro'),
    state: () => state,
    canSteer: () => false,
    activeTasks: () => 0,
    pendingRequests: () => 0,
    onEvent: (fn) => { emit = fn; return () => { emit = undefined } },
    inspectCapabilities: async () => nextSnap,
    prompt: async (id, text) => {
      state = 'running'
      emit?.({ sessionId: sid, agentPath: [], kind: 'user_message', input: text, inputId: id, evidence: 'acknowledged', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      emit?.({ sessionId: sid, agentPath: [], kind: 'text_delta', text: 'ok', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      state = 'idle'
      emit?.({ sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
    },
    cancel: async () => { state = 'idle' },
    answer: async () => false,
    close: async () => { state = 'closed' },
  }
  const adapter: AgentAdapter = {
    kind: 'claude',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({
      fork: 'native',
      ask: ['snapshot'],
      steer: true,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: true,
      transport: 'sdk',
      mcpServers: true,
    }),
    open: async () => session,
    dispose: async () => {},
  }

  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir,
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace: projectDir } }),
    store: fileTokenStore(join(stateDir, 'token')),
    device: { name: 'mac-cap-intro', platform: 'macos', os: { name: 'darwin' }, app: { name: 'AnywhereAI', version: '0.2.0' } },
    agents: [{ id: 'claude', name: 'Claude Code', adapter }],
  })

  try {
    hub.pairCodes.add('cap-intro-code')
    await node.link.pair('cap-intro-code')
    await node.start()
    await waitFor(() => node.link.state() === 'online', 3_000, 'node online')

    await hub.call('node.session.open', {
      sessionId: sid,
      agentId: 'claude',
      mode: 'new',
      writes: true,
      cwd: projectDir,
      botRuntime: {
        botId: 'bot_cap_intro',
        botKind: 'custom',
        executorEngine: 'claude',
        botToken: 'aa_tok_cap_intro',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_cap_intro/mcp',
        externalMcpServers: [],
        expectedTools: ['session_list', 'session_read', 'agent_send'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
        isolated: true,
        strictMcp: true,
        permissionMode: 'full',
      },
    })

    // 1. CLI reports status='Connected'/'Ready' without enumerating `tools[]` -> adopts verified live HTTP probe tools!
    const resUnenum = (await hub.call('node.session.send', {
      sessionId: sid,
      inputId: randomUUID(),
      text: 'turn 1 unenumerated tools',
      when: 'now',
      contextEnvelope: {
        receiptId: 'inj_1',
        botId: 'bot_cap_intro',
        bundleHash: 'bh1',
        contractHash: 'ch1',
        sections: [],
        expectedTools: ['session_list', 'session_read', 'agent_send'],
        expectedKernelTools: ['session_list', 'session_read', 'agent_send'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
      },
    })) as { landed: string; code?: string }
    assert.equal(resUnenum.landed, 'prompt', `Unenumerated connected MCP must succeed via live probe: ${JSON.stringify(resUnenum)}`)

    // 2. CLI reports aliased MCP prefixes (`mcp_anywhere_`, `anywhere:`, `anywhere/`, `anywhere-memory:`)
    nextSnap = {
      isolated: true,
      liveVerified: true,
      liveMcpProbed: false,
      mountedTools: ['mcp_anywhere_session_list', 'anywhere:session_read', 'anywhere/agent_send'],
      mountedMemoryTools: ['mcp__anywhere_memory__memory_read', 'anywhere-memory:memory_write'],
      mcpServerStatuses: [
        { name: 'anywhere', status: 'connected', toolCount: 3 },
        { name: 'anywhere-memory', status: 'connected', toolCount: 2 },
      ],
    }
    const resAliased = (await hub.call('node.session.send', {
      sessionId: sid,
      inputId: randomUUID(),
      text: 'turn 2 aliased tools',
      when: 'now',
      contextEnvelope: {
        receiptId: 'inj_2',
        botId: 'bot_cap_intro',
        bundleHash: 'bh2',
        contractHash: 'ch2',
        sections: [],
        expectedTools: ['session_list', 'session_read', 'agent_send'],
        expectedKernelTools: ['session_list', 'session_read', 'agent_send'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
      },
    })) as { landed: string; code?: string }
    assert.equal(resAliased.landed, 'prompt', `Aliased MCP prefixes must succeed: ${JSON.stringify(resAliased)}`)

    // 3. (0.2.0) Plugin tool churn (`report_deliver` in expectedTools, NOT in expectedKernelTools) MUST NOT trip breaker!
    const resPluginChurn = (await hub.call('node.session.send', {
      sessionId: sid,
      inputId: randomUUID(),
      text: 'turn 3 plugin churn',
      when: 'now',
      contextEnvelope: {
        receiptId: 'inj_3',
        botId: 'bot_cap_intro',
        bundleHash: 'bh3',
        contractHash: 'ch3',
        sections: [],
        expectedTools: ['session_list', 'session_read', 'agent_send', 'report_deliver'],
        expectedKernelTools: ['session_list', 'session_read', 'agent_send'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
      },
    })) as { landed: string; code?: string }
    assert.equal(resPluginChurn.landed, 'prompt', `Missing plugin tool must not trip E_BOT_CIRCUIT_OPEN: ${JSON.stringify(resPluginChurn)}`)

    // 4. Genuine missing KERNEL tool (`agent_send` missing from CLI & live probe) MUST STILL trip E_BOT_CIRCUIT_OPEN!
    liveHubTools = ['session_list', 'session_read']
    const resKernelMissing = (await hub.call('node.session.send', {
      sessionId: sid,
      inputId: randomUUID(),
      text: 'turn 4 missing kernel tool',
      when: 'now',
      contextEnvelope: {
        receiptId: 'inj_4',
        botId: 'bot_cap_intro',
        bundleHash: 'bh4',
        contractHash: 'ch4',
        sections: [],
        expectedTools: ['session_list', 'session_read', 'agent_send'],
        expectedKernelTools: ['session_list', 'session_read', 'agent_send'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
      },
    })) as { landed: string; code?: string; reason?: string }
    assert.equal(resKernelMissing.landed, 'rejected')
    assert.equal(resKernelMissing.code, 'E_BOT_CIRCUIT_OPEN')
    assert.match(String(resKernelMissing.reason ?? ''), /agent_send/)
  } finally {
    globalThis.fetch = originalFetch
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex inspectCapabilities polls past cold-start connecting state and parses array tools + object runtimeStatus', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-codex-coldstart-')))
  const shim = join(dir, 'fake-codex.mjs')
  writeFileSync(
    shim,
    `#!/usr/bin/env node
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
let statusCalls = 0
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex-fake', version: '1.0.0' } } }) + '\\n')
    return
  }
  if (msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_cold_1' } } }) + '\\n')
    return
  }
  if (msg.method === 'mcpServerStatus/list') {
    statusCalls++
    if (statusCalls === 1) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          data: [
            { name: 'anywhere', runtimeStatus: { type: 'connecting' }, tools: [] },
            { name: 'anywhere-memory', runtimeStatus: 'pending', tools: null },
          ],
        },
      }) + '\\n')
      return
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        data: [
          { name: 'anywhere', runtimeStatus: { type: 'Connected' }, tools: [{ name: 'session_list' }, 'agent_send'] },
          { name: 'anywhere-memory', runtimeStatus: { status: 'Ready' }, tools: { memory_read: {} } },
        ],
      },
    }) + '\\n')
    return
  }
  if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n')
  }
})
`,
    'utf8',
  )
  chmodSync(shim, 0o755)

  const adapter = createCodexAdapter({ command: process.execPath, args: [shim] })
  try {
    const sess = await adapter.open({
      sessionId: 'ses_codex_cold_1',
      cwd: dir,
      mode: 'full',
      botRuntime: {
        botId: 'bot_codex_cold',
        botKind: 'custom',
        executorEngine: 'codex',
        botToken: 'tok_cold',
        mcpUrl: 'http://127.0.0.1:1/api/v1/mcp',
        memoryMcpUrl: 'http://127.0.0.1:1/api/v1/bots/bot_codex_cold/mcp',
        allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
        externalMcpServers: [],
        expectedTools: ['session_list', 'agent_send'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
        rootDir: join(dir, 'iso'),
        homeDir: join(dir, 'iso', 'home'),
        configDir: join(dir, 'iso', 'codex'),
        workspaceDir: dir,
        mcpConfigPath: join(dir, 'iso', 'codex', 'config.toml'),
        isolatedEnv: { HOME: join(dir, 'iso', 'home'), CODEX_HOME: join(dir, 'iso', 'codex') },
        permissionMode: 'full',
      },
    })
    const snap = await sess.inspectCapabilities!()
    assert.deepEqual(snap.mountedTools, ['mcp__anywhere__session_list', 'mcp__anywhere__agent_send'])
    assert.deepEqual(snap.mountedMemoryTools, ['mcp__anywhere-memory__memory_read'])
    assert.equal(snap.mcpServerStatuses.find((s) => s.name === 'anywhere')?.status, 'connected')
    assert.equal(snap.mcpServerStatuses.find((s) => s.name === 'anywhere-memory')?.status, 'ready')
    await sess.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
