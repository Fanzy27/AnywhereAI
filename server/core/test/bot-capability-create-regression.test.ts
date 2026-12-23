/**
 * Regression suite for Bot creation & capability parity verification:
 *  - Normal creation across Antigravity / Claude / Codex / custom profiles / device-prefixed hostAgentId / omitted `mcpServers`
 *  - Stale `needs_login` auto-recheck on online device (create & switch) vs genuine unauthenticated rejection
 *  - Genuine missing capability / security gates stay strictly enforced (`cursor`, `codex-acp`, `mcpServers: false`, `ssh-relay`, Standby DSH `awaitingModel`, missing agent `E_NO_AGENT`)
 *  - `GET /api/v1/bots/:id/capabilities` uses `persistedCapabilities` (never shadows live `agentDecl` via stale `overrides`)
 *  - MCP tool-name prefix alias normalization in `injection.ack()` & `evaluateCapabilityParity()`
 *  - (0.2.0) Disabled official plugins do not trigger false parity rejection
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, nodeHello, type Env } from './helpers.ts'
import { evaluateCapabilityParity, resolveExecutorCapabilities } from '../src/bots/capabilities.ts'

const BASE_CAPS = {
  fork: 'native',
  ask: ['fork'],
  steer: true,
  queue: { supported: true, durable: false },
  withdraw: true,
  discover: true,
}

const decl = (id: string, kind: string, name?: string, extra: Record<string, unknown> = {}) => {
  const { capabilities, ...rest } = extra
  return {
    ...(nodeHello().agents[0] as Record<string, unknown>),
    id,
    kind,
    ...(name ? { name } : {}),
    ...rest,
    capabilities: { ...BASE_CAPS, ...(capabilities && typeof capabilities === 'object' ? (capabilities as Record<string, unknown>) : {}) },
  }
}

function makeDevice(
  env: Env,
  token: string,
  name: string,
  opts: { agents: unknown[]; meta?: Record<string, unknown> },
): TestDevice {
  const dev = new TestDevice(env, token, name)
  dev.agents = opts.agents
  if (opts.meta) dev.meta = opts.meta
  return dev
}

test('Bot creation succeeds for Claude, Codex, Antigravity, custom profiles, device-prefixed hostAgentId, and omitted mcpServers', async () => {
  const env = await makeEnv()
  const pair = await env.pairDevice('mac-cap-create')
  const dev = makeDevice(env, pair.token, 'mac-cap-create', {
    meta: { capabilities: ['cli-agent-host'] },
    agents: [
      // Pre-enrichment / older DeviceNode payload where `mcpServers` is omitted (`undefined`, NOT `false`)
      decl('claude', 'cli', 'Claude Code', { engine: { runtime: 'claude', model: 'claude-sonnet-4-6' }, capabilities: { fork: 'native', transport: 'cli' } }),
      decl('codex', 'cli', 'Codex', { engine: { runtime: 'codex', model: 'gpt-5-codex' }, capabilities: { fork: 'native', transport: 'app-server', mcpServers: true } }),
      decl('antigravity', 'cli', 'Antigravity', { engine: { runtime: 'acp:antigravity', model: 'gemini-3.1-pro' }, capabilities: { fork: 'native', transport: 'acp', dialect: 'antigravity' } }),
      decl('agy-work', 'cli', 'Antigravity Work', { engine: { runtime: 'acp:agy-work', model: 'gemini-3.1-pro' }, capabilities: { fork: 'native', transport: 'acp', dialect: 'antigravity', mcpServers: true } }),
      decl('work-cc', 'cli', 'Work Claude', { engine: { runtime: 'claude', model: 'claude-sonnet-4-6' }, capabilities: { fork: 'native', transport: 'cli', mcpServers: true } }),
    ],
  })
  try {
    await dev.connect()
    const cases = [
      { name: 'Claude Omitted MCP', executorKind: 'local-cli', hostAgentId: 'claude', expectedEngine: 'claude' },
      { name: 'Codex Normal', executorKind: 'local-cli', hostAgentId: 'codex', expectedEngine: 'codex' },
      { name: 'Antigravity Prefixed ID', executorKind: 'acp', hostAgentId: `${pair.deviceId}:antigravity`, expectedEngine: 'antigravity', expectedHostAgentId: 'antigravity' },
      { name: 'Custom Agy Profile', executorKind: 'acp', hostAgentId: 'agy-work', expectedEngine: 'antigravity' },
      { name: 'Custom Claude Profile', executorKind: 'local-cli', hostAgentId: 'work-cc', expectedEngine: 'claude' },
    ]
    for (const c of cases) {
      const res = await env.http('POST', '/api/v1/bots/registry', {
        body: {
          name: c.name,
          kind: 'custom',
          executionMode: 'local',
          executorKind: c.executorKind,
          hostDeviceId: pair.deviceId,
          hostAgentId: c.hostAgentId,
        },
      })
      assert.equal(res.status, 201, `expected 201 for ${c.name}, got ${res.status}: ${JSON.stringify(res.body)}`)
      assert.equal(res.body.bot.executorEngine, c.expectedEngine)
      assert.equal(res.body.bot.hostAgentId, c.expectedHostAgentId ?? c.hostAgentId)
      assert.equal(res.body.bot.capabilityStatus, 'full')
    }
  } finally {
    dev.close()
    await env.close()
  }
})

test('Stale needs_login auto-heals via on-demand node.agent.recheck on create & switch, while real needs_login stays rejected', async () => {
  const env = await makeEnv()
  const pair = await env.pairDevice('mac-recheck')
  const staleClaude = decl('claude', 'cli', 'Claude Code', {
    state: 'needs_login',
    engine: { runtime: 'claude', model: 'claude-sonnet-4-6' },
    capabilities: { fork: 'native', transport: 'cli', mcpServers: true },
  })
  const realLoggedOutCodex = decl('codex', 'cli', 'Codex', {
    state: 'needs_login',
    engine: { runtime: 'codex', model: 'gpt-5-codex' },
    capabilities: { fork: 'native', transport: 'app-server', mcpServers: true },
  })
  const dev = makeDevice(env, pair.token, 'mac-recheck', {
    meta: { capabilities: ['cli-agent-host'] },
    agents: [staleClaude, realLoggedOutCodex],
  })
  const recheckCalls: string[] = []
  dev.handlers.set('node.agent.recheck', async (p) => {
    const aid = String((p as { agentId?: string }).agentId ?? '')
    recheckCalls.push(aid)
    if (aid === 'claude') {
      const healed = { ...staleClaude, state: 'ready' }
      return { agents: [healed, realLoggedOutCodex], changed: true }
    }
    return { agents: [staleClaude, realLoggedOutCodex], changed: false }
  })
  try {
    await dev.connect()
    // 1. Stale `needs_login` on claude heals via on-demand recheck and succeeds (201)!
    const okRes = await env.http('POST', '/api/v1/bots/registry', {
      body: {
        name: 'Healed Claude Bot',
        kind: 'custom',
        executionMode: 'local',
        executorKind: 'local-cli',
        hostDeviceId: pair.deviceId,
        hostAgentId: 'claude',
      },
    })
    assert.equal(okRes.status, 201, JSON.stringify(okRes.body))
    assert.ok(recheckCalls.includes('claude'), 'must invoke node.agent.recheck before rejecting stale needs_login')

    // 2. Truly unauthenticated codex STILL fails 422 E_CAPABILITY_UNSUPPORTED (`executor_not_authenticated`)!
    const badRes = await env.http('POST', '/api/v1/bots/registry', {
      body: {
        name: 'Unauth Codex Bot',
        kind: 'custom',
        executionMode: 'local',
        executorKind: 'local-cli',
        hostDeviceId: pair.deviceId,
        hostAgentId: 'codex',
      },
    })
    assert.equal(badRes.status, 422, JSON.stringify(badRes.body))
    assert.equal(badRes.body.error.code, 'E_CAPABILITY_UNSUPPORTED')
    const reasons = badRes.body.error.details.capabilityParity.rejectedReasons as string[]
    assert.ok(reasons.some((r) => r.startsWith('executor_not_authenticated')), JSON.stringify(reasons))
  } finally {
    dev.close()
    await env.close()
  }
})

test('Genuine security & capability gates stay strictly enforced and GET /capabilities does not shadow live state with stale overrides', async () => {
  const env = await makeEnv()
  const macPair = await env.pairDevice('mac-gates')
  const sshPair = await env.pairDevice('ssh-gates')
  const standbyPair = await env.pairDevice('standby-dsh')

  const macDev = makeDevice(env, macPair.token, 'mac-gates', {
    meta: { capabilities: ['cli-agent-host'] },
    agents: [
      decl('claude', 'cli', 'Claude Code', { engine: { runtime: 'claude' }, capabilities: { mcpServers: true, transport: 'cli' } }),
      decl('claude-nomcp', 'cli', 'Claude NoMCP', { engine: { runtime: 'claude' }, capabilities: { mcpServers: false, transport: 'cli' } }),
      decl('bare-cli', 'cli', 'Bare CLI', { engine: { runtime: 'bare' }, capabilities: { mcpServers: false } }),
      decl('cursor', 'cli', 'Cursor Agent', { engine: { runtime: 'acp:cursor' }, capabilities: { transport: 'acp', dialect: 'cursor', mcpServers: true } }),
      decl('codex-acp', 'cli', 'Codex ACP', { engine: { runtime: 'acp:codex-acp' }, capabilities: { transport: 'acp', dialect: 'codex-acp', mcpServers: true } }),
    ],
  })
  const sshDev = makeDevice(env, sshPair.token, 'ssh-gates', {
    meta: { transport: 'ssh-relay', sshHost: 'gpu.example', capabilities: ['cli-agent-host'] },
    agents: [
      decl('claude', 'cli', 'Claude Code', { engine: { runtime: 'claude' }, capabilities: { mcpServers: true, transport: 'cli' } }),
    ],
  })
  const standbyDev = makeDevice(env, standbyPair.token, 'standby-dsh', {
    meta: { capabilities: ['local-bot-host'] },
    agents: [
      decl('dsh', 'super', 'Anywhere', { engine: { runtime: 'dsh' }, capabilities: { awaitingModel: true, queue: { supported: false, durable: false } } }),
    ],
  })

  try {
    await Promise.all([macDev.connect(), sshDev.connect(), standbyDev.connect()])
    // 1. Explicit `mcpServers: false`, `bare-cli`, `cursor`, `codex-acp`, `ssh-relay`, Standby DSH -> ALL 422 E_CAPABILITY_UNSUPPORTED
    const rejections: Array<{ body: Record<string, unknown>; expectedPrefix: string }> = [
      { body: { name: 'NoMCP', executionMode: 'local', executorKind: 'local-cli', hostDeviceId: macPair.deviceId, hostAgentId: 'claude-nomcp' }, expectedPrefix: 'session_inspect:' },
      { body: { name: 'Bare', executionMode: 'local', executorKind: 'local-cli', hostDeviceId: macPair.deviceId, hostAgentId: 'bare-cli' }, expectedPrefix: 'executor_not_enabled:' },
      { body: { name: 'Cursor', executionMode: 'local', executorKind: 'acp', hostDeviceId: macPair.deviceId, hostAgentId: 'cursor' }, expectedPrefix: 'executor_not_enabled:' },
      { body: { name: 'CodexAcp', executionMode: 'local', executorKind: 'acp', hostDeviceId: macPair.deviceId, hostAgentId: 'codex-acp' }, expectedPrefix: 'executor_not_enabled:' },
      { body: { name: 'SshBot', executionMode: 'local', executorKind: 'local-cli', hostDeviceId: sshPair.deviceId, hostAgentId: 'claude' }, expectedPrefix: 'ssh_relay_unsupported:' },
      { body: { name: 'StandbyBot', executionMode: 'local', executorKind: 'dsh-builtin', hostDeviceId: standbyPair.deviceId, hostAgentId: 'dsh' }, expectedPrefix: 'dsh_awaiting_model:' },
    ]
    for (const r of rejections) {
      const res = await env.http('POST', '/api/v1/bots/registry', { body: r.body })
      assert.equal(res.status, 422, `expected 422 for ${String(r.body.name)}, got ${res.status}: ${JSON.stringify(res.body)}`)
      assert.equal(res.body.error.code, 'E_CAPABILITY_UNSUPPORTED')
      const reasons = res.body.error.details.capabilityParity.rejectedReasons as string[]
      assert.ok(reasons.some((x) => x.startsWith(r.expectedPrefix)), `expected prefix ${r.expectedPrefix} in ${JSON.stringify(reasons)}`)
    }

    // 2. Non-existent hostAgentId on device with declared agents returns accurate E_NO_AGENT (`agent_not_on_device`)
    const missingAgent = await env.http('POST', '/api/v1/bots/registry', {
      body: { name: 'Missing', executionMode: 'local', executorKind: 'local-cli', hostDeviceId: macPair.deviceId, hostAgentId: 'does-not-exist' },
    })
    assert.equal(missingAgent.body.error.code, 'E_NO_AGENT')
    assert.equal(missingAgent.body.error.details.reason, 'agent_not_on_device')

    // 3. GET /api/v1/bots/:id/capabilities never lets stale persisted `authReady: false` shadow live ready agentDecl
    const created = await env.http('POST', '/api/v1/bots/registry', {
      body: { name: 'LiveCapCheck', executionMode: 'local', executorKind: 'local-cli', hostDeviceId: macPair.deviceId, hostAgentId: 'claude' },
    })
    assert.equal(created.status, 201)
    const botId = created.body.bot.id as string
    await env.core.db.query(
      `UPDATE bots SET declared_capabilities = jsonb_set(declared_capabilities, '{authReady}', 'false'::jsonb) WHERE id = $1`,
      [botId],
    )
    const capRes = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/capabilities`)
    assert.equal(capRes.status, 200, JSON.stringify(capRes.body))
    assert.equal(capRes.body.declaredCapabilities.authReady, true, 'live ready agentDecl must override stale persisted authReady=false')
    assert.equal(capRes.body.capabilityParity.status, 'full')
  } finally {
    macDev.close()
    sshDev.close()
    standbyDev.close()
    await env.close()
  }
})

test('MCP tool-name prefix aliases are normalized in injection.ack and evaluateCapabilityParity without false drift', async () => {
  const env = await makeEnv()
  const pair = await env.pairDevice('mac-aliases')
  const dev = makeDevice(env, pair.token, 'mac-aliases', {
    meta: { capabilities: ['cli-agent-host'] },
    agents: [
      decl('claude', 'cli', 'Claude Code', { engine: { runtime: 'claude' }, capabilities: { mcpServers: true, transport: 'cli' } }),
    ],
  })
  try {
    await dev.connect()
    const created = await env.http('POST', '/api/v1/bots/registry', {
      body: { name: 'AliasBot', executionMode: 'local', executorKind: 'local-cli', hostDeviceId: pair.deviceId, hostAgentId: 'claude' },
    })
    assert.equal(created.status, 201)
    const botId = created.body.bot.id as string

    const prep = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/injection/prepare`, {
      body: { sessionId: created.body.sessionId, turn: 1 },
    })
    assert.equal(prep.status, 200, JSON.stringify(prep.body))
    const bundle = prep.body
    const expectedTools = bundle.toolSurface.allowedTools as string[]
    const expectedMem = bundle.toolSurface.expectedMemoryTools as string[]

    // Report every expected tool under mixed valid alias prefixes (`mcp_anywhere_`, `anywhere:`, `anywhere/`)
    const aliasedHubTools = expectedTools.map((t, idx) => {
      if (idx % 3 === 0) return `mcp_anywhere_${t}`
      if (idx % 3 === 1) return `anywhere:${t}`
      return `anywhere/${t}`
    })
    const aliasedMemTools = expectedMem.map((t, idx) =>
      idx % 2 === 0 ? `mcp__anywhere_memory__${t}` : `anywhere-memory:${t}`,
    )

    const appliedSections = [
      ...(bundle.contract?.changed ? ['contract'] : []),
      ...((bundle.contextDeltas as Array<{ kind: string }>) ?? []).map((d) => d.kind),
    ]
    const ack = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/injection/ack`, {
      body: {
        receiptId: bundle.receiptId,
        appliedContractHash: bundle.contract.hash,
        appliedBundleHash: bundle.bundleHash,
        appliedSections,
        mountedTools: aliasedHubTools,
        mountedMemoryTools: aliasedMemTools,
        mcpServerStatuses: [
          { name: 'anywhere', status: 'Connected', toolCount: aliasedHubTools.length },
          { name: 'anywhere-memory', status: 'Ready', toolCount: aliasedMemTools.length },
        ],
        isolated: true,
        liveVerified: true,
      },
    })
    assert.equal(ack.status, 200, JSON.stringify(ack.body))
    assert.equal(ack.body.driftDetected, false, `aliased MCP prefixes must not cause drift: ${JSON.stringify(ack.body)}`)
    assert.deepEqual(ack.body.missingTools ?? [], [])
    assert.deepEqual(ack.body.missingMemoryTools ?? [], [])

    // Also verify evaluateCapabilityParity normalizes verifiedTools / verifiedMemoryTools aliases
    const declared = resolveExecutorCapabilities({
      executionMode: 'local',
      executorKind: 'local-cli',
      botKind: 'custom',
      agentDecl: decl('claude', 'cli', 'Claude Code', { engine: { runtime: 'claude' }, capabilities: { mcpServers: true, transport: 'cli' } }) as any,
      targetAgentId: 'claude',
      overrides: {
        verifiedTools: aliasedHubTools,
        verifiedMemoryTools: aliasedMemTools,
      },
    })
    const parity = evaluateCapabilityParity({
      botKind: 'custom',
      executionMode: 'local',
      executorKind: 'local-cli',
      declared,
      allowedTools: expectedTools,
    })
    assert.equal(parity.status, 'full', JSON.stringify(parity.rejectedReasons))
  } finally {
    dev.close()
    await env.close()
  }
})

test('0.2.0: Disabling official plugins does not cause false capability parity rejection on Bot creation', async () => {
  const env = await makeEnv()
  const pair = await env.pairDevice('mac-plug-off')
  const dev = makeDevice(env, pair.token, 'mac-plug-off', {
    meta: { capabilities: ['cli-agent-host'] },
    agents: [
      decl('antigravity', 'cli', 'Antigravity', { engine: { runtime: 'acp:antigravity' }, capabilities: { transport: 'acp', dialect: 'antigravity', mcpServers: true } }),
    ],
  })
  try {
    await dev.connect()
    // Disable official inbox & docs plugins
    const disInbox = await env.http('POST', '/api/v1/plugins/anywhere.inbox/disable')
    assert.equal(disInbox.status, 200, JSON.stringify(disInbox.body))
    const disDocs = await env.http('POST', '/api/v1/plugins/anywhere.docs/disable')
    assert.equal(disDocs.status, 200, JSON.stringify(disDocs.body))

    const res = await env.http('POST', '/api/v1/bots/registry', {
      body: {
        name: 'PluginOffBot',
        kind: 'custom',
        executionMode: 'local',
        executorKind: 'acp',
        hostDeviceId: pair.deviceId,
        hostAgentId: 'antigravity',
        declaredCapabilities: {
          // Only kernel tools verified (disabled plugin tools like `review_request` / `inbox_request` / `doc_read` are absent)
          verifiedTools: ['session_list', 'session_outline', 'session_read', 'session_grep', 'agent_list', 'agent_send', 'agent_ask', 'chief_board', 'device_list', 'device_call', 'notify_anywhere', 'schedule', 'watcher', 'reminder'],
          verifiedMemoryTools: ['memory_read', 'memory_write'],
        },
      },
    })
    assert.equal(res.status, 201, `Bot creation must succeed when disabled official plugin tools are absent: ${JSON.stringify(res.body)}`)
    assert.equal(res.body.bot.capabilityStatus, 'full')
  } finally {
    dev.close()
    await env.close()
  }
})
