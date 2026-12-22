/**
 * Regression suite for DeviceNode isolated Bot executor resilience:
 *  1. `probeLiveMcpServerTools` classifies transient 5xx/network errors as `transient: true` (retrying twice)
 *     and deterministic 401/403 auth rejections as `transient: false` (zero retries).
 *  2. `ClaudeSession.close()` (normal idle reclaim) does NOT emit a spurious `exited` event with `signal SIGTERM`.
 *  3. `AcpSession.state()` returns `'closed'` immediately once the peer drops (`!isPeerAlive()`), and clean
 *     idle `exit(0)` with benign stderr emits `{ kind: 'exited', code: 0 }` without an error reason.
 *  4. `DeviceNode` `node.session.send` with isolated `botRuntime`:
 *     - Transparently reopens once when `inspectCapabilities()` reports `sessionDead: true` (no false `E_BOT_CIRCUIT_OPEN`).
 *     - Throws retryable `E_AGENT_UNAVAILABLE` on transient `502`/network MCP probe failures (no permanent circuit open).
 *     - Immediately returns `code: 'E_BOT_CIRCUIT_OPEN'` BEFORE prompting on deterministic `401 E_TOKEN_REVOKED`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import { createAcpAdapter } from '../src/adapters/acp.ts'
import { createClaudeAdapter } from '../src/adapters/claude.ts'
import type { AgentAdapter, LiveCapabilitySnapshot } from '../src/adapters/types.ts'
import { probeLiveMcpServerTools } from '../src/bot-executor-isolation.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

test('probeLiveMcpServerTools classifies 5xx/network as transient (with retries) and 401/403 as non-transient (zero retries)', async () => {
  let calls502 = 0
  const res502 = await probeLiveMcpServerTools('http://127.0.0.1:9/mcp', 'tok_test', {
    retries: 2,
    retryDelayMs: 5,
    fetchImpl: (async () => {
      calls502++
      return new Response('Bad Gateway', { status: 502 })
    }) as typeof fetch,
  })
  assert.equal(res502.ok, false)
  assert.equal(res502.status, 502)
  assert.equal(res502.transient, true)
  assert.equal(calls502, 3, '502 must be retried retries=2 times (3 total attempts)')

  let calls401 = 0
  const res401 = await probeLiveMcpServerTools('http://127.0.0.1:9/mcp', 'tok_revoked', {
    retries: 2,
    retryDelayMs: 5,
    fetchImpl: (async () => {
      calls401++
      return new Response(JSON.stringify({ error: { code: 'E_TOKEN_REVOKED', message: 'token was revoked' } }), { status: 401 })
    }) as typeof fetch,
  })
  assert.equal(res401.ok, false)
  assert.equal(res401.status, 401)
  assert.equal(res401.transient, false)
  assert.equal(calls401, 1, '401 auth rejection must NOT retry')

  let callsNet = 0
  const resNet = await probeLiveMcpServerTools('http://127.0.0.1:9/mcp', 'tok_test', {
    retries: 1,
    retryDelayMs: 5,
    fetchImpl: (async () => {
      callsNet++
      throw new Error('fetch failed: ECONNRESET')
    }) as typeof fetch,
  })
  assert.equal(resNet.ok, false)
  assert.equal(resNet.transient, true)
  assert.equal(callsNet, 2)
})

test('ClaudeSession.close() (idle reclaim) does not emit spurious exited(signal SIGTERM) event', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-claude-idle-close-'))
  try {
    const shim = join(dir, 'fake-claude.mjs')
    writeFileSync(
      shim,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-idle-1', tools: [] }) + '\\n')
rl.on('line', () => {})
setInterval(() => {}, 10_000)
`,
      'utf8',
    )
    chmodSync(shim, 0o755)

    const adapter = createClaudeAdapter(
      { command: process.execPath, args: [shim] },
      { transport: 'stream-json', idleReclaimMs: 0 },
    )
    const session = await adapter.open({ sessionId: 'ses_claude_idle_close', cwd: dir, mode: 'write' })
    const events: SessionEventDraft[] = []
    session.onEvent((e) => events.push(e))

    // Wait briefly so the child is up, then close() like normal idle reclaim
    await new Promise((r) => setTimeout(r, 80))
    await session.close()
    await new Promise((r) => setTimeout(r, 150))

    assert.equal(
      events.some((e) => e.kind === 'exited'),
      false,
      `Intentional ClaudeSession.close() must not emit exited, got: ${JSON.stringify(events)}`,
    )

    // P2-3b regression: close() during an in-flight inspectCapabilities() resolves promptly without hanging 13s
    const session2 = await adapter.open({ sessionId: 'ses_claude_inflight_close', cwd: dir, mode: 'write' })
    const t0 = Date.now()
    const inspectPromise = session2.inspectCapabilities!()
    await new Promise((r) => setTimeout(r, 40))
    await session2.close()
    await inspectPromise
    assert.ok(Date.now() - t0 < 2_000, 'close() must drain pendingInitRequests / pendingMcpStatusRequests immediately')
    await adapter.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ACP idle clean exit(0) with benign stderr omits error reason and dead-peer AcpSession reports closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-idle-stderr-'))
  try {
    const shim = join(dir, 'fake-acp.mjs')
    writeFileSync(
      shim,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
process.stderr.write('(node:1) ExperimentalWarning: benign startup warning\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } }) + '\\n')
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-idle-1' } }) + '\\n')
    // Exit cleanly with code 0 while session is completely idle
    setTimeout(() => process.exit(0), 60)
  }
})
`,
      'utf8',
    )
    chmodSync(shim, 0o755)

    const adapter = createAcpAdapter(
      { command: process.execPath, args: [shim] },
      { idleReclaimMs: 0, directSpawn: true, exitGraceMs: 200 },
    )
    const session = await adapter.open({ sessionId: 'ses_acp_idle_0', cwd: dir, mode: 'write' })
    const events: SessionEventDraft[] = []
    session.onEvent((e) => events.push(e))

    await waitFor(() => session.state() === 'closed', 4_000, 'acp session closed after clean exit')
    await waitFor(() => events.some((e) => e.kind === 'exited'), 4_000, 'acp exited event')

    const exitedEv = events.find((e) => e.kind === 'exited') as { kind: 'exited'; code?: number | null; reason?: string } | undefined
    assert.equal(exitedEv?.code, 0)
    assert.equal(exitedEv?.reason, undefined, `Clean idle exit(0) with benign stderr must not attach failure reason, got: ${JSON.stringify(exitedEv)}`)
    await adapter.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeviceNode node.session.send: reopens dead-peer Bot session, throws E_AGENT_UNAVAILABLE on transient 502 MCP probe, and trips E_BOT_CIRCUIT_OPEN on 401 E_TOKEN_REVOKED', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-bot-res-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()

  let mcpMode: 'ok' | '502' | '401' = 'ok'
  const mcpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume()
    req.on('end', () => {
      if (mcpMode === '502') {
        res.writeHead(502, { 'content-type': 'text/plain' })
        res.end('Bad Gateway')
        return
      }
      if (mcpMode === '401') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'E_TOKEN_REVOKED', message: 'token was revoked' } }))
        return
      }
      const isMem = (req.url ?? '').includes('/bots/')
      const tools = isMem ? [{ name: 'memory_read' }] : [{ name: 'session_list' }]
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools } }))
    })
  })
  await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', resolve))
  const mcpPort = (mcpServer.address() as { port: number }).port
  const mcpBase = `http://127.0.0.1:${String(mcpPort)}`

  let openCount = 0
  let promptCount = 0
  let forceNextInspectDead = false
  let forceConcurrentInspectDead = 0
  const adapter: AgentAdapter = {
    kind: 'acp',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({ fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, mcpServers: true, transport: 'acp' }),
    dispose: async () => undefined,
    async open(o) {
      openCount++
      const myOpen = openCount
      const emitter = new DraftEmitter(o.sessionId)
      let closed = false
      return {
        sessionId: o.sessionId,
        engineRef: () => `eng-${String(myOpen)}`,
        whenEngineRef: async () => `eng-${String(myOpen)}`,
        state: () => (closed ? 'closed' : 'idle'),
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb),
        async inspectCapabilities(): Promise<LiveCapabilitySnapshot> {
          if (forceConcurrentInspectDead > 0) {
            forceConcurrentInspectDead--
            await new Promise((r) => setTimeout(r, forceConcurrentInspectDead === 1 ? 10 : 60))
            return {
              liveVerified: true,
              liveMcpProbed: true,
              sessionDead: true,
              isolated: true,
              mountedTools: [],
              mountedMemoryTools: [],
              mcpServerStatuses: [
                { name: 'anywhere', status: 'disconnected', error: 'ACP executor process is not running', toolCount: 0 },
              ],
            }
          }
          if (forceNextInspectDead) {
            forceNextInspectDead = false
            return {
              liveVerified: true,
              liveMcpProbed: true,
              sessionDead: true,
              isolated: true,
              mountedTools: [],
              mountedMemoryTools: [],
              mcpServerStatuses: [
                { name: 'anywhere', status: 'disconnected', error: 'ACP executor process is not running', toolCount: 0 },
                { name: 'anywhere-memory', status: 'disconnected', error: 'ACP executor process is not running', toolCount: 0 },
              ],
            }
          }
          const rt = o.botRuntime!
          const [hp, mp] = await Promise.all([
            probeLiveMcpServerTools(`${mcpBase}/api/v1/mcp`, rt.botToken, { retries: 0 }),
            probeLiveMcpServerTools(`${mcpBase}/api/v1/bots/${rt.botId}/mcp`, rt.botToken, { retries: 0 }),
          ])
          return {
            liveVerified: true,
            liveMcpProbed: true,
            isolated: true,
            mountedTools: hp.ok ? [...hp.tools] : [],
            mountedMemoryTools: mp.ok ? [...mp.tools] : [],
            mcpServerStatuses: [
              hp.ok
                ? { name: 'anywhere', status: 'connected', toolCount: hp.tools.length }
                : { name: 'anywhere', status: 'failed', error: hp.error ?? 'unreachable', toolCount: 0, ...(hp.transient ? { transient: true } : {}) },
              mp.ok
                ? { name: 'anywhere-memory', status: 'connected', toolCount: mp.tools.length }
                : { name: 'anywhere-memory', status: 'failed', error: mp.error ?? 'unreachable', toolCount: 0, ...(mp.transient ? { transient: true } : {}) },
            ],
          }
        },
        async prompt() {
          promptCount++
          emitter.emit({ kind: 'turn_started' })
          emitter.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } })
        },
        cancel: async () => undefined,
        answer: async () => false,
        close: async () => { closed = true },
      }
    },
  }

  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir: join(root, 'state'),
    locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'res-test', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
    agents: [{ id: 'antigravity', name: 'Antigravity', kind: 'cli', adapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })

  try {
    hub.pairCodes.add('res-code-1')
    await node.link.pair('res-code-1')
    await node.start()
    await waitFor(() => hub.hellos.length > 0, 6_000, 'hello')

    const sessionId = 'ses_node_bot_res'
    const botId = 'session-opsd-node-test'
    await hub.call('node.session.open', {
      sessionId,
      agentId: 'antigravity',
      mode: 'new',
      writes: true,
      permissionMode: 'full',
      botRuntime: {
        botId,
        botKind: 'project',
        executorEngine: 'antigravity',
        botToken: 'tok_bot_res_test_1',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: `/api/v1/bots/${botId}/mcp`,
        externalMcpServers: [],
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
        permissionMode: 'full',
      },
    })
    assert.equal(openCount, 1)

    const envPayload = {
      receiptId: 'inj_test_1',
      botId,
      bundleHash: 'bh1',
      contractHash: 'ch1',
      sections: [],
      expectedTools: ['session_list'],
      expectedMemoryTools: ['memory_read'],
    }

    // (3a) Dead-peer snapshot on first inspectCapabilities -> Node reopens ONCE and succeeds!
    forceNextInspectDead = true
    mcpMode = 'ok'
    const resReopen = (await hub.call('node.session.send', {
      sessionId,
      inputId: randomUUID(),
      text: 'hello after dead peer',
      when: 'now',
      contextEnvelope: envPayload,
    })) as { landed: string; code?: string }
    assert.equal(resReopen.landed, 'prompt', `Dead-peer session must reopen cleanly, got: ${JSON.stringify(resReopen)}`)
    assert.equal(openCount, 2, 'must have reopened once')
    assert.equal(promptCount, 1)

    // (3a-race / P1-2) Two concurrent node.session.send calls racing on the same dead peer MUST NOT detach
    // `r.off` from the newly opened session `s1`: subsequent events on `s1` must still reach Hub!
    forceConcurrentInspectDead = 2
    const eventsBeforeRace = hub.eventsOf(sessionId).length
    const [raceA, raceB] = (await Promise.all([
      hub.call('node.session.send', {
        sessionId,
        inputId: randomUUID(),
        text: 'concurrent reopen A',
        when: 'now',
        contextEnvelope: envPayload,
      }),
      hub.call('node.session.send', {
        sessionId,
        inputId: randomUUID(),
        text: 'concurrent reopen B',
        when: 'now',
        contextEnvelope: envPayload,
      }),
    ])) as [{ landed: string }, { landed: string }]
    assert.equal(raceA.landed, 'prompt')
    assert.ok(raceB.landed === 'prompt' || raceB.landed === 'queue')
    await waitFor(
      () => hub.eventsOf(sessionId).slice(eventsBeforeRace).filter((e) => e.draft.kind === 'turn_ended').length >= 2,
      4_000,
      'newly reopened session must keep event listener attached after concurrent dead-peer race',
    )
    const expectedPromptCount = promptCount

    // (3b) Transient HTTP 502 on live MCP probe -> throws E_AGENT_UNAVAILABLE (NOT E_BOT_CIRCUIT_OPEN!)
    mcpMode = '502'
    await assert.rejects(
      () => hub.call('node.session.send', {
        sessionId,
        inputId: randomUUID(),
        text: 'during 502 blip',
        when: 'now',
        contextEnvelope: envPayload,
      }),
      (e: { code?: string; message?: string }) => e?.code === 'E_AGENT_UNAVAILABLE' && /502/.test(e.message ?? ''),
      'Transient HTTP 502 on MCP probe must surface as retryable E_AGENT_UNAVAILABLE',
    )
    assert.equal(promptCount, expectedPromptCount, 'must NOT prompt adapter when MCP probe failed')

    // (3c) Deterministic HTTP 401 E_TOKEN_REVOKED -> immediately returns rejected E_BOT_CIRCUIT_OPEN BEFORE prompting!
    mcpMode = '401'
    const res401 = (await hub.call('node.session.send', {
      sessionId,
      inputId: randomUUID(),
      text: 'after token revoke',
      when: 'now',
      contextEnvelope: envPayload,
    })) as { landed: string; code?: string; reason?: string }
    assert.equal(res401.landed, 'rejected')
    assert.equal(res401.code, 'E_BOT_CIRCUIT_OPEN')
    assert.match(res401.reason ?? '', /401|E_TOKEN_REVOKED/)
    assert.equal(promptCount, expectedPromptCount, 'must NOT prompt adapter on revoked token')
  } finally {
    await node.stop()
    await hub.close()
    await new Promise<void>((resolve) => mcpServer.close(() => resolve()))
    rmSync(root, { recursive: true, force: true })
  }
})
