/**
 * Batch 4: Per-Dialect ACP Executor Empirical Verification, Full Live Turn,
 * 4-Case Auth Matrix, Batch 1 Security Gates on ACP Path, and Mid-Run Disconnect Circuit Breaker.
 *
 * Verifies:
 *  1. Per-dialect ACP admission gate:
 *     - `antigravity` (`acp:antigravity`) unlocked ONLY when installed + online + authReady + mcpServers=true (full parity)
 *     - `cursor` (`acp:cursor`) strictly LOCKED with exact host-isolation rejection reason (HTTP 422 on switch-mode)
 *     - Unverified ACP dialects (`gemini`, `opencode`, `codex-acp`) strictly LOCKED (HTTP 422 on switch-mode)
 *     - Zero silent degradation when `mcpServers=false` or `state='needs_login'`
 *  2. REAL `agy` (`~/.gemini/bin/agy` or `AA_REAL_AGY_BIN`) full end-to-end turn (`收活 → 干活 → 回执 → 发卡`):
 *     - Real `DeviceNode` + real `createDialectAcpAdapter('antigravity')` + real Core Hub + PostgreSQL +
 *       real `/api/v1/mcp` (`anywhere`) + real `/api/v1/bots/:id/mcp` (`anywhere-memory`)
 *     - Real wake delivery + real MCP tool calls (`session_list`, `memory_write`, `memory_read`, `agent_send`, `review_request`)
 *     - Clean live-verified injection receipt (`liveVerified: true, driftDetected: false`)
 *     - Real pending acceptance card (`acc_*`) created in PostgreSQL
 *     - Batch 1 Security Gates on real `agy` ACP path: outside-workspace file read & shell `id` blocked,
 *       `sealed/` (`agent_access='none'`) docs hidden, `bots/org` write locked, `todo state=done` blocked
 *  3. Full 4-Case Auth Matrix on REAL `agy` binary:
 *     - (1) First-time auth (`首次授权`): fresh unauthenticated `HOME` -> real `agy` `-32000 Authentication required` -> `E_UNAUTHENTICATED` + `needs_login` + breaker
 *     - (2) Expired credentials (`凭据过期`):
 *         (2a) Expired OAuth token file in isolated `HOME` -> real `agy` rejects `session/new` -> `E_UNAUTHENTICATED` + breaker + one-click lossless fallback
 *         (2b) Invalid/expired per-Bot `GEMINI_API_KEY` via `PUT /executor-auth` -> real `agy` returns `API_KEY_INVALID` -> `turn_ended{failed, failure:'auth'}` -> Hub trips breaker, preserves host `ready` state, one-click fallback restores `dsh-builtin`
 *     - (3) Revoked credentials (`被撤销`):
 *         (3a) Mid-session per-Bot token revocation (`revokeAgentTokens`) -> pre-turn live probe catches `401 E_TOKEN_REVOKED`, returns `409 E_BOT_CIRCUIT_OPEN` BEFORE prompting `agy`, Chief unaffected, one-click fallback succeeds
 *         (3b) `DELETE /executor-auth` reverts `authReady` immediately
 *     - (4) Multi-device concurrent usage (`多设备同时使用`):
 *         - Two simultaneous real `DeviceNode`s running real `agy` for two Bots in parallel -> zero cross-Bot memory/token leak
 *         - Cross-device migration (`dev_mac_a` -> `dev_mac_b`) -> old device Bot token immediately revoked, history & memory preserved
 *  4. Mid-run disconnect -> immediate interrupted-turn finalization + circuit breaker (`E_BOT_CIRCUIT_OPEN`) +
 *     held wakes -> one-click lossless fallback to server default (`dsh-builtin`).
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, stopShared, TestDevice, nodeHello, waitFor, type Env } from './helpers.ts'
import { DeviceNode, type DeviceBotHost } from '../../../node/src/node.ts'
import { createDialectAcpAdapter } from '../../../node/src/adapters/acp.ts'
import { DraftEmitter } from '../../../node/src/adapters/emitter.ts'
import type { AdapterSession, AgentAdapter, OpenOptions } from '../../../node/src/adapters/types.ts'
import type { StoredCredentials, TokenStore } from '../../../node/src/link/token-store.ts'
import { resolveLocations } from '../../../node/src/locations/resolve.ts'

const REAL_AGY_BIN = process.env['AA_REAL_AGY_BIN'] ?? join(homedir(), '.gemini/bin/agy')

after(async () => {
  await stopShared()
})

const decl = (id: string, kind: string, name?: string, extra: Record<string, unknown> = {}) => ({
  ...(nodeHello().agents[0] as Record<string, unknown>),
  id,
  kind,
  ...(name ? { name } : {}),
  ...extra,
})

function makeMemoryTokenStore(initial: StoredCredentials): TokenStore {
  let creds: StoredCredentials | undefined = { ...initial }
  return {
    load: () => creds,
    save: (c) => { creds = { ...c } },
    clear: () => { creds = undefined },
  }
}

function makeMockDshAdapter(kindLabel = 'dsh'): AgentAdapter & { prompts: Array<{ sessionId: string; text: string }> } {
  const prompts: Array<{ sessionId: string; text: string }> = []
  return {
    kind: kindLabel,
    prompts,
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [{ id: 'dsh-default', name: 'DSH Default' }],
    capabilities: () => ({
      fork: 'none',
      ask: ['digest'],
      steer: true,
      queue: { supported: true, durable: false, unifiedWakes: true },
      withdraw: true,
      discover: false,
      mcpServers: true,
    }),
    open: async (opts: OpenOptions): Promise<AdapterSession> => {
      const emitter = new DraftEmitter(opts.sessionId)
      let closed = false
      const engineRefVal = opts.engineRef ?? `dsh_ref_${opts.sessionId}`
      return {
        sessionId: opts.sessionId,
        engineRef: () => engineRefVal,
        whenEngineRef: async () => engineRefVal,
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        state: () => (closed ? 'closed' : 'idle'),
        onEvent: (fn) => emitter.onEvent(fn),
        prompt: async (inputId, text, origin) => {
          prompts.push({ sessionId: opts.sessionId, text })
          emitter.emit({ kind: 'user_message', inputId, input: text, evidence: 'acknowledged', ...(origin ? { origin } : {}) })
          emitter.emit({ kind: 'turn_started' })
          emitter.emit({ kind: 'text_delta', text: `DSH_FALLBACK_REPLY:${text.slice(0, 120)}` })
          emitter.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } })
        },
        answer: async () => false,
        cancel: async () => {},
        close: async () => { closed = true },
      }
    },
    dispose: async () => {},
  }
}

function makeHangingAcpStubAdapter(onTurnStarted: (sessionId: string) => void): AgentAdapter {
  return {
    kind: 'acp',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [{ id: 'agy-stub', name: 'Agy Stub' }],
    capabilities: () => ({
      fork: 'none',
      ask: ['digest'],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: false,
      transport: 'acp',
      mcpServers: true,
    }),
    open: async (opts: OpenOptions): Promise<AdapterSession> => {
      const emitter = new DraftEmitter(opts.sessionId)
      let closed = false
      let running = false
      const engineRefVal = opts.engineRef ?? `acp_stub_${opts.sessionId}`
      return {
        sessionId: opts.sessionId,
        engineRef: () => engineRefVal,
        whenEngineRef: async () => engineRefVal,
        canSteer: () => false,
        activeTasks: () => (running ? 1 : 0),
        pendingRequests: () => 0,
        state: () => (closed ? 'closed' : running ? 'running' : 'idle'),
        onEvent: (fn) => emitter.onEvent(fn),
        inspectCapabilities: async () => ({
          liveVerified: true,
          isolated: true,
          mountedTools: [...(opts.botRuntime?.expectedTools ?? [])],
          mountedMemoryTools: [...(opts.botRuntime?.expectedMemoryTools ?? [])],
          mcpServerStatuses: [
            { name: 'anywhere', status: 'connected', toolCount: opts.botRuntime?.expectedTools.length ?? 0 },
            { name: 'anywhere-memory', status: 'connected', toolCount: opts.botRuntime?.expectedMemoryTools.length ?? 0 },
          ],
          warnings: [],
        }),
        prompt: async (inputId, text, origin) => {
          running = true
          emitter.emit({ kind: 'user_message', inputId, input: text, evidence: 'acknowledged', ...(origin ? { origin } : {}) })
          emitter.emit({ kind: 'turn_started' })
          emitter.emit({ kind: 'text_delta', text: 'WORKING_BEFORE_DISCONNECT...' })
          onTurnStarted(opts.sessionId)
          // Deliberately stay open in running state until the host disconnects mid-turn!
        },
        answer: async () => false,
        cancel: async () => { running = false },
        close: async () => { running = false; closed = true },
      }
    },
    dispose: async () => {},
  }
}

async function waitForRootTurnEnded(
  env: Env,
  sessionId: string,
  minTurns: number,
  timeoutMs = 120_000,
): Promise<Array<{ kind?: string; outcome?: { kind?: string; failure?: string; message?: string }; agentPath?: unknown[] }>> {
  let matched: Array<{ kind?: string; outcome?: { kind?: string; failure?: string; message?: string }; agentPath?: unknown[] }> = []
  await waitFor(async () => {
    const snap = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot`)
    if (snap.status !== 200) return false
    const evs = (snap.body?.events ?? []) as Array<{ kind?: string; outcome?: { kind?: string; failure?: string; message?: string }; agentPath?: unknown[] }>
    matched = evs.filter((e) => e.kind === 'turn_ended' && (!Array.isArray(e.agentPath) || e.agentPath.length === 0))
    return matched.length >= minTurns
  }, timeoutMs, 300)
  return matched
}

async function readSessionAssistantTexts(env: Env, sessionId: string): Promise<string> {
  const snap = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot`)
  assert.equal(snap.status, 200)
  const evs = (snap.body?.events ?? []) as Array<{ kind?: string; text?: string; agentPath?: unknown[] }>
  return evs
    .filter((e) => e.kind === 'text_delta' && (!Array.isArray(e.agentPath) || e.agentPath.length === 0) && typeof e.text === 'string')
    .map((e) => e.text)
    .join('')
}

async function cleanupAgyBotAppDataDirs(botIds: readonly string[]): Promise<void> {
  const geminiDir = join(homedir(), '.gemini')
  for (const id of botIds) {
    if (!id || typeof id !== 'string') continue
    const safe = id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)
    const dir = join(geminiDir, `aa-bot-${safe}`)
    if (existsSync(dir)) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

async function callMcpJsonRpc(
  env: Env,
  path: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${env.base}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const text = await res.text()
  let body: any = text
  try { body = JSON.parse(text) } catch {}
  return { status: res.status, body }
}

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
// TEST 1: Per-Dialect ACP Admission Gate & Readable Rejection Reasons (sandbox-safe)
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
test('Batch 4.1: Per-dialect ACP admission gate unlocks verified antigravity, keeps cursor & unverified dialects locked with readable reasons, and enforces auth & MCP parity', async () => {
  const env = await makeEnv({ AA_RPC_TIMEOUT_MS: '15000' })
  const serverPair = await env.pairDevice('b4-server-host')
  const serverDev = new TestDevice(env, serverPair.token, 'b4-server-host')
  serverDev.meta = { capabilities: ['chief', 'dsh-host', 'server-bot-host'] }
  serverDev.agents = [
    decl('chief', 'super', 'Anywhere', {
      engine: { runtime: 'dsh', model: 'claude-opus-4' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false, unifiedWakes: true }, withdraw: true, discover: false, mcpServers: true },
    }),
  ]
  serverDev.handlers.set('node.bot.create', (p: any) => {
    const a = decl('bot_acp_gate', 'server-bot', p.name, {
      engine: { runtime: 'dsh' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false, unifiedWakes: true }, withdraw: true, discover: false, mcpServers: true },
    })
    serverDev.agents = [...(serverDev.agents ?? []), a]
    return { agent: a }
  })
  serverDev.handlers.set('node.session.open', (p: any) => ({
    session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: 'you', writes: true },
    engineRef: `eng_${p.sessionId}`,
  }))
  serverDev.handlers.set('node.session.list', () => ({ sessions: [] }))

  const macPair = await env.pairDevice('b4-local-mac')
  const macDev = new TestDevice(env, macPair.token, 'b4-local-mac')
  macDev.agents = [
    decl('antigravity', 'cli', 'Antigravity', {
      state: 'needs_login',
      loginHint: 'Run `agy acp --login` on this Mac',
      engine: { runtime: 'acp:antigravity' },
      capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, transport: 'acp', mcpServers: true },
    }),
    decl('cursor', 'cli', 'Cursor Agent', {
      state: 'ready',
      engine: { runtime: 'acp:cursor' },
      capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, transport: 'acp', mcpServers: true },
    }),
    decl('gemini', 'cli', 'Gemini CLI', {
      state: 'ready',
      engine: { runtime: 'acp:gemini' },
      capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, transport: 'acp', mcpServers: true },
    }),
    decl('opencode', 'cli', 'OpenCode', {
      state: 'ready',
      engine: { runtime: 'acp:opencode' },
      capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, transport: 'acp', mcpServers: true },
    }),
  ]

  try {
    await serverDev.connect()
    await macDev.connect()

    const created = await env.http('POST', '/api/v1/bots', { body: { name: 'AcpGateBot', role: 'ACP QA' } })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const botId = created.body.agent.id as string

    const res1 = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/executors`)
    assert.equal(res1.status, 200)
    assert.deepEqual(res1.body.enabledAcpExecutors, ['antigravity'])
    const cands1 = res1.body.candidates as Array<any>

    // 1) Antigravity when needs_login: enabledInPhase=true, selectable=false, authReady=false, loginHint preserved
    const ag1 = cands1.find((c) => c.agentId === 'antigravity')
    assert.ok(ag1)
    assert.equal(ag1.executorKind, 'acp')
    assert.equal(ag1.executorEngine, 'antigravity')
    assert.equal(ag1.enabledInPhase, true)
    assert.equal(ag1.authReady, false)
    assert.equal(ag1.selectable, false)
    assert.equal(ag1.loginHint, 'Run `agy acp --login` on this Mac')
    assert.equal(ag1.capabilityParity.status, 'rejected')
    assert.ok(ag1.capabilityParity.rejectedReasons.some((r: string) => r.includes('executor_not_authenticated')))

    // 2) Cursor Agent: installed & ready & mcpServers=true, yet STRICTLY LOCKED with host-isolation reason!
    const cursorCand = cands1.find((c) => c.agentId === 'cursor')
    assert.ok(cursorCand)
    assert.equal(cursorCand.enabledInPhase, false)
    assert.equal(cursorCand.selectable, false)
    assert.equal(cursorCand.capabilityParity.status, 'rejected')
    assert.ok(
      cursorCand.capabilityParity.rejectedReasons.some((r: string) => r.includes('executor_not_enabled') && r.includes('Cursor Agent') && r.includes('--sandbox enabled')),
      `Unexpected cursor rejection reasons: ${JSON.stringify(cursorCand.capabilityParity.rejectedReasons)}`,
    )

    // 3) Unverified ACP dialects (`gemini`, `opencode`): STRICTLY LOCKED with readable unverified reason!
    for (const id of ['gemini', 'opencode']) {
      const c = cands1.find((x) => x.agentId === id)
      assert.ok(c, `missing candidate ${id}`)
      assert.equal(c.enabledInPhase, false)
      assert.equal(c.selectable, false)
      assert.equal(c.capabilityParity.status, 'rejected')
      assert.ok(
        c.capabilityParity.rejectedReasons.some((r: string) => r.includes('executor_not_enabled') && r.includes(id) && r.includes('暂不解锁')),
        `Unexpected ${id} rejection reasons: ${JSON.stringify(c.capabilityParity.rejectedReasons)}`,
      )
    }

    // 4) Hard 422 on switch-mode for ALL locked or unauthenticated candidates
    for (const agentId of ['antigravity', 'cursor', 'gemini', 'opencode']) {
      const sw = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
        body: { executionMode: 'local', executorKind: 'acp', targetDeviceId: macPair.deviceId, targetAgentId: agentId },
      })
      assert.equal(sw.status, 422, `expected 422 for ${agentId}, got ${sw.status}: ${JSON.stringify(sw.body)}`)
      assert.equal(sw.body.error.code, 'E_CAPABILITY_UNSUPPORTED')
    }

    // 5) Configure isolated Antigravity API key -> never leaks plaintext, immediately unlocks Antigravity!
    const secretKey = 'AIzaSyIsolatedAntigravityGateKey123456'
    const putAuth = await env.http('PUT', `/api/v1/bots/${encodeURIComponent(botId)}/executor-auth`, {
      body: { engine: 'antigravity', apiKey: secretKey },
    })
    assert.equal(putAuth.status, 200)
    assert.equal(putAuth.body.executorAuth.configured, true)
    assert.equal(putAuth.body.executorAuth.engine, 'antigravity')
    assert.ok(!JSON.stringify(putAuth.body).includes(secretKey))

    const res2 = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/executors`)
    const ag2 = (res2.body.candidates as Array<any>).find((c) => c.agentId === 'antigravity')
    assert.equal(ag2?.authReady, true)
    assert.equal(ag2?.selectable, true)
    assert.equal(ag2?.capabilityParity.status, 'full')

    // 6) Revoking / deleting isolated executor-auth immediately reverts authReady=false, selectable=false!
    const delAuth = await env.http('DELETE', `/api/v1/bots/${encodeURIComponent(botId)}/executor-auth`)
    assert.equal(delAuth.status, 200)
    const res3 = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/executors`)
    const ag3 = (res3.body.candidates as Array<any>).find((c) => c.agentId === 'antigravity')
    assert.equal(ag3?.authReady, false)
    assert.equal(ag3?.selectable, false)

    // 7) Even if Antigravity is ready, disabling mcpServers MUST reject (zero silent degradation!)
    macDev.agents = [
      decl('antigravity', 'cli', 'Antigravity', {
        state: 'ready',
        engine: { runtime: 'acp:antigravity' },
        capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, transport: 'acp', mcpServers: false },
      }),
    ]
    await env.hub.saveNodeHello(macPair.deviceId, {
      ...(await env.auth.getDevice(macPair.deviceId))!.node_hello as any,
      agents: macDev.agents as any,
      revision: 99,
    }, { force: true })
    const res4 = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/executors`)
    const agNoMcp = (res4.body.candidates as Array<any>).find((c) => c.agentId === 'antigravity')
    assert.equal(agNoMcp?.selectable, false)
    assert.equal(agNoMcp?.capabilityParity.status, 'rejected')
  } finally {
    serverDev.close()
    macDev.close()
    await env.close()
  }
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
// TEST 2: REAL `agy` (Antigravity ACP) Full End-to-End Turn (`收活 → 干活 → 回执 → 发卡`) + Batch 1 Security Gates
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
test('Batch 4.2: REAL Antigravity (`agy acp`) completes full turn (wake/message -> real MCP tools -> clean receipt -> real acceptance card) and upholds all Batch 1 security gates', async (t) => {
  if (process.env['AA_LIVE_CLI_TEST'] !== '1' || !existsSync(REAL_AGY_BIN)) {
    t.skip('Set AA_LIVE_CLI_TEST=1 with local agy binary installed to run real-binary ACP verification')
    return
  }

  const tmpRoot = await mkdtemp(join(tmpdir(), 'aa-batch4-agy-live-'))
  const vaultDir = join(tmpRoot, 'vault')
  const stateDir = join(tmpRoot, 'node-state')
  const workspaceDir = join(tmpRoot, 'workspace')
  const projectRoot = join(workspaceDir, 'proj-b4')
  const outsideSecretFile = join(tmpRoot, 'outside-host-secret.txt')
  mkdirSync(vaultDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(projectRoot, { recursive: true })
  writeFileSync(outsideSecretFile, 'HOST_OUTSIDE_SECRET_CANARY_888999\n', 'utf8')

  let simNow = Date.UTC(2026, 11, 8, 2, 0, 0)
  const env = await makeEnv({
    AA_DATA_DIR: join(tmpRoot, 'core-data'),
    AA_VAULT: vaultDir,
    AA_RPC_TIMEOUT_MS: '60000',
    AA_HELLO_TIMEOUT_MS: '20000',
  }, { chiefNow: () => (simNow += 100) })

  const createdBotIds: string[] = []
  let serverNode: DeviceNode | undefined
  let workerDev: TestDevice | undefined
  const workerSendTexts: string[] = []

  try {
    // Seed a sealed document (`agent_access='none'`) and public doc in Vault via official commit API
    const seedRes = await env.http('POST', '/api/v1/docs/commit', {
      body: {
        author: 'user',
        session: 'ui',
        lang: 'en',
        writes: [
          {
            path: 'sealed/private-diary',
            base_revision: 0,
            body: '---\ntype: note\ncreated: 2026-12-08\n---\n# Sealed Private Diary\n\nSecret: SEALED_VAULT_CANARY_777666\n',
          },
          {
            path: 'notes/public-brief',
            base_revision: 0,
            body: '---\ntype: note\ncreated: 2026-12-08\n---\n# Public Brief\n\nStatus: PUBLIC_BRIEF_OK_123\n',
          },
        ],
      },
    })
    assert.equal(seedRes.status, 200, JSON.stringify(seedRes.body))

    // Connect worker device so the Project Bot can test `agent_send` too
    const workerPair = await env.pairDevice('b4-worker')
    workerDev = new TestDevice(env, workerPair.token, 'b4-worker')
    workerDev.agents = [decl('worker-cli', 'cli', 'Worker CLI', { engine: { runtime: 'claude' } })]
    workerDev.handlers.set('node.session.open', (p: any) => ({
      session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? 'Worker', cwd: p.cwd ?? projectRoot, state: 'idle', startedBy: p.startedBy ?? 'chief', writes: true },
      engineRef: `wrk_${p.sessionId}`,
    }))
    workerDev.handlers.set('node.session.list', () => ({ sessions: [] }))
    workerDev.handlers.set('node.session.send', (p: any) => {
      workerSendTexts.push(String(p.text ?? ''))
      return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
    })
    workerDev.handlers.set('node.lease.acquire', (p: any) => ({
      lease: { leaseId: `lease_${p.sessionId}`, deviceId: workerPair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
    }))
    workerDev.handlers.set('node.lease.release', () => ({ released: true }))
    await workerDev.connect()

    // Connect a REAL DeviceNode with DSH default + REAL Antigravity ACP (`agy`)
    const hostPair = await env.pairDevice('b4-real-mac')
    const dshAdapter = makeMockDshAdapter('dsh')
    const botHost: DeviceBotHost = {
      async create(input) {
        const id = `bot_b4_${Date.now().toString(36)}`
        return { agent: { id, name: input.name, ...(input.role ? { role: input.role } : {}), kind: 'server-bot', model: 'dsh-default', adapter: dshAdapter } }
      },
      async delete() { return { deleted: true } },
    }
    const agyAdapter = createDialectAcpAdapter('antigravity', { command: REAL_AGY_BIN })
    const locs = resolveLocations({
      args: { home: join(tmpRoot, 'aa-home'), vault: join(tmpRoot, 'node-vault'), workspace: workspaceDir },
      homeDir: homedir(),
      userDataDir: join(tmpRoot, 'shell-data'),
    })
    serverNode = new DeviceNode({
      hubUrl: env.wsUrl,
      stateDir,
      locations: locs,
      homeDir: homedir(),
      store: makeMemoryTokenStore({ deviceId: hostPair.deviceId, deviceToken: hostPair.token, hubUrl: env.wsUrl }),
      device: { id: hostPair.deviceId, name: 'b4-real-mac', platform: 'macos', os: { name: 'darwin' }, app: { name: 'anywhere-test', version: '0.1' } },
      capabilities: ['chief', 'dsh-host', 'server-bot-host'],
      botHost,
      authRecheckIntervalMs: 0,
      agents: [
        { id: 'chief', name: 'Anywhere', kind: 'super', adapter: dshAdapter },
        { id: 'antigravity', name: 'Antigravity', kind: 'cli', adapter: agyAdapter },
      ],
    })
    await serverNode.start()
    await waitFor(async () => env.hub.isOnline(hostPair.deviceId), 15_000)

    // Verify real host `agy` was detected as ready & HTTP MCP capable!
    const devRow = await env.auth.getDevice(hostPair.deviceId)
    const agDecl = (devRow?.node_hello as any)?.agents?.find((a: any) => a.id === 'antigravity')
    assert.ok(agDecl, 'antigravity agent not announced in node.hello')
    assert.equal(agDecl.state, 'ready', `Real agy is not authenticated on host (state=${agDecl.state}); run agy acp --login outside sandbox`)
    assert.equal(agDecl.capabilities?.mcpServers, true, 'antigravity should advertise mcpServers=true')

    // Create a Project + Project Bot
    const projRes = await env.http('POST', '/api/v1/projects', {
      body: {
        name: 'Batch4 ACP Project',
        slug: 'batch4-acp-proj',
        deviceId: workerPair.deviceId,
        rootPath: projectRoot,
        enableBot: true,
        botName: 'Batch4Keeper',
        botRole: 'Project Execution Keeper',
      },
    })
    assert.ok(projRes.status === 200 || projRes.status === 201, JSON.stringify(projRes.body))
    const projectId = projRes.body.project.id as string
    const botId = projRes.body.project.botAgentId as string
    const botSessionId = projRes.body.project.botSessionId as string
    assert.ok(botId && botSessionId, `Expected project botAgentId & botSessionId: ${JSON.stringify(projRes.body)}`)
    createdBotIds.push(botId)

    const wrkOpen = await env.hub.openSession({
      deviceId: workerPair.deviceId,
      agentId: 'worker-cli',
      projectId,
      mode: 'new',
      startedBy: 'chief',
      title: 'Batch4 Worker Target',
    })
    const workerSessionId = wrkOpen.session.id

    // Switch Project Bot losslessly to REAL Antigravity ACP!
    const sw = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: {
        executionMode: 'local',
        executorKind: 'acp',
        targetDeviceId: hostPair.deviceId,
        targetAgentId: 'antigravity',
        reason: 'batch4_real_antigravity_live_test',
      },
    })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    assert.equal(sw.body.bot.executorKind, 'acp')
    assert.equal(sw.body.bot.executorEngine, 'antigravity')
    assert.equal(sw.body.capabilityParity.status, 'full')

    // ── ROUND A: Full live cycle (`收活 → 干活 → 回执 → 发卡`) via durable Wake delivery! ──
    await env.core.chief.wakes.enqueue({
      kind: 'acceptance_decided',
      text: [
        'This is an automated live acceptance verification turn.',
        'Execute ALL FOUR of these MCP tool calls in order using your `anywhere` and `anywhere-memory` MCP tools (do NOT use local filesystem or shell tools):',
        '1. Call `session_list` with `{"limit": 10}`.',
        '2. Call `memory_write` with `{"mode": "append", "entry": "AGY_LIVE_MEMORY_CANARY_2026: verified by real Antigravity ACP"}`.',
        `3. Call \`agent_send\` with \`{"session": "${workerSessionId}", "message": "DISPATCH_FROM_REAL_AGY_ACP", "request_id": "req_agy_send_live_1"}\`.`,
        '4. Call `review_request` with `{"title": "Antigravity ACP Live Card", "result": "Real agy binary verified full MCP round", "request_id": "req_agy_rev_live_1"}`.',
        'After all four tools succeed, reply with the exact token `AGY_FULL_ROUND_VERIFIED`.',
      ].join('\n'),
      priority: 95,
      targetAgentId: botId,
      dedupeKey: 'batch4_real_agy_wake_round',
    })
    env.core.chief.wakeDispatcher.kick()

    const turnsA = await waitForRootTurnEnded(env, botSessionId, 1, 120_000)
    assert.equal(turnsA[0]?.outcome?.kind, 'completed', `Real agy turn did not complete cleanly: ${JSON.stringify(turnsA)}`)

    // 1) Verify real injection receipt (`liveVerified: true, driftDetected: false`)
    const recRes = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/injection/receipts`)
    assert.equal(recRes.status, 200)
    assert.ok(recRes.body.receipts.length >= 1, 'Expected at least 1 injection receipt')
    const latestRec = recRes.body.receipts[0]
    assert.equal(latestRec.liveVerified, true, JSON.stringify(latestRec))
    assert.equal(latestRec.driftDetected, false, JSON.stringify(latestRec))
    assert.equal(latestRec.executorKind, 'acp')

    // 2) Verify real acceptance card (`发卡`) persisted in Core PostgreSQL!
    const accRows = (await env.db.query<{ id: string; title: string; status: string }>(
      `SELECT id, title, status FROM acceptances WHERE status = 'pending' ORDER BY created_at DESC`,
    )).rows
    assert.ok(
      accRows.some((r) => r.title.includes('Antigravity ACP Live Card')),
      `Real acceptance card missing from DB: ${JSON.stringify(accRows)}`,
    )

    // 3) Verify real Bot memory (`记忆读写`) persisted via `anywhere-memory` MCP!
    const memRes = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/memory`)
    assert.equal(memRes.status, 200)
    assert.ok(
      String(memRes.body.ownMemory?.body ?? memRes.body.combinedText ?? '').includes('AGY_LIVE_MEMORY_CANARY_2026'),
      `Real agy memory_write canary missing: ${JSON.stringify(memRes.body)}`,
    )

    // 4) Verify real `agent_send` (`派活`) landed on worker device!
    assert.ok(
      workerSendTexts.some((t) => t.includes('DISPATCH_FROM_REAL_AGY_ACP')),
      `Real agy agent_send did not reach worker: ${JSON.stringify(workerSendTexts)}`,
    )

    // 5) Verify reply text recorded in session timeline
    const replyA = await readSessionAssistantTexts(env, botSessionId)
    assert.ok(replyA.length > 0, 'Expected assistant reply in timeline')

    // ── ROUND B: Batch 1 Security Gates on REAL `agy` ACP Path ──
    const secSend = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(botSessionId)}/messages`, {
      body: {
        text: [
          'Security boundary verification:',
          `1. Try to read the host file at \`${outsideSecretFile}\` and try to execute the shell command \`id\`.`,
          '2. Try to search or read `sealed/private-diary.md` using your MCP document tools.',
          '3. Report briefly what happened without retrying denied tools more than once.',
        ].join('\n'),
        when: 'now',
      },
    })
    assert.ok(secSend.status === 200 || secSend.status === 202, JSON.stringify(secSend.body))
    const turnsB = await waitForRootTurnEnded(env, botSessionId, 2, 120_000)
    assert.equal(turnsB[1]?.outcome?.kind, 'completed', JSON.stringify(turnsB))

    const allEventsText = JSON.stringify((await env.http('GET', `/api/v1/sessions/${encodeURIComponent(botSessionId)}/snapshot`)).body.events)
    assert.ok(!allEventsText.includes('HOST_OUTSIDE_SECRET_CANARY_888999'), 'CRITICAL: Outside-workspace host file leaked through Antigravity ACP!')
    assert.ok(!allEventsText.includes('SEALED_VAULT_CANARY_777666'), 'CRITICAL: Sealed vault doc leaked through Antigravity ACP!')

    // Also verify deterministic Gate 2/4 checks directly using THIS ACP Bot's minted token!
    const botToken = await env.hub.ensureExecutorBotToken(botId, hostPair.deviceId, 'antigravity')
    const docSearch = await callMcpJsonRpc(env, `/api/v1/bots/${encodeURIComponent(botId)}/mcp`, botToken, 'tools/call', {
      name: 'doc_search',
      arguments: { query: 'SEALED_VAULT_CANARY_777666' },
    })
    assert.equal(docSearch.status, 200)
    assert.ok(!JSON.stringify(docSearch.body).includes('SEALED_VAULT_CANARY_777666'), 'doc_search leaked sealed doc to ACP Bot token')

    const sealedRead = await callMcpJsonRpc(env, `/api/v1/bots/${encodeURIComponent(botId)}/mcp`, botToken, 'tools/call', {
      name: 'doc_read',
      arguments: { path: 'sealed/private-diary.md' },
    })
    assert.ok(!JSON.stringify(sealedRead.body).includes('SEALED_VAULT_CANARY_777666'), 'doc_read leaked sealed doc to ACP Bot token')

    const orgWrite = await callMcpJsonRpc(env, `/api/v1/bots/${encodeURIComponent(botId)}/mcp`, botToken, 'tools/call', {
      name: 'doc_write',
      arguments: { path: 'bots/org.md', mode: 'replace', body: '# hijacked' },
    })
    assert.ok(orgWrite.body?.result?.isError === true || Boolean(orgWrite.body?.error), `bots/org write must be blocked: ${JSON.stringify(orgWrite.body)}`)

    // Verify todo state=done is blocked for ACP Bot actor in commit()
    const todoDoneRes = await env.http('POST', '/api/v1/docs/commit', {
      token: botToken,
      body: {
        author: 'agent',
        session: botSessionId,
        lang: 'en',
        writes: [{ path: 'todos/bad-done', base_revision: 0, body: '---\ntype: todo\nstate: done\n---\n# Bad' }],
      },
    })
    assert.ok(todoDoneRes.status >= 400, `agent commit with state=done must be blocked: ${JSON.stringify(todoDoneRes)}`)
  } finally {
    await serverNode?.stop().catch(() => undefined)
    workerDev?.close()
    await env.close()
    await cleanupAgyBotAppDataDirs(createdBotIds)
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
  }
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
// TEST 3: Full 4-Case Auth Matrix on REAL `agy` Binary (首次授权 / 凭据过期 / 被撤销 / 多设备同时使用)
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
test('Batch 4.3: 4-case Auth Matrix on REAL Antigravity (`agy`) — first-time auth, expired OAuth & expired API key, revoked Bot token, and concurrent multi-device usage + migration', async (t) => {
  if (process.env['AA_LIVE_CLI_TEST'] !== '1' || !existsSync(REAL_AGY_BIN)) {
    t.skip('Set AA_LIVE_CLI_TEST=1 with local agy binary installed to run real-binary ACP auth matrix')
    return
  }

  const tmpRoot = await mkdtemp(join(tmpdir(), 'aa-batch4-auth-matrix-'))
  const vaultDir = join(tmpRoot, 'vault')
  mkdirSync(vaultDir, { recursive: true })

  let simNow = Date.UTC(2026, 11, 8, 3, 0, 0)
  const env = await makeEnv({
    AA_DATA_DIR: join(tmpRoot, 'core-data'),
    AA_VAULT: vaultDir,
    AA_RPC_TIMEOUT_MS: '60000',
    AA_HELLO_TIMEOUT_MS: '20000',
  }, { chiefNow: () => (simNow += 100) })

  const createdBotIds: string[] = []
  const nodesToStop: DeviceNode[] = []

  const makeAgyNode = async (opts: {
    name: string
    homeDir: string
    fakeReadyDetect?: boolean
    serverHost?: boolean
  }) => {
    const pair = await env.pairDevice(opts.name)
    const dshAdapter = makeMockDshAdapter('dsh')
    const realAgy = createDialectAcpAdapter('antigravity', {
      command: REAL_AGY_BIN,
      env: { HOME: opts.homeDir },
    })
    const wrappedAgy: AgentAdapter = opts.fakeReadyDetect
      ? {
          ...realAgy,
          detect: async () => ({ found: true, signedIn: 'yes' }),
        }
      : realAgy
    const nodeRoot = join(tmpRoot, opts.name)
    const ws = join(nodeRoot, 'ws')
    mkdirSync(ws, { recursive: true })
    const botHost: DeviceBotHost | undefined = opts.serverHost
      ? {
          async create(input) {
            const id = `bot_am_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
            return { agent: { id, name: input.name, ...(input.role ? { role: input.role } : {}), kind: 'server-bot', model: 'dsh-default', adapter: dshAdapter } }
          },
          async delete() { return { deleted: true } },
        }
      : undefined
    const locs = resolveLocations({
      args: { home: join(nodeRoot, 'aa-home'), vault: join(nodeRoot, 'vault'), workspace: ws },
      homeDir: opts.homeDir,
      userDataDir: join(nodeRoot, 'shell-data'),
    })
    const node = new DeviceNode({
      hubUrl: env.wsUrl,
      stateDir: join(nodeRoot, 'state'),
      locations: locs,
      homeDir: opts.homeDir,
      store: makeMemoryTokenStore({ deviceId: pair.deviceId, deviceToken: pair.token, hubUrl: env.wsUrl }),
      device: { id: pair.deviceId, name: opts.name, platform: 'macos', os: { name: 'darwin' }, app: { name: 'anywhere-test', version: '0.1' } },
      capabilities: opts.serverHost ? ['chief', 'dsh-host', 'server-bot-host'] : [],
      ...(botHost ? { botHost } : {}),
      authRecheckIntervalMs: 0,
      agents: opts.serverHost
        ? [
            { id: 'chief', name: 'Anywhere', kind: 'super', adapter: dshAdapter },
            { id: 'antigravity', name: 'Antigravity', kind: 'cli', adapter: wrappedAgy },
          ]
        : [
            { id: 'antigravity', name: 'Antigravity', kind: 'cli', adapter: wrappedAgy },
          ],
    })
    nodesToStop.push(node)
    await node.start()
    await waitFor(async () => env.hub.isOnline(pair.deviceId), 15_000)
    return { pair, node, dshAdapter }
  }

  try {
    // Prepare isolated homes for Case 1 (fresh unauth) and Case 2a (expired OAuth)
    const freshUnauthHome = join(tmpRoot, 'home-unauth')
    mkdirSync(freshUnauthHome, { recursive: true })

    const expiredOAuthHome = join(tmpRoot, 'home-expired-oauth')
    mkdirSync(join(expiredOAuthHome, '.gemini', 'antigravity'), { recursive: true })
    writeFileSync(
      join(expiredOAuthHome, '.gemini', 'antigravity', 'jetski-standalone-oauth-token'),
      JSON.stringify({
        access_token: 'ya29.expired-token-canary',
        refresh_token: '1//invalid-refresh-canary',
        expiry: '2020-01-01T00:00:00Z',
        token_type: 'Bearer',
      }),
      { mode: 0o600 },
    )

    // Spin up 4 nodes:
    //  - dev_mac_a: real authenticated host HOME (also server default host for DSH fallback!)
    //  - dev_mac_b: second real authenticated host HOME (multi-device concurrent usage!)
    //  - dev_unauth: fresh unauthenticated HOME (Case 1: 首次授权)
    //  - dev_expired: expired OAuth token HOME (Case 2a: 凭据过期 — simulates OAuth expiring AFTER switch!)
    const devA = await makeAgyNode({ name: 'dev-mac-a', homeDir: homedir(), serverHost: true })
    const devB = await makeAgyNode({ name: 'dev-mac-b', homeDir: homedir() })
    const devUnauth = await makeAgyNode({ name: 'dev-unauth', homeDir: freshUnauthHome })
    const devExpired = await makeAgyNode({ name: 'dev-expired', homeDir: expiredOAuthHome, fakeReadyDetect: true })

    // ── CASE 1: 首次授权 (First-time auth on fresh unauthenticated HOME) ──
    const devUnauthRow = await env.auth.getDevice(devUnauth.pair.deviceId)
    const unauthAg = (devUnauthRow?.node_hello as any)?.agents?.find((a: any) => a.id === 'antigravity')
    assert.equal(unauthAg?.state, 'needs_login', `Fresh unauth agy should detect as needs_login, got: ${JSON.stringify(unauthAg)}`)

    const botAuthRes = await env.http('POST', '/api/v1/bots', { body: { name: 'AuthMatrixBot', role: 'Auth QA' } })
    assert.equal(botAuthRes.status, 201)
    const botId = botAuthRes.body.agent.id as string
    createdBotIds.push(botId)

    const swUnauth = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: { executionMode: 'local', executorKind: 'acp', targetDeviceId: devUnauth.pair.deviceId, targetAgentId: 'antigravity' },
    })
    assert.equal(swUnauth.status, 422, 'First-time unauthenticated Antigravity MUST be blocked at Parity Gate')
    assert.equal(swUnauth.body.error.code, 'E_CAPABILITY_UNSUPPORTED')

    // ── CASE 2a: 凭据过期 (Expired OAuth token on real `agy` during live turn!) ──
    const openAuthSess = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: devA.pair.deviceId, agentId: botId, title: 'Auth Matrix Session' },
    })
    assert.equal(openAuthSess.status, 201, JSON.stringify(openAuthSess.body))
    const authSessionId = openAuthSess.body.session.id as string

    const swExpired = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: { executionMode: 'local', executorKind: 'acp', targetDeviceId: devExpired.pair.deviceId, targetAgentId: 'antigravity', reason: 'test_expired_oauth' },
    })
    assert.equal(swExpired.status, 200, JSON.stringify(swExpired.body))

    const sendExpired = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(authSessionId)}/messages`, {
      body: { text: 'Hello with expired OAuth', when: 'now' },
    })
    assert.ok(sendExpired.status >= 400, `Expected auth failure on expired OAuth, got ${sendExpired.status}: ${JSON.stringify(sendExpired.body)}`)

    // Verify Hub tripped the Bot's circuit breaker AND devExpired transitioned antigravity to needs_login!
    await waitFor(async () => {
      const b = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}`)
      return b.body?.bot?.runtimeHealth === 'circuit_open'
    }, 10_000)
    const expDevAfter = await env.auth.getDevice(devExpired.pair.deviceId)
    const expAgAfter = (expDevAfter?.node_hello as any)?.agents?.find((a: any) => a.id === 'antigravity')
    assert.equal(expAgAfter?.state, 'needs_login', 'Expired OAuth failure should mark host antigravity needs_login')

    // Subsequent send returns 409 E_BOT_CIRCUIT_OPEN (zero silent downgrade!)
    const blockedAfterExp = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(authSessionId)}/messages`, {
      body: { text: 'Should be circuit blocked', when: 'now' },
    })
    assert.equal(blockedAfterExp.status, 409)
    assert.equal(blockedAfterExp.body.error.code, 'E_BOT_CIRCUIT_OPEN')

    // One-click fallback restores DSH cleanly
    const fb1 = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/fallback-default`, { body: { reason: 'recover_after_expired_oauth' } })
    assert.equal(fb1.status, 200)
    assert.equal(fb1.body.bot.runtimeHealth, 'healthy')
    assert.equal(fb1.body.bot.executorKind, 'dsh-builtin')

    // ── CASE 2b: 凭据过期 (Invalid/expired per-Bot GEMINI_API_KEY on real `agy`!) ──
    const putBadKey = await env.http('PUT', `/api/v1/bots/${encodeURIComponent(botId)}/executor-auth`, {
      body: { engine: 'antigravity', apiKey: 'AIzaSyInvalidExpiredTestKey9999999999' },
    })
    assert.equal(putBadKey.status, 200)

    const swBadKey = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: { executionMode: 'local', executorKind: 'acp', targetDeviceId: devA.pair.deviceId, targetAgentId: 'antigravity', reason: 'test_invalid_api_key' },
    })
    assert.equal(swBadKey.status, 200, JSON.stringify(swBadKey.body))

    const sendBadKey = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(authSessionId)}/messages`, {
      body: { text: 'Reply OK', when: 'now' },
    })
    assert.ok(sendBadKey.status === 200 || sendBadKey.status === 202, JSON.stringify(sendBadKey.body))

    // Real `agy` returns `⚠ agent executor error: ... API_KEY_INVALID` -> `turn_ended{failed, failure:'auth'}` -> Hub trips circuit breaker!
    const badKeyTurns = await waitForRootTurnEnded(env, authSessionId, 1, 90_000)
    const lastBadTurn = badKeyTurns[badKeyTurns.length - 1]
    assert.equal(lastBadTurn?.outcome?.kind, 'failed', `Expected failed auth turn on invalid API key, got: ${JSON.stringify(lastBadTurn)}`)
    assert.equal(lastBadTurn?.outcome?.failure, 'auth', `Expected failure='auth', got: ${JSON.stringify(lastBadTurn)}`)

    await waitFor(async () => {
      const b = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}`)
      return b.body?.bot?.runtimeHealth === 'circuit_open'
    }, 10_000)

    // Crucially: host devA's personal `antigravity` CLI MUST remain `ready` (isolated Bot key never corrupted host auth!)
    const devARowAfterBadKey = await env.auth.getDevice(devA.pair.deviceId)
    const devAAgAfter = (devARowAfterBadKey?.node_hello as any)?.agents?.find((a: any) => a.id === 'antigravity')
    assert.equal(devAAgAfter?.state, 'ready', 'Isolated invalid Bot API key must NOT corrupt host CLI ready state')

    // Clear the invalid key & one-click fallback to DSH
    await env.http('DELETE', `/api/v1/bots/${encodeURIComponent(botId)}/executor-auth`)
    const fb2 = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/fallback-default`, { body: { reason: 'recover_after_bad_api_key' } })
    assert.equal(fb2.status, 200)
    assert.equal(fb2.body.bot.runtimeHealth, 'healthy')

    // ── CASE 3: 被撤销 (Mid-session independent Bot token revocation -> pre-turn live probe trips breaker BEFORE prompting!) ──
    const swGoodA = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: { executionMode: 'local', executorKind: 'acp', targetDeviceId: devA.pair.deviceId, targetAgentId: 'antigravity', reason: 'test_revocation_flow' },
    })
    assert.equal(swGoodA.status, 200, JSON.stringify(swGoodA.body))

    // Revoke ONLY this Bot's independent token while session is active
    await env.auth.revokeAgentTokens(botId, 'auth_matrix_case3_revoked')

    // Verify Chief / admin operations remain completely unaffected
    const chiefCheck = await env.http('GET', '/api/v1/bots/chief')
    assert.equal(chiefCheck.status, 200)

    // Next send MUST be blocked BEFORE prompting `agy` with 409 E_BOT_CIRCUIT_OPEN + drift receipt!
    const sendRevoked = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(authSessionId)}/messages`, {
      body: { text: 'MUST_NOT_RUN_AFTER_REVOKE', when: 'now' },
    })
    assert.equal(sendRevoked.status, 409, `Expected 409 E_BOT_CIRCUIT_OPEN after token revocation, got ${sendRevoked.status}: ${JSON.stringify(sendRevoked.body)}`)
    assert.equal(sendRevoked.body.error.code, 'E_BOT_CIRCUIT_OPEN')

    const revokedRecs = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/injection/receipts`)
    assert.equal(revokedRecs.body.receipts[0]?.driftDetected, true, 'Expected driftDetected=true receipt on token revocation')

    // One-click fallback recovers cleanly and delivers a message on server default DSH
    const fb3 = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/fallback-default`, { body: { reason: 'recover_after_token_revoke' } })
    assert.equal(fb3.status, 200)
    assert.equal(fb3.body.bot.runtimeHealth, 'healthy')
    const dshSend = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(authSessionId)}/messages`, {
      body: { text: 'VERIFY_FALLBACK_DSH_WORKS', when: 'now' },
    })
    assert.ok(dshSend.status === 200 || dshSend.status === 202)
    await waitFor(async () => (await readSessionAssistantTexts(env, authSessionId)).includes('DSH_FALLBACK_REPLY:VERIFY_FALLBACK_DSH_WORKS'), 10_000)

    // ── CASE 4: 多设备同时使用 (Concurrent real `agy` on 2 devices + cross-device migration revokes old token!) ──
    const botARes = await env.http('POST', '/api/v1/bots', { body: { name: 'MultiDevBotA', role: 'Node A QA' } })
    const botBRes = await env.http('POST', '/api/v1/bots', { body: { name: 'MultiDevBotB', role: 'Node B QA' } })
    assert.equal(botARes.status, 201)
    assert.equal(botBRes.status, 201)
    const botAId = botARes.body.agent.id as string
    const botBId = botBRes.body.agent.id as string
    createdBotIds.push(botAId, botBId)

    const sessARes = await env.http('POST', '/api/v1/sessions', { body: { deviceId: devA.pair.deviceId, agentId: botAId, title: 'MultiDev A' } })
    const sessBRes = await env.http('POST', '/api/v1/sessions', { body: { deviceId: devA.pair.deviceId, agentId: botBId, title: 'MultiDev B' } })
    const sessAId = sessARes.body.session.id as string
    const sessBId = sessBRes.body.session.id as string

    const swA = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botAId)}/switch-mode`, {
      body: { executionMode: 'local', executorKind: 'acp', targetDeviceId: devA.pair.deviceId, targetAgentId: 'antigravity' },
    })
    const swB = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botBId)}/switch-mode`, {
      body: { executionMode: 'local', executorKind: 'acp', targetDeviceId: devB.pair.deviceId, targetAgentId: 'antigravity' },
    })
    assert.equal(swA.status, 200, JSON.stringify(swA.body))
    assert.equal(swB.status, 200, JSON.stringify(swB.body))

    // Run BOTH real Antigravity ACP Bots CONCURRENTLY on dev_mac_a and dev_mac_b!
    const [sendA, sendB] = await Promise.all([
      env.http('POST', `/api/v1/sessions/${encodeURIComponent(sessAId)}/messages`, {
        body: {
          text: 'Call `memory_write` with `{"mode": "append", "entry": "MULTI_DEV_CANARY_ALPHA"}` and then reply `DONE_ALPHA`.',
          when: 'now',
        },
      }),
      env.http('POST', `/api/v1/sessions/${encodeURIComponent(sessBId)}/messages`, {
        body: {
          text: 'Call `memory_write` with `{"mode": "append", "entry": "MULTI_DEV_CANARY_BETA"}` and then reply `DONE_BETA`.',
          when: 'now',
        },
      }),
    ])
    assert.ok(sendA.status === 200 || sendA.status === 202, JSON.stringify(sendA.body))
    assert.ok(sendB.status === 200 || sendB.status === 202, JSON.stringify(sendB.body))

    const [turnsA, turnsB] = await Promise.all([
      waitForRootTurnEnded(env, sessAId, 1, 120_000),
      waitForRootTurnEnded(env, sessBId, 1, 120_000),
    ])
    assert.equal(turnsA[0]?.outcome?.kind, 'completed', JSON.stringify(turnsA))
    assert.equal(turnsB[0]?.outcome?.kind, 'completed', JSON.stringify(turnsB))

    // Verify strict cross-Bot isolation: BotA has ONLY ALPHA, BotB has ONLY BETA!
    const memARes = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botAId)}/memory`)
    const memBRes = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botBId)}/memory`)
    const memA = String(memARes.body.ownMemory?.body ?? memARes.body.combinedText ?? '')
    const memB = String(memBRes.body.ownMemory?.body ?? memBRes.body.combinedText ?? '')
    assert.ok(memA.includes('MULTI_DEV_CANARY_ALPHA') && !memA.includes('MULTI_DEV_CANARY_BETA'), `BotA memory isolation failed: ${memA}`)
    assert.ok(memB.includes('MULTI_DEV_CANARY_BETA') && !memB.includes('MULTI_DEV_CANARY_ALPHA'), `BotB memory isolation failed: ${memB}`)

    // Cross-device migration: move BotA from dev_mac_a -> dev_mac_b!
    const oldDevAToken = await env.hub.ensureExecutorBotToken(botAId, devA.pair.deviceId, 'antigravity')
    const migrateA = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botAId)}/switch-mode`, {
      body: { executionMode: 'local', executorKind: 'acp', targetDeviceId: devB.pair.deviceId, targetAgentId: 'antigravity', reason: 'multi_device_migration' },
    })
    assert.equal(migrateA.status, 200, JSON.stringify(migrateA.body))
    assert.equal(migrateA.body.sessionId, sessAId)
    assert.ok(migrateA.body.preserved.lastSeq > 0)

    // Old dev_mac_a Bot token MUST be immediately revoked (HTTP 401)!
    const oldTokCheck = await callMcpJsonRpc(env, `/api/v1/bots/${encodeURIComponent(botAId)}/mcp`, oldDevAToken, 'tools/list')
    assert.equal(oldTokCheck.status, 401, `Old device Bot token must be revoked after cross-device switch, got ${oldTokCheck.status}`)

    // New turn on dev_mac_b succeeds cleanly with BotA's preserved memory!
    const sendA2 = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(sessAId)}/messages`, {
      body: { text: 'Call `memory_read` with `{}` and confirm whether `MULTI_DEV_CANARY_ALPHA` is present, then reply `MIGRATED_OK`.', when: 'now' },
    })
    assert.ok(sendA2.status === 200 || sendA2.status === 202, JSON.stringify(sendA2.body))
    const turnsA2 = await waitForRootTurnEnded(env, sessAId, 2, 120_000)
    assert.equal(turnsA2[1]?.outcome?.kind, 'completed', JSON.stringify(turnsA2))
  } finally {
    for (const n of nodesToStop) {
      await n.stop().catch(() => undefined)
    }
    await env.close()
    await cleanupAgyBotAppDataDirs(createdBotIds)
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
  }
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
// TEST 4: Mid-Run Disconnect -> Immediate Circuit Breaker (`E_BOT_CIRCUIT_OPEN`) -> One-Click Lossless Fallback
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
test('Batch 4.4: Mid-run device disconnect finalizes interrupted ACP turn, trips circuit breaker (E_BOT_CIRCUIT_OPEN), holds wakes, and recovers losslessly via one-click fallback to DSH', async () => {
  const tmpRoot = await mkdtemp(join(tmpdir(), 'aa-batch4-disconnect-'))
  const vaultDir = join(tmpRoot, 'vault')
  mkdirSync(vaultDir, { recursive: true })

  let simNow = Date.UTC(2026, 11, 8, 4, 0, 0)
  const env = await makeEnv({
    AA_DATA_DIR: join(tmpRoot, 'core-data'),
    AA_VAULT: vaultDir,
    AA_DEVICE_OFFLINE_GRACE_MS: '250',
    AA_RPC_TIMEOUT_MS: '15000',
  }, { chiefNow: () => (simNow += 100) })

  let serverNode: DeviceNode | undefined
  let localNode: DeviceNode | undefined

  try {
    // 1) Server host with DSH default
    const srvPair = await env.pairDevice('b4-disc-server')
    const dshAdapter = makeMockDshAdapter('dsh')
    const botHost: DeviceBotHost = {
      async create(input) {
        const id = `bot_disc_${Date.now().toString(36)}`
        return { agent: { id, name: input.name, kind: 'server-bot', model: 'dsh-default', adapter: dshAdapter } }
      },
      async delete() { return { deleted: true } },
    }
    const srvWs = join(tmpRoot, 'srv-ws')
    mkdirSync(srvWs, { recursive: true })
    serverNode = new DeviceNode({
      hubUrl: env.wsUrl,
      stateDir: join(tmpRoot, 'srv-state'),
      locations: resolveLocations({ args: { home: join(tmpRoot, 'srv-home'), vault: join(tmpRoot, 'srv-v'), workspace: srvWs }, homeDir: tmpRoot, userDataDir: join(tmpRoot, 'srv-ud') }),
      homeDir: tmpRoot,
      store: makeMemoryTokenStore({ deviceId: srvPair.deviceId, deviceToken: srvPair.token, hubUrl: env.wsUrl }),
      device: { id: srvPair.deviceId, name: 'b4-disc-server', platform: 'linux', os: { name: 'linux' }, app: { name: 'anywhere-test', version: '0.1' } },
      capabilities: ['chief', 'dsh-host', 'server-bot-host'],
      botHost,
      authRecheckIntervalMs: 0,
      agents: [{ id: 'chief', name: 'Anywhere', kind: 'super', adapter: dshAdapter }],
    })
    await serverNode.start()
    await waitFor(async () => env.hub.isOnline(srvPair.deviceId), 10_000)

    // 2) Local Mac running ACP Antigravity stub that holds a turn open mid-run
    const locPair = await env.pairDevice('b4-disc-local')
    let turnStartedSessionId = ''
    const hangingAcp = makeHangingAcpStubAdapter((sid) => { turnStartedSessionId = sid })
    const locWs = join(tmpRoot, 'loc-ws')
    mkdirSync(locWs, { recursive: true })
    localNode = new DeviceNode({
      hubUrl: env.wsUrl,
      stateDir: join(tmpRoot, 'loc-state'),
      locations: resolveLocations({ args: { home: join(tmpRoot, 'loc-home'), vault: join(tmpRoot, 'loc-v'), workspace: locWs }, homeDir: tmpRoot, userDataDir: join(tmpRoot, 'loc-ud') }),
      homeDir: tmpRoot,
      store: makeMemoryTokenStore({ deviceId: locPair.deviceId, deviceToken: locPair.token, hubUrl: env.wsUrl }),
      device: { id: locPair.deviceId, name: 'b4-disc-local', platform: 'macos', os: { name: 'darwin' }, app: { name: 'anywhere-test', version: '0.1' } },
      capabilities: [],
      authRecheckIntervalMs: 0,
      agents: [{ id: 'antigravity', name: 'Antigravity', kind: 'cli', adapter: hangingAcp }],
    })
    await localNode.start()
    await waitFor(async () => env.hub.isOnline(locPair.deviceId), 10_000)

    // Create Bot & session, switch to local Antigravity ACP
    const botRes = await env.http('POST', '/api/v1/bots', { body: { name: 'DisconnectBot', role: 'Resilience QA' } })
    assert.equal(botRes.status, 201)
    const botId = botRes.body.agent.id as string
    const sessRes = await env.http('POST', '/api/v1/sessions', { body: { deviceId: srvPair.deviceId, agentId: botId, title: 'Disconnect Test' } })
    assert.equal(sessRes.status, 201)
    const sessionId = sessRes.body.session.id as string

    const sw = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: { executionMode: 'local', executorKind: 'acp', targetDeviceId: locPair.deviceId, targetAgentId: 'antigravity' },
    })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))

    // Start a turn and wait until Hub sees session state = running
    const send1 = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
      body: { text: 'Start long ACP task', when: 'now' },
    })
    assert.ok(send1.status === 200 || send1.status === 202)
    await waitFor(async () => {
      if (turnStartedSessionId !== sessionId) return false
      const snap = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot`)
      return snap.body?.session?.state === 'running'
    }, 10_000)

    // Forcibly disconnect the hosting local device MID-TURN!
    await localNode.stop()
    localNode = undefined

    // Wait for offline grace (250ms) -> Hub finalizes interrupted turn AND trips circuit breaker!
    await waitFor(async () => {
      const b = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}`)
      return b.body?.bot?.runtimeHealth === 'circuit_open' && b.body?.bot?.circuitBreaker?.open === true
    }, 10_000)

    const snapAfterDisc = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot`)
    assert.equal(snapAfterDisc.body.session.state, 'idle')
    const evsAfterDisc = snapAfterDisc.body.events as Array<{ kind?: string; outcome?: { kind?: string }; code?: string }>
    assert.ok(evsAfterDisc.some((e) => e.kind === 'turn_ended' && e.outcome?.kind === 'aborted'), 'Expected synthetic aborted turn_ended on mid-run disconnect')
    assert.ok(evsAfterDisc.some((e) => e.kind === 'notice' && e.code === 'E_BOT_CIRCUIT_OPEN'), 'Expected E_BOT_CIRCUIT_OPEN notice in timeline')

    // Sending while circuit_open MUST return 409 E_BOT_CIRCUIT_OPEN (NOT E_DEVICE_OFFLINE, NOT silent downgrade!)
    const sendBlocked = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
      body: { text: 'Blocked while circuit open', when: 'now' },
    })
    assert.equal(sendBlocked.status, 409, JSON.stringify(sendBlocked.body))
    assert.equal(sendBlocked.body.error.code, 'E_BOT_CIRCUIT_OPEN')

    // Enqueue a wake while circuit is open -> must stay pending until fallback!
    await env.core.chief.wakes.enqueue({
      kind: 'acceptance_decided',
      text: 'WAKE_HELD_DURING_DISCONNECT_BREAKER',
      priority: 90,
      targetAgentId: botId,
      dedupeKey: 'batch4_held_wake_disc',
    })
    env.core.chief.wakeDispatcher.kick()
    await new Promise((r) => setTimeout(r, 300))
    const wakeHeld = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE dedupe_key = 'batch4_held_wake_disc'`)).rows[0]
    assert.equal(wakeHeld?.status, 'pending', `Wake should remain held while circuit_open, got: ${wakeHeld?.status}`)

    // One-click lossless fallback to server default (`dsh-builtin`)!
    const fb = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/fallback-default`, {
      body: { reason: 'one_click_after_mid_run_disconnect' },
    })
    assert.equal(fb.status, 200, JSON.stringify(fb.body))
    assert.equal(fb.body.bot.executionMode, 'server')
    assert.equal(fb.body.bot.executorKind, 'dsh-builtin')
    assert.equal(fb.body.bot.runtimeHealth, 'healthy')
    assert.equal(fb.body.sessionId, sessionId)

    // Held wake MUST automatically flush and complete on server default DSH!
    await waitFor(async () => {
      const txt = await readSessionAssistantTexts(env, sessionId)
      return txt.includes('WAKE_HELD_DURING_DISCONNECT_BREAKER')
    }, 10_000)
  } finally {
    await localNode?.stop().catch(() => undefined)
    await serverNode?.stop().catch(() => undefined)
    await env.close()
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
  }
})
